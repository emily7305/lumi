"""
LoRA training for Lumi.

Datasets live in training/datasets/<name>/ (images + same-name .txt captions + dataset.json).
A job writes a config for the chosen engine and runs it as a hidden background process:

  - "onetrainer": SDXL / Illustrious / Juggernaut via the user's existing OneTrainer install
                  (template = their own proven config). Other model types start from OneTrainer's
                  own preset for that model (see FAMILIES).
  - "aitoolkit":  Qwen Image 2.1 via ostris/ai-toolkit (tools/ai-toolkit), reusing the local
                  Qwen model files through hard links (no re-download).

Progress is parsed from the trainer's console output (tqdm bars). Checkpoints are copied into
<loras dir>/_studio_training/<job>/ so ComfyUI can load them for the comparison grid; "keep" copies
the chosen one to <loras dir>/<name>.safetensors.
"""

import base64
import glob
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time

import recycle
import uuid

APP_DIR = os.path.dirname(os.path.abspath(__file__))
TRAIN_DIR = os.path.join(APP_DIR, "training")
DATASETS_DIR = os.path.join(TRAIN_DIR, "datasets")
JOBS_DIR = os.path.join(TRAIN_DIR, "jobs")
AITK_DIR = os.path.join(APP_DIR, "tools", "ai-toolkit")
AITK_MODELS = os.path.join(TRAIN_DIR, "aitk_models")
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp"}
NAME_RX = re.compile(r"^[A-Za-z0-9_-]{1,48}$")

_lock = threading.Lock()
_job = None          # the one running job (dict) — training owns the whole GPU


class TrainError(Exception):
    pass


# ---- paths & detection
def model_base_paths(services_cfg):
    """base_path entries from ComfyUI's extra-model-paths yaml (first = default)."""
    out = []
    args = services_cfg.get("comfy_args", [])
    if "--extra-model-paths-config" in args:
        y = args[args.index("--extra-model-paths-config") + 1]
        try:
            with open(y, encoding="utf-8") as f:
                for line in f:
                    m = re.match(r"\s*base_path:\s*'?([^'\n]+)'?", line)
                    if m:
                        out.append(m.group(1).strip())
        except OSError:
            pass
    main = services_cfg.get("comfy_main") or ""
    if os.path.isfile(main):   # ComfyUI's own models folder, next to its main.py
        out.append(os.path.join(os.path.dirname(main), "models"))
    return out or [os.path.join(APP_DIR, "models")]


def find_model(services_cfg, folder, filename):
    for base in model_base_paths(services_cfg):
        p = os.path.join(base, folder, filename)
        if os.path.isfile(p):
            return p
    return None


def _find_unet(services_cfg, name):
    """A ComfyUI image model file (models/diffusion_models, or the older models/unet), or None."""
    parts = re.split(r"[\\/]+", name or "")
    if not name or os.path.isabs(name) or ".." in parts:
        return None
    rel = os.path.join(*parts)
    return find_model(services_cfg, "diffusion_models", rel) or find_model(services_cfg, "unet", rel)


def loras_dir(services_cfg):
    d = os.path.join(model_base_paths(services_cfg)[0], "loras")
    os.makedirs(d, exist_ok=True)
    return d


def onetrainer_dir(data):
    p = data.get("training", {}).get("onetrainer_dir")
    if p and os.path.isfile(os.path.join(p, "scripts", "train.py")):
        return p
    for cand in [os.path.join(APP_DIR, "tools", "OneTrainer")]:
        if os.path.isfile(os.path.join(cand, "scripts", "train.py")):
            return cand
    return None


# Model types Lumi can train. "preset" is the OneTrainer preset file a type starts from; plain SDXL
# keeps using the newest config saved in OneTrainer, as before.
FAMILIES = {
    "sdxl": {"engine": "onetrainer", "label": "Illustrious / SDXL"},
    "pony": {"engine": "onetrainer", "label": "Pony Diffusion", "preset": "#sdxl 1.0 LoRA.json"},
    "noobai": {"engine": "onetrainer", "label": "NoobAI", "preset": "#sdxl 1.0 LoRA.json", "prediction": True},
    "sd15": {"engine": "onetrainer", "label": "SD 1.5", "preset": "#sd 1.5 LoRA.json", "resolution": 512},
    # Image-model-only types: the image model is the ComfyUI diffusion_models file; the text encoders and VAE
    # come from "repo" on Hugging Face (OneTrainer downloads them once). "unet" is what the file must look like.
    "flux1": {"engine": "onetrainer", "label": "FLUX.1 dev", "preset": "#flux LoRA.json", "resolution": 768,
              "repo": "black-forest-labs/FLUX.1-dev", "unet": "flux-dev", "big": True},
    "chroma": {"engine": "onetrainer", "label": "Chroma", "preset": "#chroma LoRA 16GB.json", "resolution": 512,
               "repo": "lodestones/Chroma1-HD", "unet": "chroma", "big": True},
    "zimage": {"engine": "onetrainer", "label": "Z-Image", "preset": "#z-image LoRA 16GB.json", "resolution": 512,
               "repo": "Tongyi-MAI/Z-Image", "unet": "zimage", "big": True},
    # SD 3.5 Medium: OneTrainer's SD 3 preset, set to the 3.5 model type. OneTrainer can only read a checkpoint that
    # has all three text encoders inside, and the plain file has none, so then it trains on the official model.
    "sd35": {"engine": "onetrainer", "label": "SD 3.5 Medium", "preset": "#sd 3 LoRA.json", "resolution": 1024,
             "model_type": "STABLE_DIFFUSION_35", "ckpt": "sd35-medium", "big": True,
             "whole_repo": "stabilityai/stable-diffusion-3.5-medium"},   # used when the file has no text encoders
    "qwen21": {"engine": "aitoolkit", "label": "Qwen Image 2.1"},
}
ENGINE_NAMES = {"onetrainer": "The SDXL trainer (OneTrainer)", "aitoolkit": "The Qwen Image trainer (ai-toolkit)"}


def engine_for(family):
    return FAMILIES.get(family, {}).get("engine")


def onetrainer_preset(ot, filename):
    """Path of one of OneTrainer's built-in presets, or None."""
    if not ot or not filename:
        return None
    hits = sorted(glob.glob(os.path.join(glob.escape(ot), "training_presets", "**", glob.escape(filename)), recursive=True))
    return hits[0] if hits else None


def family_status(data):
    """{family: {"ready": bool, "why": str}} for the LoRA tab's model cards."""
    eng = engines(data)
    out = {}
    for fam, f in FAMILIES.items():
        e = eng[f["engine"]]
        if not e["ready"]:
            out[fam] = {"ready": False, "why": "Trainer not installed"}
        elif f.get("preset") and not onetrainer_preset(e["path"], f["preset"]):
            out[fam] = {"ready": False, "why": "OneTrainer preset missing"}
        else:
            out[fam] = {"ready": True, "why": ""}
    return out


# ---- reading model files
_HEADERS = {}   # (path, mtime, size) -> safetensors header


def safetensors_header(path):
    """The JSON header of a .safetensors file (tensor names and __metadata__), or None."""
    try:
        st = os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
        if key not in _HEADERS:
            with open(path, "rb") as f:
                n = int.from_bytes(f.read(8), "little")
                if not 2 <= n <= 200 * 1024 * 1024:
                    return None
                _HEADERS[key] = json.loads(f.read(n))
        return _HEADERS[key]
    except (OSError, ValueError):
        return None


def checkpoint_prediction(path):
    """"v" when a checkpoint marks itself as v-prediction (the v_pred key ComfyUI also reads), "eps" when it
    is a .safetensors file without it, None when the file can't be read."""
    h = safetensors_header(path) if path and path.lower().endswith(".safetensors") else None
    if h is None:
        return None
    return "v" if "v_pred" in h else "eps"


# Clear metadata only: what a LoRA file says it was made for. Anything else counts as unknown.
_ARCH_SPEC = [("stable-diffusion-xl", "sdxl"), ("stable-diffusion-v1", "sd15"), ("stable-diffusion-v3", "sd3"),
              ("stable-diffusion-3", "sd3"), ("flux-1", "flux"), ("flux.1", "flux"), ("chroma", "chroma"), ("z-image", "zimage"),
              ("lumina-2", "lumina2"), ("qwen-image", "qwen")]
_ARCH_SS = {"sdxl_base_v1-0": "sdxl", "sdxl_base_v0-9": "sdxl", "sd_v1": "sd15", "flux1": "flux", "sd3": "sd3"}


def lora_arch(path):
    h = safetensors_header(path) or {}
    meta = h.get("__metadata__") or {}
    spec = str(meta.get("modelspec.architecture", "")).lower()
    for prefix, arch in _ARCH_SPEC:
        if spec.startswith(prefix):
            return arch
    return _ARCH_SS.get(str(meta.get("ss_base_model_version", "")).lower())


def unet_kind(path):
    """What a single-file image model is, from its tensor names: "flux-dev", "flux-schnell", "chroma",
    "scaled-fp8" (ComfyUI's scaled files, which the trainer can't read), "other", or None when unreadable."""
    h = safetensors_header(path) if path and path.lower().endswith(".safetensors") else None
    if h is None:
        return None
    keys = [k for k in h if k != "__metadata__"]
    if any(k.endswith("scale_weight") or k == "scaled_fp8" for k in keys):
        return "scaled-fp8"
    if any("distilled_guidance_layer." in k for k in keys):
        return "chroma"
    if any("double_blocks." in k for k in keys):
        return "flux-dev" if any("guidance_in." in k for k in keys) else "flux-schnell"
    if any(k.endswith("layers.0.adaLN_modulation.0.weight") for k in keys):   # Z-Image; Turbo only differs by name
        return "zimage-turbo" if re.search(r"turbo", os.path.basename(path), re.I) else "zimage"
    return "other"


_UNET_LABEL = {"flux-dev": "FLUX.1 dev", "flux-schnell": "FLUX.1 schnell", "chroma": "Chroma", "zimage": "Z-Image",
               "zimage-turbo": "Z-Image Turbo"}
_UNET_PROBLEM = {
    ("flux-dev", "flux-schnell"): "This is FLUX.1 schnell, which can't be trained. Pick the FLUX.1 dev file: "
                                  "LoRAs made on dev also work with schnell.",
    ("flux-dev", "chroma"): "This is a Chroma file. Pick a FLUX.1 dev file, or train a Chroma LoRA instead.",
    ("chroma", "flux-dev"): "This is a FLUX.1 file. Pick a Chroma file, or train a FLUX.1 LoRA instead.",
    ("chroma", "flux-schnell"): "This is a FLUX.1 file. Pick a Chroma file, or train a FLUX.1 LoRA instead.",
    ("zimage", "zimage-turbo"): "This looks like Z-Image Turbo, which can't be trained directly. Pick the Z-Image file "
                                "(the base model). LoRAs made on it also load into Turbo, though they may look different.",
}


def _sd_mixup(family, path):
    """SD 1.5 and SDXL-type checkpoints name their text encoders differently: say so when the wrong kind is picked."""
    keys = [k for k in (safetensors_header(path) or {}) if k != "__metadata__"] if path.lower().endswith(".safetensors") else []
    sdxl, sd1 = any(k.startswith("conditioner.embedders.") for k in keys), any(k.startswith("cond_stage_model.") for k in keys)
    if family == "sd15" and sdxl:
        return "This is an SDXL-type checkpoint. Pick an SD 1.5 file, or train for SDXL, Pony or NoobAI instead."
    if family in ("sdxl", "pony", "noobai") and (sd1 or any("joint_blocks." in k for k in keys)):
        return f"This checkpoint isn't an SDXL-type model. Pick a file made for {FAMILIES[family]['label']}."
    return ""


def checkpoint_problem(family, path):
    """Why the trainer can't use this checkpoint for this type, or "" when it can (or Lumi can't tell)."""
    if not path:
        return ""
    if FAMILIES.get(family, {}).get("ckpt") != "sd35-medium":
        return _sd_mixup(family, path)
    h = safetensors_header(path) if path.lower().endswith(".safetensors") else None
    if h is None:
        return ""
    keys = [k for k in h if k != "__metadata__"]
    if any(k.endswith("scale_weight") or k.endswith("scaled_fp8") for k in keys):
        return ("This SD 3.5 file has reduced-size parts the trainer can't read (often its built-in text readers). "
                "Use sd3.5_medium.safetensors, the plain file, in ComfyUI's models/checkpoints folder.")
    def shape(suffix):
        v = next((h[k] for k in keys if k.endswith(suffix)), None)
        return v.get("shape") if isinstance(v, dict) else None
    width, pos = shape("x_embedder.proj.weight"), shape("pos_embed")
    if not width or not pos or len(pos) < 2:
        return "" if any("joint_blocks." in k for k in keys) else "This isn't an SD 3.5 Medium file. Pick one in step 1."
    if width[0] != 1536:
        return "This is SD 3.5 Large, which needs more graphics memory to train than 16 GB. Pick SD 3.5 Medium."
    if pos[1] != 147456:
        return "This is the older SD 3 Medium. Pick an SD 3.5 Medium file."
    return ""


def checkpoint_has_text_encoders(path):
    """True when a checkpoint carries its own text encoders, False when it doesn't, None when unreadable."""
    h = safetensors_header(path) if path and path.lower().endswith(".safetensors") else None
    if h is None:
        return None
    return any(k.startswith(("text_encoders.", "conditioner.", "cond_stage_model.")) for k in h)


def _sd3_complete(path):
    """True when an SD 3.5 checkpoint has all three of its text encoders inside (OneTrainer needs them there)."""
    h = safetensors_header(path) or {}
    return all(any(k.startswith(f"text_encoders.{te}.") for k in h) for te in ("clip_l", "clip_g", "t5xxl"))


def unet_problem(family, path):
    """Why the trainer can't use this image model file for this type, or "" when it can."""
    want = FAMILIES.get(family, {}).get("unet")
    if not want:
        return ""
    if not path:
        return "The image model file wasn't found. Check again for files in step 1."
    kind = unet_kind(path)
    if kind == "scaled-fp8":
        return (f"This file is a ComfyUI “scaled fp8” file, which the trainer can't read. Put the full-size "
                f"{FAMILIES[family]['label']} file in ComfyUI's models/diffusion_models folder and pick that one instead.")
    if kind is None and not path.lower().endswith(".safetensors"):
        return "The trainer can only read .safetensors image model files. Pick one in step 1."
    if kind in (None, want, "other"):
        return ""   # unreadable or unfamiliar layouts are left to the trainer
    return _UNET_PROBLEM.get((want, kind)) or (f"This is a {_UNET_LABEL[kind]} file. Pick a {FAMILIES[family]['label']} "
                                               f"file in step 1.")


def model_info(services_cfg, folder, name, family=""):
    """What Lumi can tell from a model file ComfyUI lists (names may include subfolders). For an image model
    (folder "diffusion_models") and a LoRA type, says why the trainer can't use it, if it can't."""
    parts = re.split(r"[\\/]+", name or "")
    if folder == "diffusion_models" and family in FAMILIES and name and ".." not in parts and not os.path.isabs(name):
        path = _find_unet(services_cfg, name)
        return {"problem": unet_problem(family, path) if path else ""}
    if folder not in ("checkpoints", "loras") or not name or os.path.isabs(name) or ".." in parts \
            or not name.lower().endswith(".safetensors"):
        raise TrainError("Unknown model file.")
    path = find_model(services_cfg, folder, os.path.join(*parts))
    if folder == "checkpoints":
        return {"prediction": checkpoint_prediction(path), "text_encoders": checkpoint_has_text_encoders(path),
                "problem": checkpoint_problem(family, path) if family in FAMILIES else ""}
    return {"arch": lora_arch(path) if path else None}


def engines(data):
    ot = onetrainer_dir(data)
    aitk_py = os.path.join(AITK_DIR, "venv", "Scripts", "python.exe")
    return {
        "onetrainer": {"ready": bool(ot and os.path.isfile(os.path.join(ot, "venv", "Scripts", "python.exe"))), "path": ot},
        "aitoolkit": {"ready": os.path.isfile(aitk_py) and os.path.isfile(os.path.join(AITK_DIR, "run.py")), "path": AITK_DIR},
    }


# ---- datasets
def dataset_exists(name):
    try:
        return os.path.isdir(_ds_path(name))
    except TrainError:
        return False


def _ds_path(name):
    if not NAME_RX.match(name or ""):
        raise TrainError("Dataset names may use letters, numbers, - and _ (max 48).")
    return os.path.join(DATASETS_DIR, name)


def _ds_meta(name):
    try:
        with open(os.path.join(_ds_path(name), "dataset.json"), encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def list_datasets():
    out = []
    if os.path.isdir(DATASETS_DIR):
        for name in sorted(os.listdir(DATASETS_DIR)):
            d = os.path.join(DATASETS_DIR, name)
            if os.path.isdir(d):
                imgs = [f for f in os.listdir(d) if os.path.splitext(f)[1].lower() in IMAGE_EXTS]
                capped = sum(1 for f in imgs if os.path.isfile(os.path.join(d, os.path.splitext(f)[0] + ".txt")))
                out.append({"name": name, "images": len(imgs), "captioned": capped, **_ds_meta(name)})
    return out


def save_dataset_meta(name, meta):
    d = _ds_path(name)
    os.makedirs(d, exist_ok=True)
    cur = _ds_meta(name)
    cur.update({k: v for k, v in meta.items() if k in ("kind", "trigger", "classword", "family", "notes", "model",
                                                        "clip", "vae", "strength", "overrides", "step",
                                                        "review", "focus", "keepMin", "keepMax", "refs", "part",
                                                        "simKeep", "simBest")})
    cur.setdefault("created", time.time())
    with open(os.path.join(d, "dataset.json"), "w", encoding="utf-8") as f:
        json.dump(cur, f, indent=1)
    return cur


def sniff_image(path):
    """The real format from the file's first bytes (the extension can lie: web 'jpg' downloads are often AVIF)."""
    try:
        with open(path, "rb") as f:
            h = f.read(16)
    except OSError:
        return "unreadable"
    if h[:3] == bytes.fromhex("ffd8ff"):
        return "jpeg"
    if h[:8] == bytes.fromhex("89504e470d0a1a0a"):
        return "png"
    if h[:4] == b"RIFF" and h[8:12] == b"WEBP":
        return "webp"
    if h[:4] == b"GIF8":
        return "gif"
    if h[4:8] == b"ftyp":
        brand = h[8:12]
        if brand in (b"avif", b"avis"):
            return "avif"
        if brand in (b"heic", b"heix", b"hevc", b"mif1", b"msf1"):
            return "heic"
    return "unknown"


def replace_image(name, file, data_b64):
    """Overwrite an image with converted data (same file name, so its caption stays attached)."""
    p = _ds_file(name, file)
    if "," in data_b64[:100]:
        data_b64 = data_b64.split(",", 1)[1]
    raw = base64.b64decode(data_b64)
    tmp = p + ".tmp"
    with open(tmp, "wb") as f:
        f.write(raw)
    os.replace(tmp, p)
    return sniff_image(p)


_DIMS = {}   # (path, mtime, size) -> (w, h)


def _image_dims(path):
    """Width/height from the file header (Pillow, if installed). Cached; None when unknown."""
    try:
        st = os.stat(path)
        key = (path, st.st_mtime_ns, st.st_size)
        if key not in _DIMS:
            from PIL import Image
            with Image.open(path) as im:
                w, h = im.size
                if (im.getexif() or {}).get(0x0112) in (5, 6, 7, 8):   # rotated by EXIF
                    w, h = h, w
            _DIMS[key] = (w, h)
        return _DIMS[key]
    except Exception:
        return None


def dataset_detail(name):
    d = _ds_path(name)
    if not os.path.isdir(d):
        raise TrainError("Dataset not found.")
    items = []
    for f in sorted(os.listdir(d)):
        if os.path.splitext(f)[1].lower() in IMAGE_EXTS:
            txt = os.path.join(d, os.path.splitext(f)[0] + ".txt")
            cap = open(txt, encoding="utf-8").read().strip() if os.path.isfile(txt) else ""
            p = os.path.join(d, f)
            item = {"file": f, "caption": cap, "size": os.path.getsize(p), "real": sniff_image(p)}
            wh = _image_dims(p)
            if wh:
                item["w"], item["h"] = wh
            items.append(item)
    return {"name": name, "meta": _ds_meta(name), "images": items, "rejected": rejected_list(name)}


def add_image(name, filename, data_b64):
    d = _ds_path(name)
    os.makedirs(d, exist_ok=True)
    base, ext = os.path.splitext(os.path.basename(filename or "image.png"))
    ext = ext.lower() if ext.lower() in IMAGE_EXTS else ".png"
    base = re.sub(r"[^A-Za-z0-9_-]+", "_", base).strip("_")[:40] or "image"
    if "," in data_b64[:100]:
        data_b64 = data_b64.split(",", 1)[1]
    raw = base64.b64decode(data_b64)
    n, path = 0, os.path.join(d, base + ext)
    while os.path.exists(path):
        n += 1
        path = os.path.join(d, f"{base}_{n}{ext}")
    with open(path, "wb") as f:
        f.write(raw)
    return os.path.basename(path)


def _ds_file(name, file):
    if os.path.basename(file) != file or os.path.splitext(file)[1].lower() not in IMAGE_EXTS:
        raise TrainError("Bad file name.")
    p = os.path.join(_ds_path(name), file)
    if not os.path.isfile(p):
        raise TrainError("Image not found.")
    return p


def get_caption(name, file):
    p = _ds_file(name, file)
    try:
        with open(os.path.splitext(p)[0] + ".txt", encoding="utf-8") as f:
            return f.read()
    except OSError:
        return ""


def set_caption(name, file, caption):
    p = _ds_file(name, file)
    with open(os.path.splitext(p)[0] + ".txt", "w", encoding="utf-8") as f:
        f.write((caption or "").strip())


def remove_image(name, file):
    p = _ds_file(name, file)
    recycle.to_recycle_bin(p)          # the image and its caption go to the Recycle Bin
    recycle.to_recycle_bin(os.path.splitext(p)[0] + ".txt")


CLEARED_DIR = "_cleared"   # "Clear all images" parks the last cleared set here so Undo can bring it back


def clear_images(name):
    """Move every image, caption and set-aside image into <dataset>/_cleared (replacing an older cleared set).
    Trainers don't look in subfolders, so the dataset is empty for training; undo_clear() restores it."""
    if _job and _job.get("dataset") == name and _job.get("status") in ("starting", "running", "stopping"):
        raise TrainError("This project is training right now. Stop the run first, then clear its images.")
    d = _ds_path(name)
    if not os.path.isdir(d):
        raise TrainError("Project not found.")
    dst = os.path.join(d, CLEARED_DIR)
    shutil.rmtree(dst, ignore_errors=True)
    os.makedirs(dst)
    n = 0
    for f in os.listdir(d):
        p = os.path.join(d, f)
        if os.path.isfile(p) and os.path.splitext(f)[1].lower() in IMAGE_EXTS:
            shutil.move(p, os.path.join(dst, f))
            n += 1
            t = os.path.splitext(p)[0] + ".txt"
            if os.path.isfile(t):
                shutil.move(t, os.path.join(dst, os.path.basename(t)))
    rej = os.path.join(d, REJECT_DIR)
    if os.path.isdir(rej):
        n += len(rejected_list(name))
        shutil.move(rej, os.path.join(dst, REJECT_DIR))
    return n


def undo_clear(name):
    """Put the last cleared set back. Files with the same name that were added since are kept as they are."""
    d = _ds_path(name)
    src = os.path.join(d, CLEARED_DIR)
    if not os.path.isdir(src):
        raise TrainError("There's nothing to bring back.")
    n = 0
    for f in os.listdir(src):
        p = os.path.join(src, f)
        if f == REJECT_DIR and os.path.isdir(p):
            dst = os.path.join(d, REJECT_DIR)
            os.makedirs(dst, exist_ok=True)
            for g in os.listdir(p):
                if not os.path.exists(os.path.join(dst, g)):
                    shutil.move(os.path.join(p, g), os.path.join(dst, g))
                    n += os.path.splitext(g)[1].lower() in IMAGE_EXTS
        elif os.path.isfile(p) and not os.path.exists(os.path.join(d, f)):
            shutil.move(p, os.path.join(d, f))
            n += os.path.splitext(f)[1].lower() in IMAGE_EXTS
    shutil.rmtree(src, ignore_errors=True)
    return n


REJECT_DIR = "_rejected"   # images set aside by the AI review; trainers don't look in subfolders


def reject_images(name, files):
    """Move images (and their captions) into <dataset>/_rejected — reversible, nothing is deleted."""
    d = _ds_path(name)
    dst = os.path.join(d, REJECT_DIR)
    os.makedirs(dst, exist_ok=True)
    moved = []
    for f in files:
        p = _ds_file(name, f)
        shutil.move(p, os.path.join(dst, f))
        t = os.path.splitext(p)[0] + ".txt"
        if os.path.isfile(t):
            shutil.move(t, os.path.join(dst, os.path.basename(t)))
        moved.append(f)
    return moved


def rejected_list(name):
    d = os.path.join(_ds_path(name), REJECT_DIR)
    return sorted(f for f in os.listdir(d) if os.path.splitext(f)[1].lower() in IMAGE_EXTS) if os.path.isdir(d) else []


def restore_rejected(name, files=None):
    d = _ds_path(name)
    src = os.path.join(d, REJECT_DIR)
    restored = []
    for f in (files or rejected_list(name)):
        if os.path.basename(f) != f:
            continue
        p = os.path.join(src, f)
        if not os.path.isfile(p) or os.path.exists(os.path.join(d, f)):
            continue
        shutil.move(p, os.path.join(d, f))
        t = os.path.splitext(p)[0] + ".txt"
        if os.path.isfile(t):
            shutil.move(t, os.path.join(d, os.path.basename(t)))
        restored.append(f)
    return restored


def empty_set_aside():
    """Images set aside by the AI review or by Clear all, and not brought back, go to the Recycle Bin. Called when Lumi
    closes, and when it starts in case it didn't close properly. Returns how many images went."""
    n = 0
    try:
        projects = os.listdir(DATASETS_DIR)
    except OSError:
        return 0
    for name in projects:
        for sub in (REJECT_DIR, CLEARED_DIR):
            top = os.path.join(DATASETS_DIR, name, sub)
            for folder, _dirs, files in os.walk(top, topdown=False):
                for f in files:
                    try:
                        recycle.to_recycle_bin(os.path.join(folder, f))
                        n += os.path.splitext(f)[1].lower() in IMAGE_EXTS
                    except OSError as e:
                        print(f"Couldn't recycle a set-aside image: {e}")   # tried again next time
                try:
                    os.rmdir(folder)
                except OSError:
                    pass   # something in it is still in use
    return n


def _runs_of(name):
    out = []
    if os.path.isdir(JOBS_DIR):
        for jid in os.listdir(JOBS_DIR):
            try:
                j = load_job(jid)
            except TrainError:
                continue
            if j.get("dataset") == name:
                out.append(j)
    return out


def _busy_with(name):
    if _job and _job.get("dataset") == name and _job.get("status") in ("starting", "running", "stopping"):
        raise TrainError("This project is training right now — stop it first.")


def delete_dataset(name, with_runs=False, services_cfg=None):
    """Move a project's images/captions to the Recycle Bin. Its runs are deleted too only when asked (they are
    large, rebuildable training output, so they are erased to free the space); kept LoRAs are never touched.
    Returns the space freed by deleting runs."""
    _busy_with(name)
    d = _ds_path(name)
    freed = 0
    if with_runs:
        for j in _runs_of(name):
            freed += delete_job(j["id"], services_cfg or {})
    if os.path.isdir(d):
        recycle.to_recycle_bin(d)
    return freed


def rename_dataset(old, new, registry=None):
    """Rename a project folder and keep its runs (and kept-LoRA records) pointing at it."""
    _busy_with(old)
    src, dst = _ds_path(old), _ds_path(new)
    if not os.path.isdir(src):
        raise TrainError("Project not found.")
    if os.path.exists(dst):
        raise TrainError("A project with that name already exists.")
    os.rename(src, dst)
    for j in _runs_of(old):
        j["dataset"] = new
        if os.path.isdir(j["dir"]):
            _save_job(j)
    for e in (registry or {}).values():
        if e.get("dataset") == old:
            e["dataset"] = new
    return new


LORA_NAME_RX = re.compile(r"^[A-Za-z0-9_.-]{1,80}$")


def _lora_path(services_cfg, file):
    if os.path.basename(file) != file or not file.endswith(".safetensors") or not LORA_NAME_RX.match(file):
        raise TrainError("Bad LoRA file name.")
    return os.path.join(loras_dir(services_cfg), file)


def renamed_lora_file(new_name):
    """The file name rename_lora gives a LoRA, or '' when nothing usable is left."""
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", (new_name or "").strip()).strip("_.")[:72]
    return "" if not safe else safe if safe.endswith(".safetensors") else safe + ".safetensors"


def rename_lora(services_cfg, registry, file, new_name):
    """Rename a LoRA made in this app (the file ComfyUI loads, its record, and runs that kept it)."""
    if file not in registry:
        raise TrainError("Only LoRAs made in this app can be renamed here.")
    new_file = renamed_lora_file(new_name)
    if not new_file:
        raise TrainError("Enter a name (letters, numbers, - _ .).")
    src, dst = _lora_path(services_cfg, file), _lora_path(services_cfg, new_file)
    if new_file == file:
        return registry[file]
    if os.path.exists(dst):
        raise TrainError("A LoRA with that name already exists.")
    if os.path.isfile(src):
        os.rename(src, dst)
    entry = registry.pop(file)
    entry["file"] = new_file
    registry[new_file] = entry
    if os.path.isdir(JOBS_DIR):
        for jid in os.listdir(JOBS_DIR):
            try:
                j = load_job(jid)
            except TrainError:
                continue
            if j.get("kept") == file:
                j["kept"] = new_file
                _save_job(j)
    return entry


def delete_lora(services_cfg, registry, file):
    """Delete a LoRA made in this app from the loras folder."""
    if file not in registry:
        raise TrainError("Only LoRAs made in this app can be deleted here.")
    p = _lora_path(services_cfg, file)
    freed = os.path.getsize(p) if os.path.isfile(p) else 0
    if os.path.isfile(p):
        recycle.to_recycle_bin(p)
    registry.pop(file, None)
    if os.path.isdir(JOBS_DIR):
        for jid in os.listdir(JOBS_DIR):
            try:
                j = load_job(jid)
            except TrainError:
                continue
            if j.get("kept") == file:
                j.pop("kept", None)
                _save_job(j)
    return freed


def image_path(name, file):
    return _ds_file(name, file)


# ---- presets
STRENGTH = {"very_light": 0.5, "light": 0.7, "balanced": 1.0, "strong": 1.35, "very_strong": 1.7}


def plan_settings(engine, n_images, strength="balanced", overrides=None, family=None):
    """Beginner defaults, scaled by 'strength'."""
    k = STRENGTH.get(strength, 1.0)
    o = overrides or {}
    if engine == "onetrainer":     # the user's proven SDXL/Illustrious recipe
        s = {"epochs": max(4, round(10 * k)), "batch_size": 2 if n_images >= 12 else 1, "learning_rate": 1e-4,
             "rank": 32, "alpha": 16, "resolution": 1024,
             "precision": "bf16", "optimizer": "adamw", "flip": False, "random_crop": True}
        if FAMILIES.get(family, {}).get("big"):   # FLUX.1, Chroma, Z-Image, SD 3.5: one picture at a time, more passes
            s.update({"epochs": min(80, max(8, round(1000 * k / max(1, n_images)))), "batch_size": 1,
                      "rank": 16, "alpha": 16})
            s["save_every"] = max(1, round(s["epochs"] / 10))   # about ten versions to compare
        if FAMILIES.get(family, {}).get("prediction"):
            s["prediction"] = "auto"   # auto | eps | v (NoobAI comes in both kinds)
        if FAMILIES.get(family, {}).get("resolution"):
            s["resolution"] = FAMILIES[family]["resolution"]   # SD 1.5 learns at 512 px
    else:                          # Qwen Image 2.1 via ai-toolkit
        steps = int(min(2500, max(600, n_images * 40)) * k)
        steps = int(round(steps / 50.0) * 50)
        s = {"steps": steps, "save_every": max(100, int(round(steps / 4 / 50.0) * 50)), "learning_rate": 1e-4,
             "rank": 16, "alpha": 16, "resolution": [512, 768, 1024], "low_vram": True,
             "batch_size": 1, "precision": "bf16", "optimizer": "adamw8bit", "flip": False, "random_crop": False}
    for key, v in o.items():
        if key in s and v not in (None, ""):
            s[key] = v
    return s


# ---- engine configs
def _onetrainer_config(job, ds_dir, model_path, s):
    ot = job["engine_path"]
    preset_name = FAMILIES.get(job["family"], {}).get("preset")
    if preset_name:   # OneTrainer's own preset for this model; Lumi's config file only holds what Lumi changes
        job["preset_path"] = onetrainer_preset(ot, preset_name)
        if not job["preset_path"]:
            raise TrainError(f"OneTrainer's preset “{preset_name}” wasn't found in its training_presets folder. "
                             "Update OneTrainer, then try again.")
        cfg = {}
    else:
        tmpl_files = sorted(glob.glob(os.path.join(ot, "workspace", "run", "config", "*.json")), key=os.path.getmtime)
        if tmpl_files:
            cfg = json.load(open(tmpl_files[-1], encoding="utf-8"))
        else:
            raise TrainError("The SDXL trainer has no saved settings for Lumi to start from. Open it (OneTrainer), train once with an SDXL model, then try again here.")
    wd = os.path.join(job["dir"], "workspace")
    cfg.update({
        "base_model_name": model_path,
        "output_model_destination": os.path.join(job["dir"], "final.safetensors"),
        "output_model_format": "COMFY_LORA",
        "workspace_dir": wd, "cache_dir": os.path.join(job["dir"], "cache"),
        "concept_file_name": os.path.join(job["dir"], "concepts.json"),
        "sample_definition_file_name": os.path.join(job["dir"], "samples.json"),
        "samples": [], "tensorboard": False, "continue_last_backup": False,
        "epochs": int(s["epochs"]), "batch_size": int(s["batch_size"]), "learning_rate": float(s["learning_rate"]),
        "lora_rank": int(s["rank"]), "lora_alpha": float(s["alpha"]), "resolution": str(s["resolution"]),
        "save_every": int(s.get("save_every", 1)), "save_every_unit": "EPOCH", "save_skip_first": 0,
        # One rolling backup (LoRA + optimizer state), refreshed after every pass and at the end, so a
        # finished or stopped run can be continued later. Older ones are pruned to keep disk use small.
        "backup_after": 1, "backup_after_unit": "EPOCH", "backup_before_save": True,
        "rolling_backup": True, "rolling_backup_count": 1,
        "sample_after": 999, "sample_after_unit": "NEVER",
    })
    dt = {"bf16": "BFLOAT_16", "fp16": "FLOAT_16", "fp32": "FLOAT_32"}.get(s.get("precision", "bf16"), "BFLOAT_16")
    cfg["train_dtype"] = cfg["fallback_train_dtype"] = dt
    opt = {"adamw": "ADAMW", "adamw8bit": "ADAMW_8BIT", "adafactor": "ADAFACTOR", "prodigy": "PRODIGY"}.get(s.get("optimizer", "adamw"), "ADAMW")
    cfg.setdefault("optimizer", {})["optimizer"] = opt
    cfg["optimizer"]["fused"] = opt == "ADAMW"          # fused kernels only exist for plain AdamW
    if FAMILIES.get(job["family"], {}).get("model_type"):
        cfg["model_type"] = FAMILIES[job["family"]]["model_type"]
    repo = FAMILIES.get(job["family"], {}).get("repo")
    if repo:   # text encoders and VAE from Hugging Face, the image model from the ComfyUI file
        cfg["base_model_name"] = repo
        cfg["transformer"] = {"model_name": model_path}
    whole = FAMILIES.get(job["family"], {}).get("whole_repo")
    if whole and not _sd3_complete(model_path):
        cfg["base_model_name"] = whole
    if "prediction" in job:   # v-prediction checkpoints (some NoobAI) also use zero terminal SNR
        cfg["force_v_prediction"] = cfg["rescale_noise_scheduler_to_zero_terminal_snr"] = job["prediction"] == "v"
    concept = dict(cfg["concepts"][0]) if cfg.get("concepts") else {}
    concept.update({"name": job["dataset"], "path": ds_dir.replace("\\", "/"), "enabled": True, "include_subdirectories": False})
    concept.setdefault("text", {})["prompt_source"] = "sample"   # caption = same-name .txt
    img = concept.setdefault("image", {})
    img["enable_random_flip"] = bool(s.get("flip", False))
    img["enable_crop_jitter"] = bool(s.get("random_crop", True))
    concept.pop("concept_stats", None)
    cfg["concepts"] = [concept]
    with open(os.path.join(job["dir"], "concepts.json"), "w", encoding="utf-8") as f:
        json.dump([concept], f, indent=1)
    with open(os.path.join(job["dir"], "samples.json"), "w", encoding="utf-8") as f:
        json.dump([], f)
    path = os.path.join(job["dir"], "config.json")
    with open(path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=1)
    # -u / PYTHONUNBUFFERED: otherwise output sits in a buffer and the UI sees no progress
    return _onetrainer_cmd(job, path), ot, {"PYTHONUNBUFFERED": "1"}


def _onetrainer_cmd(job, cfg_path):
    py = os.path.join(job["engine_path"], "venv", "Scripts", "python.exe")
    cmd = [py, "-u", os.path.join("scripts", "train.py")]
    if job.get("preset_path"):
        cmd += ["--preset-path", job["preset_path"]]
    return cmd + ["--config-path", cfg_path]


def _link(src, dst):
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if os.path.exists(dst):
        return
    try:
        os.link(src, dst)          # hard link: no extra disk space, same drive
    except OSError:
        shutil.copy2(src, dst)


def prepare_aitk_models(services_cfg, unet, clip, vae):
    """ai-toolkit looks for Comfy-Org file names under MODELS_PATH; link the user's files there."""
    srcs = {
        os.path.join(AITK_MODELS, "diffusion_models", "qwen_image_2.1_int8_convrot.safetensors"): find_model(services_cfg, "unet", unet) or find_model(services_cfg, "diffusion_models", unet),
        os.path.join(AITK_MODELS, "text_encoders", "qwen3vl_8b_int8_convrot.safetensors"): find_model(services_cfg, "clip", clip) or find_model(services_cfg, "text_encoders", clip),
        os.path.join(AITK_MODELS, "vae", "qwen_image_2.1_vae_bf16.safetensors"): find_model(services_cfg, "vae", vae),
    }
    for dst, src in srcs.items():
        if not src:
            raise TrainError(f"Couldn't find the local model file for {os.path.basename(dst)}.")
        _link(src, dst)
    return AITK_MODELS, srcs


def _yaml(v, ind=0):
    """Tiny YAML writer (dicts/lists/scalars) — avoids a PyYAML dependency."""
    pad = "  " * ind
    if isinstance(v, dict):
        out = []
        for k, x in v.items():
            if isinstance(x, list) and all(not isinstance(i, (dict, list)) for i in x):
                out.append(f"{pad}{k}: [" + ", ".join(_yaml(i) for i in x) + "]")
            elif isinstance(x, (dict, list)) and x:
                out.append(f"{pad}{k}:\n{_yaml(x, ind + 1)}")
            else:
                out.append(f"{pad}{k}: {_yaml(x)}")
        return "\n".join(out)
    if isinstance(v, list):
        if all(not isinstance(x, (dict, list)) for x in v):
            return pad + "[" + ", ".join(_yaml(x) for x in v) + "]" if ind else "[" + ", ".join(_yaml(x) for x in v) + "]"
        return "\n".join(f"{pad}- " + _yaml(x, ind + 1).lstrip() for x in v)
    if isinstance(v, bool):
        return "true" if v else "false"
    if v is None:
        return "null"
    if isinstance(v, (int, float)):
        return repr(v)
    return json.dumps(str(v))   # JSON string == valid YAML double-quoted string


def _aitk_config(job, ds_dir, services_cfg, s, models):
    models_path, _ = prepare_aitk_models(services_cfg, models["unet"], models["clip"], models["vae"])
    cfg = {
        "job": "extension",
        "config": {
            "name": job["id"],
            "process": [{
                "type": "sd_trainer",
                "training_folder": job["dir"],
                "device": "cuda:0",
                "network": {"type": "lora", "linear": int(s["rank"]), "linear_alpha": int(s["alpha"])},
                "save": {"dtype": "float16", "save_every": int(s["save_every"]), "max_step_saves_to_keep": 8},
                "datasets": [{
                    "folder_path": ds_dir, "caption_ext": "txt", "caption_dropout_rate": 0.0, "shuffle_tokens": False,
                    "buckets": True, "resolution": s["resolution"] if isinstance(s["resolution"], list) else [int(s["resolution"])],
                    "cache_latents_to_disk": True, "cache_text_embeddings": True, "num_workers": 0,
                    "flip_x": bool(s.get("flip", False)), "random_crop": bool(s.get("random_crop", False)),
                }],
                "train": {
                    "batch_size": int(s.get("batch_size", 1)), "steps": int(s["steps"]), "gradient_accumulation": 1,
                    "train_unet": True, "train_text_encoder": False, "gradient_checkpointing": True,
                    "cache_text_embeddings": True, "noise_scheduler": "flowmatch", "timestep_type": "shift",
                    "optimizer": s.get("optimizer", "adamw8bit"), "lr": float(s["learning_rate"]),
                    "dtype": s.get("precision", "bf16"),
                    "skip_first_sample": True, "disable_sampling": True,
                },
                "model": {
                    "name_or_path": "Comfy-Org/Qwen-Image-2.1", "extras_name_or_path": "Qwen/Qwen-Image-2.1",
                    "arch": "qwen_image_2", "quantize": True, "qtype": "convrot8",
                    "quantize_te": True, "qtype_te": "convrot8", "low_vram": bool(s.get("low_vram", True)),
                    "model_kwargs": {"rgba": False},
                },
                "sample": {"sampler": "flowmatch", "sample_every": 100000, "width": 1024, "height": 1024,
                           "prompts": ["sample"], "neg": "", "seed": 42, "walk_seed": False, "guidance_scale": 3.0, "sample_steps": 25},
            }],
        },
        "meta": {"name": job["id"], "version": "1.0"},
    }
    path = os.path.join(job["dir"], "config.yaml")
    with open(path, "w", encoding="utf-8") as f:
        f.write(_yaml(cfg) + "\n")
    py = os.path.join(AITK_DIR, "venv", "Scripts", "python.exe")
    env = {"MODELS_PATH": models_path, "PYTHONUNBUFFERED": "1", "TQDM_MININTERVAL": "1"}
    return [py, "-u", "-B", "run.py", path], AITK_DIR, env


# ---- jobs
def _hidden():
    if sys.platform == "win32":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 0
        return {"startupinfo": si, "creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP}
    return {}


def _save_job(job):
    with open(os.path.join(job["dir"], "job.json"), "w", encoding="utf-8") as f:
        json.dump({k: v for k, v in job.items() if not k.startswith("_")}, f, indent=1)


def run_name(req):
    """The name start_job gives a run (and, later, the LoRA kept from it when no name is typed)."""
    return re.sub(r"[^A-Za-z0-9_-]+", "_", req.get("name") or req.get("dataset") or "")[:48]


def start_job(data, services_cfg, req):
    """req: {dataset, family (a FAMILIES key), model (ckpt file or unet), clip, vae, strength, overrides, name}"""
    global _job
    with _lock:
        if _job and _job.get("status") in ("starting", "running"):
            raise TrainError("A training job is already running.")
        ds = req.get("dataset")
        ds_dir = _ds_path(ds)
        imgs = [f for f in os.listdir(ds_dir) if os.path.splitext(f)[1].lower() in IMAGE_EXTS] if os.path.isdir(ds_dir) else []
        if len(imgs) < 3:
            raise TrainError("Add at least 3 images (15–40 recommended).")
        family = req.get("family")
        engine = engine_for(family)
        if not engine:
            raise TrainError("Lumi can't train LoRAs for that model type. Pick another one in step 1.")
        eng = engines(data)[engine]
        if not eng["ready"]:
            raise TrainError(ENGINE_NAMES[engine] + " isn't installed. The README, under LoRA training, says how to add it. Then try again.")
        jid = time.strftime("%Y%m%d-%H%M%S") + "-" + uuid.uuid4().hex[:4]
        job = {"id": jid, "dir": os.path.join(JOBS_DIR, jid), "dataset": ds, "family": family, "engine": engine,
               "engine_path": eng["path"], "name": run_name(req),
               "trigger": _ds_meta(ds).get("trigger", ""), "images": len(imgs), "status": "starting",
               "created": time.time(), "progress": {}, "checkpoints": [], "error": None}
        s = plan_settings(engine, len(imgs), req.get("strength", "balanced"), req.get("overrides"), family)
        job["settings"] = s
        if engine == "onetrainer" and FAMILIES[family].get("unet"):
            model_path = _find_unet(services_cfg, req.get("model", ""))
            why = unet_problem(family, model_path)
            if why:
                raise TrainError(why)
        elif engine == "onetrainer":
            model_path = find_model(services_cfg, "checkpoints", req.get("model", ""))
            why = checkpoint_problem(family, model_path)
            if why:
                raise TrainError(why)
        if engine == "onetrainer":
            if not model_path:
                raise TrainError(f"Checkpoint not found: {req.get('model')}")
            os.makedirs(job["dir"], exist_ok=True)   # only once the files check out, so a refused run leaves nothing behind
            job["base_model"] = req.get("model")
            if "prediction" in s:   # Auto reads it from the checkpoint; unreadable files train as standard
                job["prediction"] = s["prediction"] if s["prediction"] in ("eps", "v") else checkpoint_prediction(model_path) or "eps"
            cmd, cwd, env = _onetrainer_config(job, ds_dir, model_path, s)
            job["total"] = None   # known once the first epoch bar shows steps/epoch
        else:
            os.makedirs(job["dir"], exist_ok=True)
            job["base_model"] = req.get("model")
            cmd, cwd, env = _aitk_config(job, ds_dir, services_cfg, s, {"unet": req.get("model"), "clip": req.get("clip"), "vae": req.get("vae")})
            job["total"] = s["steps"]
        job["log"] = os.path.join(job["dir"], "train.log")
        job["_cmd"] = (cmd, cwd, env)
        return _spawn(job, cmd, cwd, env, services_cfg)


def _spawn(job, cmd, cwd, env, services_cfg, append_log=False):
    """Start the trainer process for a job and begin reading its output. Caller holds _lock."""
    global _job
    # UTF-8 output: trainers print characters like "—" that the Windows console code page can't encode
    full_env = dict(os.environ, PYTHONIOENCODING="utf-8", PYTHONUTF8="1", PYTHONFAULTHANDLER="1", **env)
    logf = open(job["log"], "a" if append_log else "w", encoding="utf-8", errors="replace")
    proc = subprocess.Popen(cmd, cwd=cwd, env=full_env, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                            stderr=subprocess.STDOUT, **_hidden())
    job["_proc"], job["pid"], job["started"] = proc, proc.pid, time.time()
    try:                                    # closing Lumi also stops training (frees the GPU)
        import services
        services._attach(proc)
    except Exception:
        pass
    job["_loras_dir"] = loras_dir(services_cfg)
    _job = job
    _save_job(job)
    threading.Thread(target=_pump, args=(job, proc, logf), daemon=True).start()
    return public(job)


def _ot_last_backup(job):
    """(path, epoch, global step) of an SDXL run's newest OneTrainer backup, or (None, 0, 0).
    Backup folders are named "<timestamp>-backup-<global step>-<epoch>-<epoch step>"."""
    d = os.path.join(job["dir"], "workspace", "backup")
    try:
        names = sorted((n for n in os.listdir(d) if os.path.isdir(os.path.join(d, n))), reverse=True)
    except OSError:
        return None, 0, 0
    for n in names:
        m = re.search(r"-backup-(\d+)-(\d+)-(\d+)$", n)
        if m:
            return os.path.join(d, n), int(m.group(2)), int(m.group(1))
    return None, 0, 0


def can_continue(job):
    if job.get("engine") == "aitoolkit":
        return True
    return job.get("engine") == "onetrainer" and _ot_last_backup(job)[0] is not None


def _continue_onetrainer(job, extra_epochs, services_cfg):
    """Train a finished or stopped SDXL (OneTrainer) run for more passes, from its rolling backup.
    The backup holds the LoRA, optimizer state and progress, so training picks up exactly where it was."""
    extra = int(extra_epochs or 0)
    if not 1 <= extra <= 30:
        raise TrainError("Add between 1 and 30 passes.")
    backup, done_epochs, done_steps = _ot_last_backup(job)
    if not backup:
        raise TrainError("This run has no backup to continue from. Runs trained before Continue existed for SDXL "
                         "can't be continued: use “Train again” instead.")
    cfg_path = os.path.join(job["dir"], "config.json")
    with open(cfg_path, encoding="utf-8") as f:
        cfg = json.load(f)
    new_total = done_epochs + extra
    cfg.update({"epochs": new_total, "continue_last_backup": True})
    with open(cfg_path, "w", encoding="utf-8") as f:
        json.dump(cfg, f, indent=1)
    # The new run overwrites final.safetensors: keep the current one selectable as its pass number.
    fin = os.path.join(job["dir"], "final.safetensors")
    if os.path.isfile(fin):
        save_dir = os.path.join(job["dir"], "workspace", "save")
        os.makedirs(save_dir, exist_ok=True)
        os.replace(fin, os.path.join(save_dir, f"{job['id']}-final-save-{done_steps}-{done_epochs}-0.safetensors"))
        job["checkpoints"] = [c for c in job["checkpoints"] if c["order"] != 10 ** 9]
    _drop_staged(job, services_cfg)
    job["settings"]["epochs"] = new_total
    job["ep_offset"] = done_epochs   # OneTrainer's epoch bar restarts at 0; progress adds this back
    job["total"] = None
    job.setdefault("continued", []).append({"from": done_epochs, "to": new_total, "unit": "epochs", "at": time.time()})
    job.update(status="starting", error=None, ended=None,
               progress={"phase": f"Resuming after pass {done_epochs}…", "epoch": done_epochs, "epochs": new_total})
    job.pop("kept", None)
    cmd = _onetrainer_cmd(job, cfg_path)
    return _spawn(job, cmd, job["engine_path"], {"PYTHONUNBUFFERED": "1"}, services_cfg, append_log=True)


def _drop_staged(job, services_cfg):
    """Staged comparison copies are out of date once a run trains further."""
    shutil.rmtree(os.path.join(loras_dir(services_cfg), "_studio_training", job["id"]), ignore_errors=True)
    for c in job["checkpoints"]:
        c.pop("comfy", None)


def continue_job(jid, extra_steps, services_cfg, extra_epochs=None):
    """Train a finished or stopped run further, resuming from where it got to.
    Qwen (ai-toolkit) picks up the newest <name>*.safetensors in the job folder plus optimizer.pt, reads the
    step from its metadata and continues to the new step target. SDXL (OneTrainer) resumes from its backup."""
    with _lock:
        if _job and _job.get("status") in ("starting", "running", "stopping"):
            raise TrainError("A training job is already running.")
        job = load_job(jid)
        if job.get("status") not in ("done", "stopped"):
            raise TrainError("Only finished or stopped runs can be continued.")
        if job.get("engine") == "onetrainer":
            return _continue_onetrainer(job, extra_epochs, services_cfg)
        if job.get("engine") != "aitoolkit":
            raise TrainError("This run can't be continued.")
        extra = int(extra_steps or 0)
        if not 50 <= extra <= 3000:
            raise TrainError("Add between 50 and 3000 steps.")
        cfg_path = os.path.join(job["dir"], "config.yaml")
        text = open(cfg_path, encoding="utf-8").read()
        m = re.search(r"(?m)^(\s+steps: )(\d+)\s*$", text)
        if not m:
            raise TrainError("Couldn't find the step count in this job's config.")
        old_total = int(m.group(2))
        # Where training actually got to (a stopped run may have ended before its target)
        done_steps = max([c["order"] for c in job.get("checkpoints", []) if c["order"] < 10 ** 9] + [0])
        if any(c["order"] == 10 ** 9 for c in job.get("checkpoints", [])):
            done_steps = old_total
        new_total = done_steps + extra
        text = text[:m.start(2)] + str(new_total) + text[m.end(2):]
        with open(cfg_path, "w", encoding="utf-8") as f:
            f.write(text)
        # Keep the current final version selectable as "step N" (the new run overwrites <name>.safetensors).
        out_dir = os.path.join(job["dir"], job["id"])
        final = os.path.join(out_dir, job["id"] + ".safetensors")
        if os.path.isfile(final):
            dst = os.path.join(out_dir, f"{job['id']}_{done_steps:09d}.safetensors")
            if not os.path.exists(dst):
                shutil.copyfile(final, dst)    # new file = newest, so ai-toolkit resumes from it
            job["checkpoints"] = [c for c in job["checkpoints"] if c["order"] != 10 ** 9]
        _drop_staged(job, services_cfg)
        job["settings"]["steps"] = new_total
        job["total"] = new_total
        job.setdefault("continued", []).append({"from": done_steps, "to": new_total, "at": time.time()})
        job.update(status="starting", error=None, progress={"phase": f"Resuming from step {done_steps}…"}, ended=None)
        job.pop("kept", None)
        py = os.path.join(AITK_DIR, "venv", "Scripts", "python.exe")
        env = {"MODELS_PATH": AITK_MODELS, "PYTHONUNBUFFERED": "1", "TQDM_MININTERVAL": "1"}
        return _spawn(job, [py, "-u", "-B", "run.py", cfg_path], AITK_DIR, env, services_cfg, append_log=True)


# tqdm lines: "desc:  45%|████  | 7/16 [00:12<00:15,  1.9s/it, loss=0.123]"
BAR = re.compile(r"(?:(?P<desc>[\w .-]+?):\s*)?(?P<pct>\d+)%\|[^|]*\|\s*(?P<n>\d+)/(?P<tot>\d+)\s*\[(?P<el>[\d:]+)<(?P<eta>[\d:?]+)(?P<rest>[^\]]*)\]")
LOSS = re.compile(r"loss[=:]\s*(?P<l>[\d.]+(?:e[-+]?\d+)?)", re.I)


def _secs(t):
    try:
        parts = [int(x) for x in t.split(":")]
    except ValueError:
        return None
    s = 0
    for p in parts:
        s = s * 60 + p
    return s


def _pump(job, proc, logf):
    """Read trainer output, keep a log, parse progress, collect checkpoints."""
    buf = b""
    tail = []
    try:
        while True:
            chunk = proc.stdout.read1(4096) if hasattr(proc.stdout, "read1") else proc.stdout.read(4096)
            if not chunk:
                break
            buf += chunk
            parts = re.split(rb"[\r\n]", buf)
            buf = parts.pop()
            for raw in parts:
                line = raw.decode("utf-8", errors="replace").strip()
                if not line:
                    continue
                _parse_line(job, line)
                if not BAR.search(line):          # don't flood the log with progress redraws
                    logf.write(line + "\n")
                    tail.append(line)
                    tail[:] = tail[-60:]
            logf.flush()
            job["tail"] = tail[-25:]
            _scan_checkpoints(job)
    finally:
        code = proc.wait()
        logf.close()
        _scan_checkpoints(job)
        if job["status"] == "stopping":
            job["status"] = "stopped"
        elif code == 0 and job["checkpoints"]:
            job["status"] = "done"
            job["progress"]["pct"] = 100
        else:
            job["status"] = "error"
            job["error"] = _diagnose(tail, code)
        job["ended"] = time.time()
        _save_job(job)


def _parse_line(job, line):
    m = BAR.search(line)
    p = job["progress"]
    if job["status"] == "starting" and (m or "epoch" in line.lower()):
        job["status"] = "running"
    if not m:
        low = line.lower()
        for key, label in (("caching", "Preparing the pictures…"), ("loading", "Loading the model…"), ("quantiz", "Shrinking the model to fit…")):
            if key in low and len(line) < 160:
                p["phase"] = label
        return
    desc = (m.group("desc") or "").strip().lower()
    n, tot = int(m.group("n")), int(m.group("tot"))
    lm = LOSS.search(m.group("rest") or "")
    if job["engine"] == "onetrainer":
        if desc.startswith("epoch"):
            off = job.get("ep_offset", 0)        # a continued run's bar counts only the new passes
            p["epoch"], p["epochs"] = n + off, tot + off
        elif desc.startswith("step"):
            p["spe"] = tot                       # steps per epoch
            ep = p.get("epoch", 0)
            p["step"] = ep * tot + n
            p["total"] = tot * (p.get("epochs") or job["settings"]["epochs"])
            el, eta = _secs(m.group("el")), _secs(m.group("eta"))
            if el is not None and eta is not None and n:
                per = (el + eta) / max(1, tot)  # s/step this epoch
                p["eta"] = int(eta + per * tot * max(0, (p.get("epochs") or 0) - ep - 1))
            p["phase"] = "Training"
        else:
            return
    else:
        if tot < 10:                             # ignore tiny bars (loading shards etc.)
            return
        if tot != job["settings"]["steps"]:
            p["phase"] = "Preparing (caching)…"
            return
        p["step"], p["total"] = n, tot
        p["eta"] = _secs(m.group("eta"))
        p["phase"] = "Training"
    if lm:
        p["loss"] = float(lm.group("l"))
        hist = p.setdefault("losses", [])
        if not hist or hist[-1][0] != p.get("step"):
            hist.append([p.get("step"), p["loss"]])
            del hist[:-400]
    if p.get("total"):
        p["pct"] = round(100.0 * p.get("step", 0) / p["total"], 1)


def _scan_checkpoints(job):
    if job["engine"] == "onetrainer":
        files = glob.glob(os.path.join(job["dir"], "workspace", "save", "*.safetensors"))
        fin = os.path.join(job["dir"], "final.safetensors")
        if os.path.isfile(fin):
            files.append(fin)
        def label(f):
            m = re.search(r"-save-(\d+)-(\d+)-", os.path.basename(f))
            return (f"epoch {m.group(2)}", int(m.group(1))) if m else ("final", 10 ** 9)
    else:
        files = glob.glob(os.path.join(job["dir"], job["id"], "*.safetensors"))
        def label(f):
            m = re.search(r"_(\d{9})\.safetensors$", f)
            return (f"step {int(m.group(1))}", int(m.group(1))) if m else ("final", 10 ** 9)
    known = {c["src"] for c in job["checkpoints"]}
    changed = False
    for f in files:
        if f in known:
            continue
        try:                                   # skip files still being written
            sz = os.path.getsize(f)
            time.sleep(0.2)
            if os.path.getsize(f) != sz or sz == 0:
                continue
        except OSError:
            continue
        name, order = label(f)
        job["checkpoints"].append({"src": f, "label": name, "order": order})
        changed = True
    if changed:
        job["checkpoints"].sort(key=lambda c: c["order"])
        _save_job(job)


def _diagnose(tail, code):
    text = "\n".join(tail[-40:])
    low = text.lower()
    if "out of memory" in low or "cuda oom" in low or "outofmemory" in low:
        return "The graphics card ran out of memory. Try Light strength, fewer or smaller pictures, or close other apps that use the graphics card (Lumi frees Ollama and ComfyUI by itself)."
    if "gatedrepo" in low or "gated repo" in low or "401 client error" in low or "403 client error" in low:
        return ("Hugging Face didn't let the trainer download this model's extra files. Accept the licence on the model's "
                "Hugging Face page, put your token in the Hugging Face Token box on OneTrainer's model tab, then try again.")
    if "no kernel image" in low or "sm_120" in low:
        return "The trainer doesn't support this graphics card yet. Install its newest version (see the README, LoRA training), then try again."
    if "torchvision::nms does not exist" in low or "could not import module 't5encodermodel'" in low:
        return ("The Qwen Image trainer is missing one of its files, usually because an antivirus removed it. Allow "
                "Lumi's tools folder in your antivirus, then reinstall the trainer (see the README, LoRA training) and try again.")
    last = [l for l in tail if l.strip()][-6:]
    return f"The trainer stopped with an error (code {code}). Its last lines:\n" + "\n".join(last)


def stop_job():
    job = _job
    if not job or job.get("status") not in ("starting", "running"):
        raise TrainError("No running job.")
    job["status"] = "stopping"
    p = job["_proc"]
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
    else:
        p.terminate()
    return public(job)


def public(job):
    if not job:
        return None
    out = {k: v for k, v in job.items() if not k.startswith("_") and k not in ("engine_path", "preset_path")}
    out["checkpoints"] = [{"label": c["label"], "order": c["order"], "comfy": c.get("comfy")} for c in job.get("checkpoints", [])]
    out["can_continue"] = can_continue(job)
    return out


def current():
    return public(_job)


def load_job(jid):
    if _job and _job["id"] == jid:
        return _job
    p = os.path.join(JOBS_DIR, re.sub(r"[^\w-]", "", jid), "job.json")
    try:
        with open(p, encoding="utf-8") as f:
            j = json.load(f)
    except (OSError, ValueError):
        raise TrainError("Job not found.")
    if j.get("status") in ("starting", "running", "stopping"):
        j["status"] = "stopped"   # the server restarted while it ran
    return j


def list_jobs():
    out = []
    if os.path.isdir(JOBS_DIR):
        for jid in sorted(os.listdir(JOBS_DIR), reverse=True)[:30]:
            try:
                out.append(public(load_job(jid)))
            except TrainError:
                pass
    return out


def _tree_size(path):
    total = 0
    for root, _, files in os.walk(path):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def project_runs(dataset, services_cfg):
    """All runs of one project, newest first, with disk use (run folder + comparison copies)."""
    staged_root = os.path.join(loras_dir(services_cfg), "_studio_training")
    out = []
    if os.path.isdir(JOBS_DIR):
        for jid in sorted(os.listdir(JOBS_DIR), reverse=True):
            try:
                j = load_job(jid)
            except TrainError:
                continue
            if j.get("dataset") != dataset:
                continue
            pub = public(j)
            pub["size"] = _tree_size(os.path.join(JOBS_DIR, jid))
            pub["staged_size"] = _tree_size(os.path.join(staged_root, jid))
            out.append(pub)
    return out


def _check_not_running(jid):
    if _job and _job["id"] == jid and _job.get("status") in ("starting", "running", "stopping"):
        raise TrainError("This run is still training — stop it first.")


def unstage_job(jid, services_cfg):
    """Delete only the comparison copies of a run (they're recreated by Render comparison)."""
    _check_not_running(jid)
    job = load_job(jid)
    d = os.path.join(loras_dir(services_cfg), "_studio_training", job["id"])
    freed = _tree_size(d)
    shutil.rmtree(d, ignore_errors=True)
    for c in job.get("checkpoints", []):
        c.pop("comfy", None)
    if os.path.isdir(job["dir"]):
        _save_job(job)
    return freed


def delete_job(jid, services_cfg):
    """Delete a whole run: its folder (all versions, logs, caches) and its comparison copies.
    LoRAs that were kept were copied to the loras folder, so they are not affected."""
    _check_not_running(jid)
    job = load_job(jid)
    if os.path.dirname(os.path.abspath(job["dir"])) != os.path.abspath(JOBS_DIR):
        raise TrainError("Unexpected run folder — not deleting.")
    freed = unstage_job(jid, services_cfg) + _tree_size(job["dir"])
    shutil.rmtree(job["dir"], ignore_errors=True)
    if os.path.isdir(job["dir"]):
        raise TrainError("Some files couldn't be deleted (in use?). Close anything using them and try again.")
    return freed


def stage_checkpoints(jid, services_cfg):
    """Copy checkpoints where ComfyUI can load them (loras/_studio_training/<job>/) for the comparison grid."""
    job = load_job(jid)
    dest = os.path.join(loras_dir(services_cfg), "_studio_training", job["id"])
    os.makedirs(dest, exist_ok=True)
    for c in job["checkpoints"]:
        fn = re.sub(r"\W+", "_", c["label"]) + ".safetensors"
        dst = os.path.join(dest, fn)
        if not os.path.isfile(dst):
            shutil.copy2(c["src"], dst)
        c["comfy"] = f"_studio_training\\{job['id']}\\{fn}"
    _save_job(job)
    return public(job)


def kept_lora_name(name, run_name):
    """The file name (without .safetensors) that keep_checkpoint uses; a blank name means the run's own."""
    return re.sub(r"[^A-Za-z0-9_-]+", "_", name or run_name).strip("_")[:60] or "my_lora"


def keep_checkpoint(jid, label, name, services_cfg, registry):
    job = load_job(jid)
    c = next((c for c in job["checkpoints"] if c["label"] == label), None)
    if not c:
        raise TrainError("Checkpoint not found.")
    safe = kept_lora_name(name, job["name"])
    d = loras_dir(services_cfg)
    dst, n = os.path.join(d, safe + ".safetensors"), 1
    while os.path.exists(dst):
        n += 1
        dst = os.path.join(d, f"{safe}_v{n}.safetensors")
    shutil.copy2(c["src"], dst)
    staged = os.path.join(d, "_studio_training", job["id"])
    if os.path.isdir(staged):
        shutil.rmtree(staged, ignore_errors=True)
    for c2 in job["checkpoints"]:
        c2.pop("comfy", None)
    job["kept"] = os.path.basename(dst)
    _save_job(job)
    entry = {"file": os.path.basename(dst), "trigger": job.get("trigger", ""), "family": job["family"],
             "base_model": job.get("base_model"), "dataset": job["dataset"], "checkpoint": label, "created": time.time()}
    if job.get("prediction"):
        entry["prediction"] = job["prediction"]
    registry[entry["file"]] = entry
    return entry
