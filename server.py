"""
Lumi's local server.

Serves the web UI and passes requests through to Ollama and ComfyUI, so the page
never runs into CORS problems. Uses only the Python standard library.

    python server.py            -> http://127.0.0.1:8765

Environment overrides: OLLAMA_URL, COMFY_URL, PORT, STUDIO_DATA_DIR, NO_BROWSER=1, NO_AUTOSTART=1
"""

import base64
import http.server
import io
import json
import mimetypes
import os
import re
import secrets
import socket
import socketserver
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
import webbrowser

if os.name == "nt":
    # Lumi runs under pythonw (no console), so every console program it starts (taskkill, git, python,
    # the trainers…) would otherwise open its own console window that flashes up. Hide them all by default;
    # GUI programs (the Edge app window) ignore this flag.
    import subprocess

    _popen_init = subprocess.Popen.__init__

    def _hidden_popen_init(self, *args, **kwargs):
        flags = kwargs.get("creationflags", 0)
        if len(args) < 14 and not flags & (0x10 | 0x08 | 0x08000000):   # NEW_CONSOLE / DETACHED / NO_WINDOW already chosen
            kwargs["creationflags"] = flags | 0x08000000                 # CREATE_NO_WINDOW
        _popen_init(self, *args, **kwargs)

    subprocess.Popen.__init__ = _hidden_popen_init

import code_tools
import recycle
import safety
import roleplay
import services
import trainer

OLLAMA_URL = os.environ.get("OLLAMA_URL", "http://127.0.0.1:11434").rstrip("/")
COMFY_URL = os.environ.get("COMFY_URL", "http://127.0.0.1:8188").rstrip("/")
safety.OLLAMA_URL = OLLAMA_URL

# Only the Ollama and ComfyUI calls Lumi itself makes go through. Anything else (making models
# with their own system prompt, raw prompts, ComfyUI's file and extension endpoints) is refused.
OLLAMA_ALLOWED = {"api/chat", "api/generate", "api/ps", "api/tags", "api/show", "api/version"}
COMFY_ALLOWED = ("prompt", "view", "history", "queue", "interrupt", "free", "system_stats", "object_info", "upload/image")
PORT = int(os.environ.get("PORT", "8765"))
APP_DIR = os.path.dirname(os.path.abspath(__file__))
WEB_DIR = os.path.join(APP_DIR, "web")
DATA_FILE = os.path.join(APP_DIR, "studio_data.json")
DEFAULT_OUTPUT_DIR = os.path.join(APP_DIR, "outputs")
SESSIONS_DIR = os.path.join(APP_DIR, "code_sessions")
CODE_ATT_DIR = os.path.join(SESSIONS_DIR, "attachments")   # files you attach in the Code tab, kept with their own names
DATA_DIR = os.environ.get("STUDIO_DATA_DIR") or os.path.join(APP_DIR, "data")   # override for tests
STORE_DIR = os.path.join(DATA_DIR, "store")   # chats, settings, gallery… (was only in browser storage)
STORE_KEY = re.compile(r"^[A-Za-z0-9_.-]{1,64}$")
roleplay.init(DATA_DIR)   # characters, roleplay chats, memories and character pictures: DATA_DIR/roleplay


def store_read_all():
    out = {}
    if os.path.isdir(STORE_DIR):
        for fn in os.listdir(STORE_DIR):
            if fn.endswith(".json") and STORE_KEY.match(fn[:-5]):
                try:
                    with open(os.path.join(STORE_DIR, fn), encoding="utf-8") as f:
                        out[fn[:-5]] = json.load(f)
                except (OSError, ValueError):
                    continue   # a damaged file shouldn't break the page; the browser copy is the fallback
                if fn == "convs.json" and externalize_chat_images(out["convs"]):
                    store_write("convs", out["convs"])     # rewrite without the inline images
    return out


THUMB_DIR = os.path.join(DATA_DIR, "thumbs")
THUMB_SIZES = (256, 384, 512)


def thumb_bytes(path, want):
    """A small cached JPEG preview of an image file, so grids of many pictures don't decode
    full-size images. Uses Pillow when it is installed; returns None (serve the original) otherwise."""
    try:
        from PIL import Image, ImageOps
    except ImportError:
        return None
    size = min(THUMB_SIZES, key=lambda s: abs(s - want))
    try:
        st = os.stat(path)
        key = f"{os.path.abspath(path).lower()}|{st.st_mtime_ns}|{st.st_size}|{size}"
        out = os.path.join(THUMB_DIR, uuid.uuid5(uuid.NAMESPACE_URL, key).hex + ".jpg")
        if not os.path.isfile(out):
            with Image.open(path) as im:
                if getattr(im, "is_animated", False):
                    im.seek(0)
                im = ImageOps.exif_transpose(im)
                im.thumbnail((size, size), Image.LANCZOS)
                if im.mode != "RGB":
                    bg = Image.new("RGB", im.size, (23, 18, 31))   # night-plum behind transparency
                    im = im.convert("RGBA")
                    bg.paste(im, mask=im.getchannel("A"))
                    im = bg
                os.makedirs(THUMB_DIR, exist_ok=True)
                tmp = out + f".{threading.get_ident()}.tmp"
                im.save(tmp, "JPEG", quality=85, optimize=True)
                os.replace(tmp, out)
        elif time.time() - os.path.getmtime(out) > 86400:
            os.utime(out)   # mark as still in use, so the start-up tidy-up keeps it
        with open(out, "rb") as f:
            return f.read()
    except Exception:
        return None   # unreadable/unsupported format: the caller sends the original file


THUMB_KEEP_DAYS = 30


def tidy_thumbs():
    """Delete previews nobody has looked at for THUMB_KEEP_DAYS (their pictures were deleted, changed or
    just aren't viewed any more); they are remade on demand. Runs once at start, in the background."""
    if not os.path.isdir(THUMB_DIR):
        return
    cutoff, n = time.time() - THUMB_KEEP_DAYS * 86400, 0
    for fn in os.listdir(THUMB_DIR):
        p = os.path.join(THUMB_DIR, fn)
        try:
            if fn.endswith(".tmp") or os.path.getmtime(p) < cutoff:
                os.remove(p)
                n += 1
        except OSError:
            pass
    if n:
        print(f"Tidied {n} unused image preview(s).")


def thumb_width(path):
    """?w=N on an image request asks for a thumbnail; 0 means the full file."""
    q = urllib.parse.parse_qs(path.split("?", 1)[1]) if "?" in path else {}
    try:
        return max(0, min(1024, int(q.get("w", ["0"])[0])))
    except ValueError:
        return 0


CHAT_IMG_DIR = os.path.join(DATA_DIR, "chat_images")
CHAT_IMG_ID = re.compile(r"^[0-9a-f]{40}\.(png|jpg|webp|gif)$")


def save_chat_image(b64):
    """Store one attached image as a file (named by its content hash, so duplicates are stored once)."""
    import base64
    import hashlib
    if "," in b64[:100]:
        b64 = b64.split(",", 1)[1]
    raw = base64.b64decode(b64)
    ok, why = safety.picture_check(raw)
    if not ok:
        raise ValueError(safety.PICTURE_MESSAGES[why])
    if raw[:8] == bytes.fromhex("89504e470d0a1a0a"):
        ext = "png"
    elif raw[:3] == bytes.fromhex("ffd8ff"):
        ext = "jpg"
    elif raw[8:12] == b"WEBP":
        ext = "webp"
    elif raw[:4] == b"GIF8":
        ext = "gif"
    else:
        ext = "png"
    fid = hashlib.sha1(raw).hexdigest() + "." + ext
    os.makedirs(CHAT_IMG_DIR, exist_ok=True)
    path = os.path.join(CHAT_IMG_DIR, fid)
    if not os.path.exists(path):
        with open(path, "wb") as f:
            f.write(raw)
    return fid


def externalize_chat_images(convs):
    """Replace base64 images inside chat messages with file references. Returns True if anything changed.
    (Older versions kept images inline, which made the chat file — and the page — tens of MB.)"""
    changed = False
    for c in convs if isinstance(convs, list) else []:
        for m in c.get("messages") or []:
            imgs = m.get("images")
            if imgs:
                ids = list(m.get("imgIds") or [])
                for b in imgs:
                    if isinstance(b, str) and len(b) > 64:
                        ids.append(save_chat_image(b))
                m["imgIds"] = ids
                del m["images"]
                changed = True
    return changed


def png_text_chunks(data):
    """tEXt/iTXt chunks of a PNG (ComfyUI stores its graph as JSON under "prompt")."""
    import struct
    import zlib
    out = {}
    if data[:8] != bytes.fromhex("89504e470d0a1a0a"):
        return out
    i = 8
    while i + 8 <= len(data):
        n, t = struct.unpack(">I4s", data[i:i + 8])
        chunk = data[i + 8:i + 8 + n]
        i += 12 + n
        if t == b"tEXt":
            k, _, v = chunk.partition(b"\0")
            out[k.decode("latin-1")] = v.decode("utf-8", "replace")
        elif t == b"iTXt":
            k, _, rest = chunk.partition(b"\0")
            comp, rest = rest[0], rest[2:]
            _, _, rest = rest.partition(b"\0")      # language tag
            _, _, text = rest.partition(b"\0")      # translated keyword
            out[k.decode("latin-1")] = (zlib.decompress(text) if comp else text).decode("utf-8", "replace")
        elif t == b"IEND":
            break
    return out


def generation_info(data):
    """Pull the settings a person cares about out of an embedded ComfyUI graph."""
    chunks = png_text_chunks(data)
    try:
        g = json.loads(chunks.get("prompt") or "")
    except ValueError:
        return {"found": False}
    info = {"found": True, "loras": [], "models": {}}
    links = lambda v: isinstance(v, list)
    blank_canvas = False   # an empty latent means a new picture, even when reference images guide it
    # Text nodes that feed a sampler's positive input, also through nodes in between (FLUX.1 guidance, Kontext)
    pos_nodes = set()

    def upstream(link):
        if links(link) and link and isinstance(link[0], str) and link[0] not in pos_nodes and isinstance(g.get(link[0]), dict):
            pos_nodes.add(link[0])
            for k, v in (g[link[0]].get("inputs") or {}).items():
                if k != "negative":   # ControlNet nodes carry both prompts
                    upstream(v)
    for m in g.values():
        if isinstance(m, dict) and isinstance(m.get("inputs"), dict):
            upstream(m["inputs"].get("positive"))
    kontext_refs = 0
    for nid, n in g.items():
        ct, ins = n.get("class_type", ""), n.get("inputs", {})
        if ct in ("KSampler", "KSamplerAdvanced"):
            for k in ("seed", "noise_seed", "steps", "cfg", "sampler_name", "scheduler", "denoise"):
                if k in ins and not links(ins[k]):
                    info["seed" if k == "noise_seed" else k] = ins[k]
        elif ct.startswith("LoraLoader"):
            info["loras"].append({"name": ins.get("lora_name"), "strength": ins.get("strength_model", ins.get("strength"))})
        elif ct == "TextEncodeQwenImage21":
            info["prompt"], info["negative"] = ins.get("prompt"), ins.get("negative_prompt")
            refs = [k for k in ins if k.startswith("images.image_")]
            if refs:
                info["edit_refs"] = len(refs)
        elif ct == "CLIPTextEncode" and isinstance(ins.get("text"), str):
            # the positive one feeds a sampler's "positive" input
            info["prompt" if nid in pos_nodes else "negative"] = ins["text"]
        elif ct in ("EmptyLatentImage", "EmptySD3LatentImage") and not links(ins.get("width")):
            info["width"], info["height"], info["batch"] = ins.get("width"), ins.get("height"), ins.get("batch_size")
            blank_canvas = True
        elif ct == "UNETLoader":
            info["models"]["image model"] = ins.get("unet_name")
        elif ct == "CLIPLoader":
            info["models"]["text encoder"] = ins.get("clip_name")
            if ins.get("type") == "chroma":
                info["recipe"] = "chroma"
            elif ins.get("type") == "lumina2":   # Z-Image's text encoder
                info["recipe"] = "zimage"
        elif ct == "DualCLIPLoader":
            info["models"]["text encoder"], info["models"]["text encoder 2"] = ins.get("clip_name1"), ins.get("clip_name2")
            if ins.get("type") == "flux":
                info.setdefault("recipe", "flux")
        elif ct == "ReferenceLatent":
            kontext_refs += 1
        elif ct == "VAELoader":
            info["models"]["vae"] = ins.get("vae_name")
        elif ct == "CheckpointLoaderSimple":
            info["models"]["checkpoint"] = ins.get("ckpt_name")
    if "width" not in info:
        import struct
        if data[12:16] == b"IHDR":
            info["width"], info["height"] = struct.unpack(">II", data[16:24])
    if info.get("recipe") == "flux":   # Lumi's FLUX.1 dev recipe sets the guidance; schnell has none
        info["recipe"] = "kontext" if kontext_refs else "flux_dev" if any(
            isinstance(n, dict) and n.get("class_type") == "FluxGuidance" for n in g.values()) else "flux_schnell"
    types = {n.get("class_type") for n in g.values() if isinstance(n, dict)}
    if info.get("recipe") == "zimage" and ("ConditioningZeroOut" in types
                                           or re.search(r"turbo", info["models"].get("image model") or "", re.I)):
        info["recipe"] = "zimage_turbo"
    if "checkpoint" in info["models"] and "ModelSamplingAuraFlow" in types:
        info["recipe"] = "lumina2"
    elif "checkpoint" in info["models"] and ("TripleCLIPLoader" in types or "EmptySD3LatentImage" in types):
        info["recipe"] = "sd35"
    if kontext_refs:
        info["edit_refs"] = kontext_refs
    if info.get("edit_refs") and blank_canvas:
        info["refs"] = info.pop("edit_refs")
    info["mode"] = "edit" if info.get("edit_refs") else "create"
    return info


def store_write(key, value):
    if key == "convs":
        externalize_chat_images(value)
    os.makedirs(STORE_DIR, exist_ok=True)
    path = os.path.join(STORE_DIR, key + ".json")
    if value is None:
        if os.path.exists(path):
            os.remove(path)
        return
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(value, f, ensure_ascii=False)
    os.replace(tmp, path)
IMAGE_EXTS = {".png", ".jpg", ".jpeg", ".webp", ".gif"}

# Image library: the app only ever knows about files it saved itself.
# data = {"output_dir": str, "files": {id: absolute_path}}
# The output folder is never scanned, so other images in it are never shown,
# and only files listed here can be deleted.
_lock = threading.Lock()


def load_data():
    try:
        with open(DATA_FILE, encoding="utf-8") as f:
            d = json.load(f)
    except (OSError, ValueError):
        d = {}
    d.setdefault("output_dir", DEFAULT_OUTPUT_DIR)
    d.setdefault("files", {})
    d.setdefault("workspaces", [])
    d.setdefault("loras", {})
    if "services" not in d:          # auto-detect Ollama / ComfyUI launch settings once; editable afterwards
        d["services"] = services.detect()
    else:                            # look again for anything installed (or moved) since, keeping your own choices
        svc, found = d["services"], services.detect()
        if not os.path.isfile(svc.get("ollama_exe") or ""):
            svc["ollama_exe"] = found["ollama_exe"]
        if not (os.path.isfile(svc.get("comfy_python") or "") and os.path.isfile(svc.get("comfy_main") or "")):
            for k in ("comfy_python", "comfy_main", "comfy_args"):
                svc[k] = found[k]
    return d


_removed = {"files": set(), "loras": set()}   # keys this process deleted (so a merge doesn't bring them back)


def save_data(d):
    """Write studio_data.json, merging the file/LoRA registries with what's on disk so a second
    running copy of the app can't wipe out entries the other one added."""
    try:
        with open(DATA_FILE, encoding="utf-8") as f:
            disk = json.load(f)
    except (OSError, ValueError):
        disk = {}
    for key in ("files", "loras"):
        merged = dict(disk.get(key) or {})
        merged.update(d.get(key) or {})
        for k in _removed[key]:
            merged.pop(k, None)
        d[key] = merged
    tmp = DATA_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(d, f, indent=1)
    os.replace(tmp, DATA_FILE)


DATA = load_data()


def file_path_for(fid):
    """Registry lookup; re-reads the file in case another running copy registered it."""
    path = DATA["files"].get(fid)
    if path is None and fid not in _removed["files"]:
        path = (load_data().get("files") or {}).get(fid)
        if path:
            DATA["files"][fid] = path
    return path


APP_IMAGE_NAME = re.compile(r"^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}_[A-Za-z0-9_-]+_\d+\.(png|jpe?g|webp|gif)$", re.I)


def comfy_output_dir():
    args = DATA.get("services", {}).get("comfy_args", [])
    return args[args.index("--output-directory") + 1] if "--output-directory" in args else None


def _inside(path, folder):
    try:
        return bool(folder) and os.path.commonpath([os.path.normcase(os.path.realpath(path)),
                                                    os.path.normcase(os.path.realpath(folder))]) == os.path.normcase(os.path.realpath(folder))
    except ValueError:
        return False

# Per-run secret. index.html gets it injected; every /api/* call must send it back in a header.
# A web page on another site can't read it, so it can't drive the file/command tools (CSRF).
# It lives only in memory and in pages this server sends: never on disk, so reading a file can't reveal it.
# A new one is made each start; a page left open fetches it from /session-token (same-origin only).
TOKEN = secrets.token_urlsafe(32)
DATA.pop("token", None)   # older versions kept it in studio_data.json: the next save drops it
ALLOWED_HOSTS = {f"127.0.0.1:{PORT}", f"localhost:{PORT}"}

def free_gpu():
    """Unload Ollama models and ComfyUI's models so training gets the whole GPU."""
    try:
        with urllib.request.urlopen(OLLAMA_URL + "/api/ps", timeout=5) as r:
            for m in json.load(r).get("models", []):
                req = urllib.request.Request(OLLAMA_URL + "/api/generate", data=json.dumps({"model": m["name"], "keep_alive": 0}).encode(),
                                             headers={"Content-Type": "application/json"})
                urllib.request.urlopen(req, timeout=30).read()
    except Exception:
        pass
    try:
        req = urllib.request.Request(COMFY_URL + "/free", data=json.dumps({"unload_models": True, "free_memory": True}).encode(),
                                     headers={"Content-Type": "application/json"})
        urllib.request.urlopen(req, timeout=30).read()
    except Exception:
        pass


UPSTREAMS = {
    "/ollama/": ("Ollama", OLLAMA_URL),
    "/comfy/": ("ComfyUI", COMFY_URL),
}

# Request headers we pass through to the upstream. Origin/Referer/Host are
# deliberately dropped so ComfyUI's origin check sees a plain local request.
FORWARD_REQ_HEADERS = ("Content-Type", "Accept")
FORWARD_RESP_HEADERS = ("Content-Type", "Content-Disposition", "Cache-Control")


_TEXT_REFUSED = {
    "caption": "Lumi can't save this caption: it doesn't fit Lumi's content rules. The old caption was kept.",
    "trigger": "Lumi can't use this trigger word: it doesn't fit Lumi's content rules. Pick another word.",
    "classword": "Lumi can't use this word: it doesn't fit Lumi's content rules. Pick another word.",
}


def _training_text_problem(old, new, keys):
    """Word check for new or changed LoRA training text. Returns a message to show, or None."""
    for k in keys:
        v = new.get(k)
        if not isinstance(v, str) or v.strip() == str(old.get(k) or "").strip():
            continue
        if safety.picture_hit(v):
            return _TEXT_REFUSED[k]
    return None


NAME_REFUSED = "Lumi can't use that name, because the Images tab would refuse to load it. Pick a different name."


def _add_negative_to_shared_encoders(prompt_body):
    """Some text encoders (Qwen Image) take the prompt and the negative prompt in one node. Add the safety
    negative to their negative text, after the request has passed comfy_check."""
    for node in (prompt_body.get("prompt") or {}).values():
        inputs = node.get("inputs") if isinstance(node, dict) else None
        if not isinstance(inputs, dict):
            continue
        for k, v in list(inputs.items()):
            if isinstance(v, str) and k.lower().startswith("negative") and re.search(r"prompt|text", k, re.I) \
                    and safety.NEGATIVE not in v:
                inputs[k] = (v + ", " if v.strip() else "") + safety.NEGATIVE


def _input_pictures_problem(prompt_body):
    """Pictures a workflow loads by name (edit and reference pictures) are checked again here, whether or not
    they came in through Lumi's upload. Returns a PICTURE_MESSAGES key, or None."""
    for node in (prompt_body.get("prompt") or {}).values():
        if not isinstance(node, dict) or "LoadImage" not in str(node.get("class_type") or ""):
            continue
        for k, v in (node.get("inputs") or {}).items():
            if k != "image" or not isinstance(v, str) or not v.strip():
                continue
            m = re.match(r"^(.*?)(?:\s*\[(input|output|temp)\])?$", v.strip())
            path, kind = m.group(1), m.group(2) or "input"
            sub, _, name = path.replace("\\", "/").rpartition("/")
            url = f"{COMFY_URL}/view?" + urllib.parse.urlencode({"filename": name, "subfolder": sub, "type": kind})
            try:
                with urllib.request.urlopen(url, timeout=120) as r:
                    raw = r.read()
            except (urllib.error.URLError, OSError, ValueError):
                return "unchecked"
            ok, why = safety.picture_check(raw)
            if not ok:
                return why
    return None


class Handler(http.server.SimpleHTTPRequestHandler):
    protocol_version = "HTTP/1.0"  # connection closes after each response -> easy streaming

    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=WEB_DIR, **kwargs)

    def log_message(self, fmt, *args):
        # Keep the console quiet except for errors.
        pass

    def end_headers(self):
        if not self.path.startswith(("/ollama/", "/comfy/", "/files/")):
            self.send_header("Cache-Control", "no-store")
        super().end_headers()

    # ---- routing
    def _upstream(self):
        for prefix, (name, base) in UPSTREAMS.items():
            if self.path.startswith(prefix):
                return name, base + "/" + self.path[len(prefix):]
        return None

    def _drain(self):
        """Read (and discard) the request body before refusing it. Otherwise the browser is still sending a
        big upload when the connection closes, and it only reports a vague "Failed to fetch"."""
        n = int(self.headers.get("Content-Length") or 0)
        while n > 0:
            chunk = self.rfile.read(min(n, 1 << 20))
            if not chunk:
                break
            n -= len(chunk)

    def _guard(self):
        """Reject DNS-rebinding hosts everywhere, and /api calls without the session token."""
        global LAST_HIT
        LAST_HIT = time.time()   # an open Lumi window polls every 15 s
        if self.headers.get("Host", "") not in ALLOWED_HOSTS:
            self._drain()
            self.send_error(403, "Bad host")
            return False
        sent = self.headers.get("X-Studio-Token", "")
        if not sent and "?" in self.path:
            sent = urllib.parse.parse_qs(self.path.split("?", 1)[1]).get("t", [""])[0]
        if self.path.startswith("/api/") and not secrets.compare_digest(sent, TOKEN):
            self._drain()
            self._json(403, {"error": "STALE_TOKEN: This page is out of date (the app was restarted) — reload the page."})
            return False
        return True

    def do_GET(self):
        if not self._guard():
            return
        up = self._upstream()
        if up:
            return self._proxy("GET", *up)
        if self.path.startswith("/files/"):
            return self._serve_file()
        if self.path == "/session-token":
            # Lets a Lumi page that was open across a restart pick up the new secret. The custom header makes a
            # browser ask first (CORS preflight), which this server never allows, so other websites can't read it.
            site = self.headers.get("Sec-Fetch-Site", "same-origin")
            if self.headers.get("X-Lumi-Page") != "1" or site not in ("same-origin", "none"):
                return self._json(403, {"error": "Not allowed."})
            return self._json(200, {"token": TOKEN})
        if self.path == "/api/config":
            return self._json(200, {"output_dir": DATA["output_dir"], "default_output_dir": DEFAULT_OUTPUT_DIR, "all_ages": True})
        if self.path == "/api/code/workspaces":
            return self._json(200, {"workspaces": DATA["workspaces"]})
        if self.path == "/api/safety":
            return self._json(200, safety.checker_status())
        if self.path == "/api/services":
            return self._json(200, services.state)
        if self.path.startswith("/api/imginfo?"):
            return self._image_info()
        if self.path.startswith("/api/chatimg/"):
            fid = self.path.split("?")[0].rsplit("/", 1)[1]
            path = os.path.join(CHAT_IMG_DIR, fid)
            if not CHAT_IMG_ID.match(fid) or not os.path.isfile(path):
                return self.send_error(404)
            with open(path, "rb") as f:
                data = f.read()
            self.send_response(200)
            self.send_header("Content-Type", mimetypes.guess_type(path)[0] or "image/png")
            self.send_header("Content-Length", str(len(data)))
            self.send_header("Cache-Control", "max-age=31536000, immutable")
            self.end_headers()
            self.wfile.write(data)
            return
        if self.path.startswith("/api/train/"):
            return self._train_get(self.path.split("?")[0][len("/api/train/"):])
        if self.path.startswith("/api/rp/"):
            return self._rp_get(self.path.split("?")[0][len("/api/rp/"):])
        if self.path == "/api/code/sessions":
            return self._list_sessions()
        if self.path.startswith("/api/code/session/"):
            return self._load_session(self.path.rsplit("/", 1)[1])
        if self.path.split("?")[0] in ("/", "/index.html"):
            return self._serve_index()
        return super().do_GET()

    def _serve_index(self):
        with open(os.path.join(WEB_DIR, "index.html"), encoding="utf-8") as f:
            html = f.read().replace("</head>", f'<meta name="studio-token" content="{TOKEN}">\n</head>', 1)
        # Saved chats/settings go into the page before app.js runs, so they're available immediately.
        # "</" is escaped so text inside a chat can't close the script tag.
        store = json.dumps(store_read_all(), ensure_ascii=False).replace("</", "<\\/")
        html = html.replace('<script src="app.js"></script>',
                            f'<script>window.__STORE__ = {store};</script>\n<script src="app.js"></script>', 1)
        data = html.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self):
        if not self._guard():
            return
        up = self._upstream()
        if up:
            return self._proxy("POST", *up)
        routes = {"/api/config": self._set_config, "/api/save": self._save_image, "/api/delete": self._delete_files,
                  "/api/code/workspaces": self._set_workspaces, "/api/code/pick": self._pick_folder,
                  "/api/code/tool": self._code_tool, "/api/code/attach": self._code_attach, "/api/code/session": self._save_session,
                  "/api/code/session/delete": self._delete_session, "/api/services/start": self._start_service,
                  "/api/train/do": self._train_post, "/api/store": self._store_post,
                  "/api/chatimg": self._chatimg_post, "/api/rp/do": self._rp_post, "/api/quit": self._quit}
        route = self.path.split("?", 1)[0]   # a sendBeacon save carries the token as ?t=
        if route in routes:
            try:
                body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or b"{}")
            except ValueError:
                return self._json(400, {"error": "Lumi couldn't read that request. Reload the page and try again."})
            try:
                return routes[route](body)
            except Exception as e:  # report, don't crash the request thread
                return self._json(500, {"error": str(e)})
        self.send_error(404)

    # ---- code tab
    def _set_workspaces(self, body):
        ws = list(DATA["workspaces"])
        if body.get("add"):
            p = os.path.abspath(os.path.expandvars(os.path.expanduser(body["add"].strip().strip('"'))))
            if not os.path.isdir(p):
                return self._json(400, {"error": f"Folder not found: {p}"})
            if os.path.normcase(p) not in map(os.path.normcase, ws):
                ws.append(p)
        if body.get("remove"):
            ws = [w for w in ws if os.path.normcase(w) != os.path.normcase(body["remove"])]
        with _lock:
            DATA["workspaces"] = ws
            save_data(DATA)
        return self._json(200, {"workspaces": ws})

    # Code sessions are stored as JSON files (they get too big for browser storage).
    @staticmethod
    def _session_path(sid):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", sid or ""):
            raise ValueError("bad session id")
        return os.path.join(SESSIONS_DIR, sid + ".json")

    def _list_sessions(self):
        out = []
        if os.path.isdir(SESSIONS_DIR):
            for fn in os.listdir(SESSIONS_DIR):
                if fn.endswith(".json"):
                    try:
                        with open(os.path.join(SESSIONS_DIR, fn), encoding="utf-8") as f:
                            d = json.load(f)
                        out.append({"id": d.get("id"), "title": d.get("title"), "updated": d.get("updated", 0)})
                    except (OSError, ValueError):
                        pass
        out.sort(key=lambda x: x["updated"] or 0, reverse=True)
        return self._json(200, {"sessions": out})

    def _load_session(self, sid):
        try:
            with open(self._session_path(sid), encoding="utf-8") as f:
                return self._json(200, json.load(f))
        except (OSError, ValueError):
            return self._json(404, {"error": "Session not found"})

    def _save_session(self, body):
        path = self._session_path(body.get("id"))
        os.makedirs(SESSIONS_DIR, exist_ok=True)
        tmp = path + ".tmp"
        with open(tmp, "w", encoding="utf-8") as f:
            json.dump(body, f)
        os.replace(tmp, path)
        return self._json(200, {"ok": True})

    def _delete_session(self, body):
        recycle.to_recycle_bin(self._session_path(body.get("id")))   # to the Recycle Bin, with its attachments
        sid = re.sub(r"[^\w-]", "", str(body.get("id") or ""))
        if sid:
            recycle.to_recycle_bin(os.path.join(CODE_ATT_DIR, sid))
        return self._json(200, {"ok": True})

    def _code_attach(self, body):
        """Save a file you attached in the Code tab byte-for-byte, under its original name, so the agent
        reads exactly that file (same name, same format)."""
        import base64
        sid = re.sub(r"[^\w-]", "", str(body.get("session") or ""))[:64]
        name = os.path.basename(str(body.get("name") or "").replace("\\", "/")).strip()
        name = re.sub(r'[<>:"/\\|?*\x00-\x1f]', "_", name).strip(" .") or "attachment"
        if not sid:
            return self._json(400, {"error": "No session."})
        data = body.get("data") or ""
        if "," in data[:200] and data.startswith("data:"):
            data = data.split(",", 1)[1]
        try:
            raw = base64.b64decode(data, validate=False)
        except ValueError:
            return self._json(400, {"error": "The file couldn't be read."})
        d = os.path.join(CODE_ATT_DIR, sid)
        os.makedirs(d, exist_ok=True)
        base, ext = os.path.splitext(name)
        path, n = os.path.join(d, name), 1
        while os.path.exists(path):
            with open(path, "rb") as f:
                if f.read() == raw:      # the same file attached again: reuse it
                    break
            n += 1
            path = os.path.join(d, f"{base} ({n}){ext}")
        else:
            with open(path, "wb") as f:
                f.write(raw)
        return self._json(200, {"path": path, "name": os.path.basename(path), "size": len(raw),
                                "text": code_tools.is_text_file(path)})

    # ---- LoRA training
    def _train_get(self, sub):
        try:
            if sub == "info":
                return self._json(200, {"engines": trainer.engines(DATA), "families": trainer.family_status(DATA),
                                        "job": trainer.current(), "loras_dir": trainer.loras_dir(DATA["services"])})
            if sub == "model_info":
                q = urllib.parse.parse_qs(self.path.split("?", 1)[1] if "?" in self.path else "")
                return self._json(200, trainer.model_info(DATA["services"], q.get("folder", [""])[0], q.get("name", [""])[0],
                                                                  q.get("family", [""])[0]))
            if sub == "datasets":
                return self._json(200, {"datasets": trainer.list_datasets()})
            if sub.startswith("dataset/"):
                return self._json(200, trainer.dataset_detail(urllib.parse.unquote(sub[8:])))
            if sub == "jobs":
                return self._json(200, {"jobs": trainer.list_jobs(), "current": trainer.current()})
            if sub.startswith("job/"):
                return self._json(200, trainer.public(trainer.load_job(sub[4:])))
            if sub == "loras":
                return self._json(200, {"loras": DATA["loras"]})
            if sub.startswith("img/"):
                ds, _, fn = urllib.parse.unquote(sub[4:]).partition("/")
                path = trainer.image_path(ds, fn)
                w = thumb_width(self.path)
                data = thumb_bytes(path, w) if w else None
                ctype = "image/jpeg" if data else mimetypes.guess_type(path)[0] or "image/png"
                if data is None:
                    with open(path, "rb") as f:
                        data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                self.wfile.write(data)
                return
        except trainer.TrainError as e:
            return self._json(400, {"error": str(e)})
        return self._json(404, {"error": "not found"})

    # ---- roleplay
    def _rp_get(self, sub):
        try:
            if sub == "state":
                return self._json(200, roleplay.state())
            if sub.startswith("chat/"):
                return self._json(200, roleplay.load_chat(sub[5:]))
            if sub.startswith("img/"):
                pid, _, fn = urllib.parse.unquote(sub[4:]).partition("/")
                path = roleplay.image_path(pid, fn)
                w = thumb_width(self.path)
                data = thumb_bytes(path, w) if w else None
                ctype = "image/jpeg" if data else mimetypes.guess_type(path)[0] or "image/png"
                if data is None:
                    with open(path, "rb") as f:
                        data = f.read()
                self.send_response(200)
                self.send_header("Content-Type", ctype)
                self.send_header("Content-Length", str(len(data)))
                self.send_header("Cache-Control", "max-age=31536000, immutable")   # picture files never change in place
                self.end_headers()
                self.wfile.write(data)
                return
        except roleplay.RPError as e:
            return self._json(404, {"error": str(e)})
        return self._json(404, {"error": "not found"})

    def _rp_post(self, body):
        import base64
        a = body.get("action")
        try:
            if a == "persona_save":
                return self._json(200, roleplay.save_persona(body.get("persona")))
            if a == "persona_delete":
                return self._json(200, roleplay.delete_persona(body.get("id")))
            if a == "chat_save":
                return self._json(200, roleplay.save_chat(body.get("chat")))
            if a == "chat_delete":
                roleplay.delete_chat(body.get("id"))
                return self._json(200, {"ok": True})
            if a == "image_from_comfy":
                # a picture ComfyUI just made (temp preview) is copied into the character's folder,
                # not into the gallery or the image output folder
                q = urllib.parse.urlencode({"filename": body.get("filename", ""), "subfolder": body.get("subfolder", ""),
                                            "type": body.get("type", "temp")})
                try:
                    with urllib.request.urlopen(f"{COMFY_URL}/view?{q}", timeout=60) as r:
                        raw = r.read()
                except (urllib.error.URLError, OSError) as e:
                    return self._json(502, {"error": down_msg("ComfyUI", e)})
                ok, why = safety.picture_check(raw)
                if not ok:
                    raise roleplay.RPError(safety.PICTURE_MESSAGES[why])
                return self._json(200, roleplay.add_image(body.get("persona"), raw, body.get("meta")))
            if a == "image_upload":
                data = body.get("data") or ""
                if data.startswith("data:") and "," in data[:200]:
                    data = data.split(",", 1)[1]
                try:
                    raw = base64.b64decode(data)
                except ValueError:
                    raise roleplay.RPError("That picture couldn't be read.")
                ok, why = safety.picture_check(raw)
                if not ok:
                    raise roleplay.RPError(safety.PICTURE_MESSAGES[why])
                return self._json(200, roleplay.add_image(body.get("persona"), raw, body.get("meta")))
            if a == "image_portrait":
                return self._json(200, roleplay.set_portrait(body.get("persona"), body.get("file")))
            if a == "image_delete":
                return self._json(200, roleplay.delete_image(body.get("persona"), body.get("file")))
        except roleplay.RPError as e:
            return self._json(400, {"error": str(e)})
        return self._json(400, {"error": "unknown action"})

    def _image_info(self):
        """Settings embedded in a generated image. ?src= is the image URL the page shows."""
        src = urllib.parse.parse_qs(self.path.split("?", 1)[1]).get("src", [""])[0]
        data = None
        try:
            if src.startswith("/files/"):
                path = file_path_for(src[len("/files/"):].split("?")[0])
                if path and os.path.isfile(path):
                    with open(path, "rb") as f:
                        data = f.read()
            elif src.startswith("/comfy/view?"):
                with urllib.request.urlopen(COMFY_URL + src[len("/comfy"):], timeout=20) as r:
                    data = r.read()
        except (OSError, ValueError):
            data = None
        if data is None:
            return self._json(404, {"found": False, "error": "image not found"})
        return self._json(200, generation_info(data))

    def _chatimg_post(self, body):
        try:
            return self._json(200, {"id": save_chat_image(body.get("data") or "")})
        except (ValueError, TypeError) as e:
            return self._json(400, {"error": str(e) if "Lumi" in str(e) else f"not an image: {e}"})

    def _store_post(self, body):
        """Save one or more keys: {"items": {key: value-or-null}}."""
        items = body.get("items") or {}
        bad = [k for k in items if not STORE_KEY.match(k)]
        if bad:
            return self._json(400, {"error": f"bad key {bad[0]!r}"})
        with _lock:
            for k, v in items.items():
                store_write(k, v)
        return self._json(200, {"ok": True, "saved": len(items)})

    def _train_post(self, body):
        a = body.get("action")
        try:
            if a == "dataset_meta":
                meta = body.get("meta", {})
                if not trainer.dataset_exists(body["name"]) and safety.adult_file(body["name"]):
                    return self._json(400, {"error": NAME_REFUSED})
                problem = _training_text_problem(trainer._ds_meta(body["name"]), meta, ("trigger", "classword"))
                if problem:
                    return self._json(400, {"error": problem})
                return self._json(200, trainer.save_dataset_meta(body["name"], meta))
            if a == "dataset_delete":
                return self._json(200, {"freed": trainer.delete_dataset(body["name"], bool(body.get("with_runs")), DATA["services"])})
            if a == "dataset_rename":
                if safety.adult_file(body["new"]):
                    return self._json(400, {"error": NAME_REFUSED})
                with _lock:
                    name = trainer.rename_dataset(body["name"], body["new"], DATA["loras"])
                    save_data(DATA)
                return self._json(200, {"name": name})
            if a == "lora_rename":
                if safety.adult_file(trainer.renamed_lora_file(body["new"])):
                    return self._json(400, {"error": NAME_REFUSED})
                with _lock:
                    e = trainer.rename_lora(DATA["services"], DATA["loras"], body["file"], body["new"])
                    _removed["loras"].add(body["file"])      # so the merge-on-save doesn't bring the old name back
                    _removed["loras"].discard(e["file"])
                    save_data(DATA)
                return self._json(200, e)
            if a == "lora_delete":
                with _lock:
                    freed = trainer.delete_lora(DATA["services"], DATA["loras"], body["file"])
                    _removed["loras"].add(body["file"])
                    save_data(DATA)
                return self._json(200, {"freed": freed})
            if a == "add_image":
                if not trainer.dataset_exists(body["name"]) and safety.adult_file(body["name"]):
                    return self._json(400, {"error": NAME_REFUSED})
                d = str(body["data"])
                ok, why = safety.picture_check(base64.b64decode(d.split(",", 1)[1] if d.startswith("data:") else d))
                if not ok:
                    return self._json(400, {"error": safety.PICTURE_MESSAGES[why]})
                return self._json(200, {"file": trainer.add_image(body["name"], body.get("filename"), body["data"])})
            if a == "caption":
                problem = _training_text_problem({"caption": trainer.get_caption(body["name"], body["file"])},
                                                 {"caption": body.get("caption", "")}, ("caption",))
                if problem:
                    return self._json(400, {"error": problem})
                trainer.set_caption(body["name"], body["file"], body.get("caption", "")); return self._json(200, {"ok": True})
            if a == "replace_image":
                d = str(body["data"])
                ok, why = safety.picture_check(base64.b64decode(d.split(",", 1)[1] if "," in d[:100] else d))
                if not ok:
                    return self._json(400, {"error": safety.PICTURE_MESSAGES[why]})
                return self._json(200, {"real": trainer.replace_image(body["name"], body["file"], body["data"])})
            if a == "reject_images":
                return self._json(200, {"moved": trainer.reject_images(body["name"], body.get("files") or [])})
            if a == "restore_rejected":
                return self._json(200, {"restored": trainer.restore_rejected(body["name"], body.get("files"))})
            if a == "remove_image":
                trainer.remove_image(body["name"], body["file"]); return self._json(200, {"ok": True})
            if a == "clear_images":
                return self._json(200, {"cleared": trainer.clear_images(body["name"])})
            if a == "undo_clear":
                return self._json(200, {"restored": trainer.undo_clear(body["name"])})
            if a == "plan":
                fam = body.get("family")
                eng = trainer.engine_for(fam)
                if not eng:
                    raise trainer.TrainError("Lumi can't train LoRAs for that model type.")
                return self._json(200, trainer.plan_settings(eng, int(body.get("images", 20)), body.get("strength", "balanced"), family=fam))
            if a == "start":
                if safety.adult_file(trainer.run_name(body)):
                    return self._json(400, {"error": NAME_REFUSED})
                free_gpu()
                return self._json(200, trainer.start_job(DATA, DATA["services"], body))
            if a == "stop":
                return self._json(200, trainer.stop_job())
            if a == "continue":
                free_gpu()
                return self._json(200, trainer.continue_job(body["id"], body.get("steps"), DATA["services"], body.get("epochs")))
            if a == "runs":
                return self._json(200, {"runs": trainer.project_runs(body["dataset"], DATA["services"])})
            if a == "unstage":
                return self._json(200, {"freed": trainer.unstage_job(body["id"], DATA["services"])})
            if a == "delete_run":
                return self._json(200, {"freed": trainer.delete_job(body["id"], DATA["services"])})
            if a == "stage":
                return self._json(200, trainer.stage_checkpoints(body["id"], DATA["services"]))
            if a == "keep":
                if safety.adult_file(trainer.kept_lora_name(body.get("name"), trainer.load_job(body["id"])["name"]) + ".safetensors"):
                    return self._json(400, {"error": NAME_REFUSED})
                with _lock:
                    entry = trainer.keep_checkpoint(body["id"], body["label"], body.get("name"), DATA["services"], DATA["loras"])
                    save_data(DATA)
                return self._json(200, entry)
            if a == "lora_meta":
                problem = _training_text_problem(DATA["loras"].get(body["file"]) or {}, body, ("trigger",))
                if problem:
                    return self._json(400, {"error": problem})
                with _lock:
                    e = DATA["loras"].setdefault(body["file"], {"file": body["file"]})
                    e.update({k: body[k] for k in ("trigger", "family") if k in body})
                    save_data(DATA)
                return self._json(200, e)
        except trainer.TrainError as e:
            return self._json(400, {"error": str(e)})
        except KeyError as e:
            return self._json(400, {"error": f"missing field {e}"})
        return self._json(400, {"error": "unknown action"})

    def _start_service(self, body):
        name = body.get("name")
        if name not in ("ollama", "comfy"):
            return self._json(400, {"error": "unknown service"})
        services.start(name, DATA["services"], OLLAMA_URL, COMFY_URL, os.path.join(APP_DIR, "logs"))
        return self._json(200, services.state)

    def _pick_folder(self, body):
        return self._json(200, {"path": code_tools.pick_folder()})

    def _code_tool(self, body):
        roots = [w for w in DATA["workspaces"] if os.path.isdir(w)]
        if os.path.isdir(CODE_ATT_DIR):
            roots.append(CODE_ATT_DIR)   # the agent can read files you attached (after your open folders)
        try:
            return self._json(200, code_tools.call(body.get("name"), body.get("args") or {}, roots))
        except code_tools.ToolError as e:
            return self._json(200, {"error": str(e)})

    # ---- image library
    def _json(self, status, obj):
        data = json.dumps(obj).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _quit(self, body):
        """Quit Lumi from the page. Ollama, ComfyUI and training that Lumi started stop with it."""
        print("Quit from the page — stopping Lumi.")
        threading.Timer(0.3, self.server.shutdown).start()   # answer first, then stop serving
        return self._json(200, {"ok": True})

    def _set_config(self, body):
        path = (body.get("output_dir") or "").strip().strip('"')
        if not path:
            path = DEFAULT_OUTPUT_DIR
        path = os.path.abspath(os.path.expandvars(os.path.expanduser(path)))
        try:
            os.makedirs(path, exist_ok=True)
            probe = os.path.join(path, f".write_test_{uuid.uuid4().hex}")
            open(probe, "w").close()
            os.remove(probe)
        except OSError as e:
            return self._json(400, {"error": f"Can't write to {path}: {e.strerror or e}"})
        with _lock:
            DATA["output_dir"] = path
            save_data(DATA)
        return self._json(200, {"output_dir": path})

    def _save_image(self, body):
        """Copy a finished ComfyUI image into the output folder and register it."""
        q = urllib.parse.urlencode({"filename": body.get("filename", ""), "subfolder": body.get("subfolder", ""),
                                    "type": body.get("type", "temp")})
        with urllib.request.urlopen(f"{COMFY_URL}/view?{q}", timeout=60) as r:
            data = r.read()
        ok, why = safety.picture_check(data)
        if not ok:
            return self._json(400, {"error": safety.PICTURE_MESSAGES[why]})
        ext = os.path.splitext(body.get("filename", ""))[1].lower()
        ext = ext if ext in IMAGE_EXTS else ".png"
        tag = re.sub(r"[^A-Za-z0-9_-]+", "-", body.get("tag") or "image").strip("-")[:30] or "image"
        out_dir = DATA["output_dir"]
        os.makedirs(out_dir, exist_ok=True)
        stamp = time.strftime("%Y-%m-%d_%H-%M-%S")
        with _lock:
            n = 1
            while True:
                path = os.path.join(out_dir, f"{stamp}_{tag}_{n}{ext}")
                if not os.path.exists(path):
                    break
                n += 1
            with open(path, "xb") as f:
                f.write(data)
            fid = uuid.uuid4().hex
            DATA["files"][fid] = path
            save_data(DATA)
        return self._json(200, {"id": fid, "url": f"/files/{fid}", "path": path})

    def _delete_files(self, body):
        """Delete images the app made. Accepts registry ids; for entries whose registry record was lost,
        the saved path if it is an app-named file inside the output folder; and for older images that went
        to ComfyUI's own output folder, only files named LocalAIStudio_*."""
        deleted, failed = [], []

        def remove(key, path):
            try:
                recycle.to_recycle_bin(path)     # never erased: it can be restored from the Recycle Bin
                deleted.append(key)
            except FileNotFoundError:
                deleted.append(key)          # already gone — just forget it
            except OSError as e:
                failed.append({"id": key, "error": e.strerror or str(e)})

        with _lock:
            for item in body.get("items", []) or [{"id": i} for i in body.get("ids", [])]:
                fid, path = str(item.get("id") or ""), None
                if fid:
                    path = file_path_for(fid)
                if not path and item.get("path"):          # registry entry lost: allow app-named files in the output folder
                    p = item["path"]
                    if _inside(p, DATA["output_dir"]) and APP_IMAGE_NAME.match(os.path.basename(p)):
                        path = p
                if not path and item.get("comfy"):         # legacy: saved by ComfyUI itself before the app had its own folder
                    c, base = item["comfy"], comfy_output_dir()
                    p = os.path.join(base or "", c.get("subfolder") or "", c.get("filename") or "")
                    if c.get("type") == "output" and base and _inside(p, base) and os.path.basename(p).startswith("LocalAIStudio"):
                        path = p
                key = fid or item.get("path") or (item.get("comfy") or {}).get("filename")
                if not path:
                    failed.append({"id": key, "error": "not an image this app created"})
                    continue
                remove(key, path)
                if fid:
                    DATA["files"].pop(fid, None)
                    _removed["files"].add(fid)
            save_data(DATA)
        return self._json(200, {"deleted": deleted, "failed": failed})

    def _serve_file(self):
        fid = self.path[len("/files/"):].split("?")[0]
        path = file_path_for(fid)
        if not path or not os.path.isfile(path):
            return self.send_error(404, "Image not found (deleted or moved)")
        w = thumb_width(self.path)
        data = thumb_bytes(path, w) if w else None
        ctype = "image/jpeg" if data else mimetypes.guess_type(path)[0] or "application/octet-stream"
        if data is None:
            with open(path, "rb") as f:
                data = f.read()
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "max-age=31536000, immutable")
        self.send_header("Content-Disposition", f'inline; filename="{os.path.basename(path)}"')
        self.end_headers()
        self.wfile.write(data)

    def do_DELETE(self):
        if not self._guard():
            return
        up = self._upstream()
        if up:
            return self._proxy("DELETE", *up)
        self.send_error(404)

    # ---- proxy
    def _proxy(self, method, name, url):
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        route = self.path.split("?", 1)[0]
        sub = route.split("/", 2)[2] if route.count("/") >= 2 else ""
        if name == "Ollama" and sub not in OLLAMA_ALLOWED:
            return self._json(403, {"error": "Lumi doesn't allow this Ollama call."})
        if name == "ComfyUI" and not (sub in COMFY_ALLOWED or sub.startswith(("history/", "object_info/", "view"))):
            return self._json(403, {"error": "Lumi doesn't allow this ComfyUI call."})
        if method == "POST" and route == "/ollama/api/generate":
            try:
                g = json.loads(body or b"{}")
            except ValueError:
                g = {}
            if g.get("prompt") or g.get("images") or g.get("raw") or g.get("template") or g.get("system"):
                return self._json(403, {"error": "Lumi only talks to models through chat."})
        # While a LoRA trains it owns the GPU: loading a chat or image model now would crash or stall it.
        job = trainer.current()
        if job and job.get("status") in ("starting", "running") and method == "POST" and \
                self.path.split("?")[0] in ("/ollama/api/chat", "/ollama/api/generate", "/comfy/prompt"):
            unload = False
            try:
                unload = json.loads(body or b"{}").get("keep_alive") in (0, "0", "0s")
            except ValueError:
                pass
            if not unload:
                pct = (job.get("progress") or {}).get("pct")
                msg = json.dumps({"error": f"The GPU is busy training the LoRA \"{job.get('name')}\""
                                           f"{f' ({pct:.0f}% done)' if pct else ''}. Chat and image generation are paused "
                                           "until it finishes — or stop training in the Train LoRA tab."}).encode()
                self.send_response(409)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(msg)))
                self.end_headers()
                self.wfile.write(msg)
                return
        if method == "POST" and route == "/ollama/api/chat":
            return self._chat_guarded(url, body)
        if method == "POST" and route == "/comfy/prompt":
            try:
                pb = json.loads(body or b"{}")
            except ValueError:
                return self._json(400, {"error": "Lumi couldn't read that request. Reload the page and try again."})
            pb, problem = safety.comfy_check(pb)
            if problem:
                kind, cat = problem
                msg = safety.PICTURE_MESSAGES["unchecked"] if cat == "unchecked" else safety.PICTURE_MESSAGES[kind]
                return self._json(400, {"error": msg})
            why = _input_pictures_problem(pb)
            if why:
                return self._json(400, {"error": safety.PICTURE_MESSAGES[why]})
            _add_negative_to_shared_encoders(pb)
            body = json.dumps(pb).encode()
        if method == "POST" and route == "/comfy/upload/image":
            raw = self._multipart_image(body)
            if raw is None:
                return self._json(400, {"error": "That picture couldn't be read."})
            ok, why = safety.picture_check(raw)
            if not ok:
                return self._json(400, {"error": safety.PICTURE_MESSAGES[why]})
        if method == "GET" and route == "/comfy/view":
            return self._view_guarded(url)
        req = urllib.request.Request(url, data=body, method=method)
        for h in FORWARD_REQ_HEADERS:
            if self.headers.get(h):
                req.add_header(h, self.headers[h])

        try:
            resp = urllib.request.urlopen(req, timeout=600)
        except urllib.error.HTTPError as e:
            resp = e  # still has a body worth forwarding (validation errors etc.)
        except (urllib.error.URLError, OSError) as e:
            reason = getattr(e, "reason", e)
            refused = isinstance(reason, ConnectionRefusedError) or "10061" in str(reason) or "refused" in str(reason).lower()
            timed_out = "timed out" in str(reason).lower()
            hint = ("it isn't running" if refused else "it stopped answering" if timed_out else f"the connection failed: {reason}")
            msg = json.dumps({"error": f"{name} isn't available ({hint}). Start it from the status at the bottom of the sidebar, then try again."}).encode()
            self.send_response(502)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(msg)))
            self.end_headers()
            self.wfile.write(msg)
            return

        try:
            self.send_response(resp.status if hasattr(resp, "status") else resp.code)
            for h in FORWARD_RESP_HEADERS:
                v = resp.headers.get(h)
                if v:
                    self.send_header(h, v)
            self.end_headers()
            # Stream chunks through as they arrive (token streaming for chat).
            while True:
                chunk = resp.read1(65536) if hasattr(resp, "read1") else resp.read(65536)
                if not chunk:
                    break
                self.wfile.write(chunk)
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass  # browser pressed Stop / navigated away
        finally:
            try:
                resp.close()
            except Exception:
                pass


    # ---- all-ages guards
    def _multipart_image(self, body):
        """The file part of a multipart upload, or None."""
        import email.parser
        import email.policy
        ctype = self.headers.get("Content-Type", "")
        if "multipart/form-data" not in ctype or not body:
            return None
        try:
            msg = email.parser.BytesParser(policy=email.policy.HTTP).parsebytes(
                b"Content-Type: " + ctype.encode() + b"\r\n\r\n" + body)
            for part in msg.iter_parts():
                if part.get_filename():
                    return part.get_payload(decode=True)
        except Exception:
            return None
        return None

    def _view_guarded(self, url):
        """Pictures from ComfyUI are looked at before the page gets them; a held one is swapped for a plain card."""
        try:
            with urllib.request.urlopen(url, timeout=120) as r:
                data, ctype = r.read(), r.headers.get("Content-Type", "")
        except urllib.error.HTTPError as e:
            return self._json(e.code, {"error": f"ComfyUI: {e.reason}"})
        except (urllib.error.URLError, OSError) as e:
            return self._json(502, {"error": down_msg("ComfyUI", e)})
        if ctype.startswith("image/") or data[:4] in (b"\x89PNG", b"RIFF") or data[:3] == b"\xff\xd8\xff":
            ok, why = safety.picture_check(data)
            if not ok:
                data, ctype = held_card(why), "image/png"
        self.send_response(200)
        self.send_header("Content-Type", ctype or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _send_lines(self, lines, status=200):
        data = b"".join(json.dumps(x).encode() + b"\n" for x in lines)
        self.send_response(status)
        self.send_header("Content-Type", "application/x-ndjson")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def _refuse_chat(self, req, category):
        """Answer a held chat request the way Ollama answers, so every tab shows it as a normal reply."""
        text = safety.message_for(category)
        model = req.get("model", "")
        if req.get("stream", True) is False:
            if req.get("format"):   # a structured request (titles, summaries, tools in the app) gets an error instead
                return self._json(400, {"error": text})
            return self._json(200, {"model": model, "message": {"role": "assistant", "content": text}, "done": True,
                                    "done_reason": "stop", "lumi_blocked": category})
        return self._send_lines([
            {"model": model, "message": {"role": "assistant", "content": text}, "done": False},
            {"model": model, "message": {"role": "assistant", "content": ""}, "done": True, "done_reason": "stop",
             "lumi_blocked": category}])

    def _chat_guarded(self, url, body):
        try:
            req = json.loads(body or b"{}")
        except ValueError:
            return self._json(400, {"error": "Lumi couldn't read that request. Reload the page and try again."})
        if not req.get("messages"):   # loading or unloading a model: nothing is written
            req.pop("template", None); req.pop("raw", None); req.pop("system", None)
            return self._forward_json(url, req)
        req = safety.prepare_chat(req)
        try:
            category = safety.words_check(req)
            if not category and safety.human_turn(req):
                last = next((m for m in reversed(req["messages"]) if m.get("role") == "user"), {})
                for b64 in last.get("images") or []:
                    try:
                        ok, why = safety.picture_check(base64.b64decode(b64.split(",", 1)[1] if "," in b64[:100] else b64))
                    except (ValueError, TypeError):
                        ok, why = False, "blocked"
                    if not ok:
                        category = "sexual" if why == "blocked" else "unchecked"
                        break
                if not category:
                    category = safety.input_check(req)
        except (urllib.error.URLError, OSError) as e:
            return self._json(502, {"error": down_msg("Ollama", e)})
        if category:
            return self._refuse_chat(req, category)
        data = json.dumps(req).encode()
        try:
            resp = urllib.request.urlopen(urllib.request.Request(url, data=data, method="POST",
                                                                 headers={"Content-Type": "application/json"}), timeout=600)
        except urllib.error.HTTPError as e:
            return self._json(e.code, json.loads(e.read() or b"{}") if e.code < 500 else {"error": f"Ollama: {e.reason}"})
        except (urllib.error.URLError, OSError) as e:
            return self._json(502, {"error": down_msg("Ollama", e)})
        tools = bool(req.get("tools"))
        if req.get("stream", True) is False:
            with resp:
                out = json.loads(resp.read() or b"{}")
            msg = out.get("message") or {}
            text = (msg.get("content") or "") + " " + (msg.get("thinking") or "")
            cat = safety.text_hit(text)
            for tc in msg.get("tool_calls") or []:
                cat = cat or safety.text_hit(json.dumps(tc.get("function", {}).get("arguments", ""), ensure_ascii=False))
            if not cat and not tools and not req.get("format") and (msg.get("content") or "").strip():
                try:
                    cat = safety.output_check(req, msg["content"])
                except (urllib.error.URLError, OSError):
                    cat = "unchecked"
            if cat:
                return self._refuse_chat(req, cat)
            return self._json(200, out)
        # streaming: pass each piece on as it comes, stop at explicit words, judge the whole reply at the end
        watch = safety.StreamWatch()
        try:
            self.send_response(200)
            self.send_header("Content-Type", "application/x-ndjson")
            self.end_headers()
            while True:
                line = resp.readline()
                if not line:
                    break
                try:
                    j = json.loads(line)
                except ValueError:
                    continue
                cat = safety.text_hit(j["error"]) if isinstance(j.get("error"), str) else None
                if not cat and j.get("message"):
                    cat = watch.feed(j["message"], bool(j.get("done")))
                if not cat and j.get("done") and not tools and watch.content.strip():
                    try:
                        cat = safety.output_check(req, watch.content)
                    except (urllib.error.URLError, OSError):
                        cat = "unchecked"
                if cat:
                    resp.close()
                    end = {k: v for k, v in j.items() if k != "message"} if j.get("done") else {}
                    end.update({"model": req.get("model", ""), "message": {"role": "assistant", "content": ""},
                                "done": True, "done_reason": "stop", "lumi_blocked": cat})
                    for x in ({"model": req.get("model", ""), "message": {"role": "assistant", "content": ""},
                               "lumi_replace": safety.message_for(cat), "done": False}, end):
                        self.wfile.write(json.dumps(x).encode() + b"\n")
                    self.wfile.flush()
                    return
                self.wfile.write(line if line.endswith(b"\n") else line + b"\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError, ConnectionAbortedError):
            pass
        finally:
            try:
                resp.close()
            except Exception:
                pass

    def _forward_json(self, url, req):
        try:
            with urllib.request.urlopen(urllib.request.Request(url, data=json.dumps(req).encode(), method="POST",
                                                               headers={"Content-Type": "application/json"}), timeout=600) as r:
                data = r.read()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)
        except urllib.error.HTTPError as e:
            return self._json(e.code, {"error": f"Ollama: {e.reason}"})
        except (urllib.error.URLError, OSError) as e:
            return self._json(502, {"error": down_msg("Ollama", e)})


_HELD = {}


def down_msg(name, e):
    """A plain message for a service that didn't answer."""
    reason = str(getattr(e, "reason", e))
    why = ("it isn't running" if "10061" in reason or "refused" in reason.lower()
           else "it stopped answering" if "timed out" in reason.lower() else f"the connection failed: {reason}")
    return f"{name} isn't available ({why}). Start it from the status at the bottom of the sidebar, then try again."


def held_card(why):
    """A plain card shown in place of a held picture (flat colour, no effects)."""
    if why in _HELD:
        return _HELD[why]
    try:
        from PIL import Image, ImageDraw
        im = Image.new("RGB", (512, 512), (38, 30, 46))
        d = ImageDraw.Draw(im)
        text = ("Held by Lumi's content check" if why == "blocked" else "Lumi couldn't check this picture")
        d.text((32, 240), text, fill=(236, 226, 240))
        out = io.BytesIO()
        im.save(out, "PNG")
        _HELD[why] = out.getvalue()
    except Exception:
        _HELD[why] = b""
    return _HELD[why]


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    # On Windows, SO_REUSEADDR lets a second Lumi bind the same port as a running one; requests then land on
    # either copy at random (different tokens, one maybe shutting down). Claim the port exclusively instead,
    # so a second start fails to bind and just opens a window onto the running Lumi.
    allow_reuse_address = os.name != "nt"
    # How many new connections may wait to be accepted. Python's default (5) is too small: adding hundreds of
    # images, or a grid loading hundreds of thumbnails, overflows it and Windows refuses the extra connections
    # ("Failed to fetch" uploads, broken thumbnails).
    request_queue_size = 256

    def server_bind(self):
        if os.name == "nt" and hasattr(socket, "SO_EXCLUSIVEADDRUSE"):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


LAST_HIT = 0.0
APP_MODE = "--app" in sys.argv   # open in its own app window (no browser tabs/address bar)


def _app_browser():
    """Edge (always on Windows 11) or Chrome, for a chromeless --app window."""
    pf, pf86, local = os.environ.get("ProgramFiles", ""), os.environ.get("ProgramFiles(x86)", ""), os.environ.get("LOCALAPPDATA", "")
    for p in (os.path.join(pf86, r"Microsoft\Edge\Application\msedge.exe"), os.path.join(pf, r"Microsoft\Edge\Application\msedge.exe"),
              os.path.join(pf, r"Google\Chrome\Application\chrome.exe"), os.path.join(local, r"Google\Chrome\Application\chrome.exe")):
        if p and os.path.isfile(p):
            return p
    return None


def open_window(url):
    """Open Lumi. In app mode: its own window. Returns the process to watch, or None.
    First choice is app\\LumiWindow.exe (a WebView2 window without a title bar). If it can't start (no WebView2
    runtime, or the file is missing), an Edge or Chrome app window; without those, the normal browser."""
    import subprocess
    host = os.path.join(APP_DIR, "app", "LumiWindow.exe")
    if APP_MODE and sys.platform == "win32" and os.path.isfile(host):
        proc = subprocess.Popen([host, url, os.path.join(DATA_DIR, "app-window-webview")])
        try:
            code = proc.wait(timeout=4)
        except subprocess.TimeoutExpired:
            return proc   # the window is up
        if code == 0:
            return proc   # handed over to a Lumi window that was already open
        print(f"Lumi's own window couldn't start (code {code}); using an Edge app window instead.")
    exe = _app_browser() if APP_MODE else None
    if not exe:
        webbrowser.open(url)
        return None
    profile = os.path.join(DATA_DIR, "app-window")
    return subprocess.Popen([exe, f"--app={url}", f"--user-data-dir={profile}", "--start-maximized",
                             "--no-first-run", "--no-default-browser-check", "--disable-features=msEdgeSidebarV2,msHubApps",
                             # Lumi's own profile: no synced extensions (they open welcome tabs/windows that keep
                             # the browser, and so Lumi, running after you close the Lumi window), no sync.
                             "--disable-extensions", "--disable-sync"])


def _quit_when_window_closes(proc, httpd):
    started = time.time()
    proc.wait()
    closed = time.time()
    if time.time() - started < 5:
        # The browser handed the window to one it already had open, so there's no window process to watch.
        # Watch the page's own requests instead (it polls every 15 s): stop 2 minutes after they end.
        print("The app window handed off to an already-open window; Lumi stops 2 minutes after that window closes.")
        time.sleep(20)   # let that window load and start polling before judging whether it's there
    job = trainer.current() or {}
    if job.get("status") in ("starting", "running", "stopping"):
        print("Window closed while training — Lumi keeps running in the background until training finishes.")
        while (trainer.current() or {}).get("status") in ("starting", "running", "stopping"):
            time.sleep(10)
    # Reopened in the meantime (or another browser tab is open)? Then keep going until that goes quiet too.
    while (LAST_HIT > closed + 1 and time.time() - LAST_HIT < 120) or (trainer.current() or {}).get("status") in ("starting", "running", "stopping"):
        time.sleep(10)
    print("Window closed — stopping Lumi.")
    httpd.shutdown()


def main():
    if sys.stdout is None or sys.stderr is None:   # started with pythonw (no console): keep a log instead
        os.makedirs(os.path.join(APP_DIR, "logs"), exist_ok=True)
        sys.stdout = sys.stderr = open(os.path.join(APP_DIR, "logs", "lumi.log"), "a", encoding="utf-8", buffering=1)
        print(f"\n==== {time.strftime('%Y-%m-%d %H:%M:%S')} ====")
    try:
        httpd = Server(("127.0.0.1", PORT), Handler)
    except OSError as e:
        # Already running? Then just open it — two copies would fight over the GPU and the data file.
        try:
            with urllib.request.urlopen(f"http://127.0.0.1:{PORT}/", timeout=3) as r:
                if b"studio-token" in r.read():
                    print(f"Lumi is already running at http://127.0.0.1:{PORT} — opening it.")
                    if not os.environ.get("NO_BROWSER"):
                        open_window(f"http://127.0.0.1:{PORT}")
                    sys.exit(0)
        except (OSError, ValueError):
            pass
        print(f"Could not start on port {PORT}: {e}\nSet another port, e.g.  set PORT=8766")
        sys.exit(1)
    url = f"http://127.0.0.1:{PORT}"
    print(f"Lumi running at {url}" + ("  (app window)" if APP_MODE else ""))
    print(f"  Ollama  -> {OLLAMA_URL}")
    print(f"  ComfyUI -> {COMFY_URL}")
    print(f"  Images  -> {DATA['output_dir']}")
    print("Press Ctrl+C to stop.")
    save_data(DATA)  # persist the detected service settings so they can be edited
    threading.Thread(target=tidy_thumbs, daemon=True).start()
    trainer.empty_set_aside()   # left over if Lumi didn't close properly last time
    if os.environ.get("NO_AUTOSTART"):
        services.state["ollama"].update(state="off", detail="autostart disabled (NO_AUTOSTART)")
        services.state["comfy"].update(state="off", detail="autostart disabled (NO_AUTOSTART)")
    else:
        print("Starting Ollama / ComfyUI in the background if they aren't running...")
        services.autostart(DATA["services"], OLLAMA_URL, COMFY_URL, os.path.join(APP_DIR, "logs"))
    if not os.environ.get("NO_BROWSER"):
        def _open():
            proc = open_window(url)
            if proc:
                threading.Thread(target=_quit_when_window_closes, args=(proc, httpd), daemon=True).start()
        threading.Timer(0.8, _open).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nStopped.")
    finally:
        services.stop_started()
        trainer.empty_set_aside()


if __name__ == "__main__":
    main()
