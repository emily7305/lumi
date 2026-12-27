"""Getting Lumi ready: install Ollama and ComfyUI, find and download models, and open the folders models go in.

- Installing uses winget, Windows' own installer. It only runs after a button press in the setup or the model guide.
- Chat models are downloaded by Ollama, from its own library or from Hugging Face ("hf.co/maker/model:Q4_K_M").
- Chat model files (.gguf) dropped in Lumi's folder are handed to Ollama, which keeps its own copy.
- Image models go in ComfyUI's models folder. Two starter models can be downloaded here.

Only the PC can use this: the routes aren't on the list of what a paired phone may call."""

import ctypes
import hashlib
import http.client
import json
import os
import re
import shutil
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request

import services
import trainer

HF = "https://huggingface.co"
AGENT = {"User-Agent": "Lumi"}
CHAT_DIR = ""            # set by init(): where people drop .gguf files
OLLAMA_URL = ""
refused = None           # set by the server: refused(name) is true for a model Lumi doesn't offer
HIDE_TAGS = set()        # Hugging Face tags that keep a model out of the search results

jobs, _lock = {}, threading.Lock()
_stop = {}               # job id -> threading.Event


class GuideError(Exception):
    pass


def init(data_dir, ollama_url):
    global CHAT_DIR, OLLAMA_URL
    CHAT_DIR, OLLAMA_URL = os.path.join(data_dir, "chat_models"), ollama_url


# ---- this PC
def _graphics():
    """The graphics card with the most memory: (name, bytes). Read from the driver's own registry entry."""
    best = ("", 0)
    if sys.platform != "win32":
        return best
    import winreg
    root = r"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}"
    try:
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE, root) as r:
            for i in range(64):
                try:
                    with winreg.OpenKey(r, winreg.EnumKey(r, i)) as c:
                        size = winreg.QueryValueEx(c, "HardwareInformation.qwMemorySize")[0]
                        if isinstance(size, bytes):
                            size = int.from_bytes(size, "little")
                        if size > best[1]:
                            best = (str(winreg.QueryValueEx(c, "DriverDesc")[0]), size)
                except OSError:
                    continue   # no such number, or a part Windows keeps closed
    except OSError:
        pass
    return best


def _memory():
    if sys.platform != "win32":
        return 0

    class Status(ctypes.Structure):
        _fields_ = [("length", ctypes.c_ulong), ("load", ctypes.c_ulong)] + [(n, ctypes.c_ulonglong) for n in "abcdefg"]
    s = Status()
    s.length = ctypes.sizeof(s)
    return s.a if ctypes.windll.kernel32.GlobalMemoryStatusEx(ctypes.byref(s)) else 0


def _free(path):
    """Free bytes on the drive a folder is (or will be) on."""
    while path and not os.path.isdir(path) and os.path.dirname(path) != path:
        path = os.path.dirname(path)
    try:
        return shutil.disk_usage(path).free
    except OSError:
        return 0


def ollama_models_dir():
    return os.environ.get("OLLAMA_MODELS") or os.path.join(os.path.expanduser("~"), ".ollama", "models")


_pc = None


def pc():
    global _pc
    if _pc is None:
        name, size = _graphics()
        _pc = {"gpu": name, "vram": size, "ram": _memory()}
    return {**_pc, "free": _free(ollama_models_dir())}


# ---- jobs: installs, downloads and files being added
def _set(jid, **k):
    with _lock:
        jobs[jid].update(k)


def _run(jid, label, work, kind, name=""):
    """Start `work(jid, stop)` in the background, once. Its result is told by jobs[jid]."""
    with _lock:
        if jobs.get(jid, {}).get("state") == "running":
            return
        jobs.pop(jid, None)   # so a retry shows last
        jobs[jid] = {"id": jid, "kind": kind, "name": name, "label": label, "state": "running", "note": "Starting…",
                     "done": 0, "total": 0, "error": ""}
        stop = _stop[jid] = threading.Event()

    def go():
        try:
            work(jid, stop)
            _set(jid, state="stopped" if stop.is_set() else "done", note="")
        except GuideError as e:
            _set(jid, state="stopped" if stop.is_set() else "error", error=str(e))
        except Exception as e:   # shown on the page, never lost in a thread
            _set(jid, state="stopped" if stop.is_set() else "error", error=_plain(e))
    threading.Thread(target=go, daemon=True).start()


def _plain(e):
    if isinstance(e, urllib.error.HTTPError):
        return f"The website answered with error {e.code}. Try again in a few minutes."
    if isinstance(e, OSError) and getattr(e, "errno", None) == 28:
        return "The drive is full. Free some space, then try again."
    if isinstance(e, (urllib.error.URLError, http.client.HTTPException, TimeoutError, ConnectionError)):
        return "The connection was lost. Check the internet, then try again: it goes on from where it stopped."
    return str(e) or type(e).__name__


def stop(jid):
    if jid in _stop and jobs.get(jid, {}).get("kind") != "install":   # half an install is worse than a whole one
        _stop[jid].set()


def clear(jid):
    with _lock:
        if jobs.get(jid, {}).get("state") != "running":
            jobs.pop(jid, None)


# ---- installing
APPS = {"ollama": ("Ollama", "Ollama.Ollama"), "comfy": ("ComfyUI", "Comfy.ComfyUI-Desktop")}
ALREADY = {0x8A15002B, 0x8A150061}   # winget: no newer version, already installed


def _winget():
    return shutil.which("winget") or ""


def install(name, installed=None):
    """Install Ollama or Comfy Desktop with winget. `installed()` runs afterwards, to look for it and start it."""
    if name not in APPS:
        raise GuideError("Lumi can't install that.")
    exe, (label, package) = _winget(), APPS[name]
    if not exe:
        raise GuideError("Windows' installer (winget) isn't on this PC. Use the download page instead.")

    def work(jid, stop):
        _set(jid, note=f"Downloading and installing {label}. This can take several minutes.")
        p = subprocess.run([exe, "install", "--id", package, "-e", "--source", "winget", "--silent",
                            "--accept-source-agreements", "--accept-package-agreements", "--disable-interactivity"],
                           capture_output=True, stdin=subprocess.DEVNULL, **services._hidden())
        code = p.returncode & 0xFFFFFFFF
        if code and code not in ALREADY:
            raise GuideError(f"{label} wasn't installed (winget code {code:X}). Try again, or use the download page.")
        if installed:
            installed()
    _run("install-" + name, label, work, "install", name)


def comfy_desktop():
    """Comfy Desktop's Start menu shortcut or program, or ''."""
    for base in (os.environ.get("APPDATA", ""), os.environ.get("ProgramData", "")):
        for folder, _, files in os.walk(os.path.join(base, "Microsoft", "Windows", "Start Menu", "Programs")):
            for f in files:
                if re.fullmatch(r"comfy(?:ui)?(?: ?desktop)?\.lnk", f, re.I):
                    return os.path.join(folder, f)
    return ""


# ---- downloading chat models with Ollama
MODEL = re.compile(r"(?:(?:hf\.co|huggingface\.co)/)?[A-Za-z0-9][\w.-]*(?:/[A-Za-z0-9][\w.-]*)?(?::[A-Za-z0-9][\w.-]*)?")


def check_name(name):
    name = str(name or "").strip()
    name = re.sub(r"^(?:https?://)?(?:www\.)?(?:huggingface\.co|hf\.co)/", "hf.co/", name)
    if len(name) > 200 or ".." in name or not MODEL.fullmatch(name):
        raise GuideError("That isn't a model name Lumi can use. It looks like gemma3:4b, or hf.co/maker/model.")
    if refused and refused(name):
        raise GuideError("Lumi can't use that model. Choose another one.")
    return name


def _post_lines(path, body, stop):
    """POST to Ollama and give each line of its answer."""
    req = urllib.request.Request(OLLAMA_URL + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=300) as r:
            for line in r:
                if stop.is_set():
                    return
                if line.strip():
                    j = json.loads(line)
                    if j.get("error"):
                        raise GuideError(_ollama_error(j["error"]))
                    yield j
    except urllib.error.HTTPError as e:
        try:
            text = json.loads(e.read()).get("error") or ""
        except ValueError:
            text = ""
        raise GuideError(_ollama_error(text or f"error {e.code}"))
    except urllib.error.URLError as e:
        if isinstance(e.reason, ConnectionRefusedError):
            raise GuideError("Ollama isn't running. Start it, then try again.")
        raise


def _ollama_error(text):
    low = text.lower()
    if "newer version" in low or "requires a new" in low:
        return "This model needs a newer Ollama. Update Ollama, then try again."
    if "no space" in low or "not enough space" in low:
        return "The drive is full. Free some space, then try again."
    if "file does not exist" in low or "not found" in low:
        return "Ollama can't find that model. Check its name."
    if "401" in low or "unauthorized" in low or "403" in low:
        return "This model needs an account on its website. Choose another one."
    return "Ollama couldn't do it: " + text[:300]


def pull(name, size=0):
    name = check_name(name)
    if size and size + 2e9 > _free(ollama_models_dir()):
        raise GuideError(f"There isn't enough free space: this model needs {size / 1e9:.1f} GB. Free some space, then try again.")

    def work(jid, stop):
        parts = {}
        for j in _post_lines("/api/pull", {"model": name}, stop):
            if j.get("digest") and j.get("total"):
                parts[j["digest"]] = (j.get("completed") or 0, j["total"])
                _set(jid, done=sum(a for a, _ in parts.values()), total=max(size, sum(b for _, b in parts.values())), note="Downloading")
            elif "verifying" in str(j.get("status")):
                _set(jid, note="Checking the download")
            elif j.get("status") == "success":
                return
        if not stop.is_set():
            raise GuideError("Ollama stopped before the download was finished. Try again: it goes on from where it stopped.")
    _run("pull-" + name, short_name(name), work, "chat", name)


def short_name(name):
    return re.sub(r"^hf\.co/[^/]+/", "", name)


# ---- searching Hugging Face
def _hf(path):
    try:
        with urllib.request.urlopen(urllib.request.Request(HF + path, headers=AGENT), timeout=20) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        raise GuideError("Hugging Face is busy. Wait a few minutes, then search again." if e.code == 429
                         else "Hugging Face doesn't have that model any more." if e.code in (401, 403, 404)
                         else f"Hugging Face answered with error {e.code}. Try again in a few minutes.")
    except (urllib.error.URLError, OSError, ValueError):
        raise GuideError("Lumi couldn't reach Hugging Face. Check the internet, then try again.")


def _allowed(m):
    return not (HIDE_TAGS & set(m.get("tags") or [])) and not (refused and refused(m["id"]))


def search(words, kind=""):
    """Chat models on Hugging Face that Ollama can download, most downloaded first."""
    words = " ".join(str(words or "").split())[:80]
    if refused and words and refused(words):
        return []
    q = [("filter", "gguf"), ("sort", "downloads"), ("direction", "-1"), ("limit", "60")]
    q += [("expand[]", x) for x in ("downloads", "likes", "gated", "tags", "pipeline_tag")]
    if kind == "code":
        words = words if re.search(r"cod(?:e|er|ing)", words, re.I) else (words + " coder").strip()
    q.append(("pipeline_tag", "image-text-to-text") if kind == "vision" else ("filter", "conversational"))
    if words:
        q.append(("search", words))
    out = []
    for m in _hf("/api/models?" + urllib.parse.urlencode(q)):
        if m.get("gated") or not re.fullmatch(r"[\w.-]+/[\w.-]+", m.get("id") or "") or not _allowed(m):
            continue
        maker, name = m["id"].split("/", 1)
        licence = next((t[8:] for t in m.get("tags") or [] if t.startswith("license:")), "")
        out.append({"id": m["id"], "name": re.sub(r"[-_.]?gguf$", "", name, flags=re.I), "maker": maker, "downloads": m.get("downloads") or 0,
                    "sees": m.get("pipeline_tag") == "image-text-to-text", "licence": licence})
        if len(out) == 12:
            break
    return out


SIZE = re.compile(r"(?:^|[-_.])((?:UD-)?I?Q\d[A-Z0-9_]*|BF16|F16)\.gguf$", re.I)


def sizes(repo):
    """The versions of one model that Ollama can download, smallest first, with how well each suits this PC."""
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", str(repo or "")) or ".." in repo:
        raise GuideError("That isn't a model on Hugging Face.")
    check_name("hf.co/" + repo)
    files = [f for f in _hf(f"/api/models/{repo}/tree/main") if str(f.get("path", "")).lower().endswith(".gguf")]
    eye = [f["size"] for f in files if "mmproj" in f["path"].lower()]
    out = {}
    for f in files:
        m = SIZE.search(f["path"])
        if not m or re.search(r"mmproj|imatrix|^mtp|-of-\d", f["path"], re.I):
            continue   # the part that reads pictures comes with it; files in several pieces don't download this way
        size = f["size"] + (min(eye) if eye else 0)
        out.setdefault(m[1].upper(), {"tag": m[1].upper(), "size": size, "fit": fit(size)})
    found = sorted(out.values(), key=lambda x: x["size"])
    if not found:
        raise GuideError("This one has no version Ollama can download. Choose another result.")
    # Q4_K_M is the usual balance. When it doesn't fit the card, the biggest version that does.
    usual = [x for x in found if x["tag"] == "Q4_K_M" and x["fit"] == "good"] or [x for x in found if x["fit"] == "good"][-1:] \
        or [x for x in found if x["tag"] == "Q4_K_M" and x["fit"] == "slow"] or [x for x in found if x["fit"] == "slow"][:1]
    if usual:
        usual[0]["best"] = True
    return found


def fit(size):
    """good: runs from the graphics card's memory. slow: needs the PC's own memory too. no: too big for this PC."""
    p = pc()
    need = size * 1.15 + 1e9   # the model, plus room for the chat itself
    return "good" if need <= p["vram"] else "slow" if need <= p["vram"] + p["ram"] * .6 else "no"


# ---- image models
# One-file models under open licences that ComfyUI and Lumi can use as they are.
PICTURES = {
    "sd15": {"name": "Stable Diffusion 1.5", "repo": "Comfy-Org/stable-diffusion-1.5", "file": "v1-5-pruned-emaonly-fp16.safetensors",
             "size": 2_132_696_762, "vram": 4, "note": "Small and fast. Draws at 512 pixels."},
    "sdxl": {"name": "SDXL Base", "repo": "stabilityai/stable-diffusion-xl-base-1.0", "file": "sd_xl_base_1.0.safetensors",
             "size": 6_938_078_334, "vram": 8, "note": "Higher quality. Draws at 1024 pixels and works with most LoRAs."},
}
FOLDERS = {"checkpoints": "checkpoints", "loras": "loras", "diffusion": "diffusion_models", "text": "text_encoders", "vae": "vae"}


def comfy_here(cfg):
    return os.path.isfile(cfg.get("comfy_main") or "")


def picture_folder(cfg, kind):
    if not comfy_here(cfg):
        raise GuideError("ComfyUI isn't installed yet, so it has no folder for image models. Install it first.")
    return os.path.join(trainer.model_base_paths(cfg)[0], FOLDERS[kind])


def get_picture_model(cfg, key):
    m = PICTURES.get(key)
    if not m:
        raise GuideError("Lumi doesn't have that model in its list.")
    folder = picture_folder(cfg, "checkpoints")
    path, part = os.path.join(folder, m["file"]), os.path.join(folder, m["file"] + ".part")
    if trainer.find_model(cfg, "checkpoints", m["file"]):
        raise GuideError(f"{m['name']} is already installed.")
    have = os.path.getsize(part) if os.path.isfile(part) else 0
    if m["size"] - have + 1e9 > _free(folder):
        raise GuideError(f"There isn't enough free space: this model needs {m['size'] / 1e9:.1f} GB. Free some space, then try again.")

    def work(jid, stop):
        os.makedirs(folder, exist_ok=True)
        done = os.path.getsize(part) if os.path.isfile(part) else 0
        if done > m["size"]:
            done = 0
        if done < m["size"]:
            req = urllib.request.Request(f"{HF}/{m['repo']}/resolve/main/{m['file']}", headers={**AGENT, "Range": f"bytes={done}-"})
            with urllib.request.urlopen(req, timeout=60) as r:
                if r.status != 206:
                    done = 0   # it sends the whole file
                with open(part, "ab" if done else "wb") as f:
                    while not stop.is_set():
                        chunk = r.read(1 << 20)
                        if not chunk:
                            break
                        f.write(chunk)
                        done += len(chunk)
                        _set(jid, done=done, total=m["size"], note="Downloading")
        if stop.is_set():
            return
        if done != m["size"]:
            if done > m["size"]:
                os.remove(part)
            raise GuideError("The download ended early. Try again: it goes on from where it stopped.")
        os.replace(part, path)
    _run("picture-" + key, m["name"], work, "picture", key)


# ---- folders and people's own files
def show_folder(path):
    os.makedirs(path, exist_ok=True)
    os.startfile(path)


def open_folder(cfg, kind):
    if kind != "chat" and kind not in FOLDERS:
        raise GuideError("Lumi doesn't know that folder.")
    path = CHAT_DIR if kind == "chat" else picture_folder(cfg, kind)
    show_folder(path)
    return path


def _model_name(text):
    """A file's name as Ollama likes model names."""
    return re.sub(r"[^a-z0-9._-]+", "-", re.sub(r"\.gguf$", "", text, flags=re.I).lower()).strip("-._")[:80] or "my-model"


def own_files():
    """What is in the chat models folder: single .gguf files, and folders holding the parts of one model."""
    out = []
    try:
        entries = sorted(os.scandir(CHAT_DIR), key=lambda e: e.name.lower())
    except OSError:
        return out
    for e in entries:
        if e.is_file() and e.name.lower().endswith(".gguf"):
            files = [e.path]
        elif e.is_dir():
            files = sorted(f.path for f in os.scandir(e.path) if f.is_file() and f.name.lower().endswith(".gguf"))
        else:
            continue
        if files:
            out.append({"file": e.name, "name": _model_name(e.name), "size": sum(os.path.getsize(f) for f in files), "files": files})
    return out


def add_file(file):
    """Give Ollama a .gguf from the folder. Ollama makes its own copy."""
    item = next((x for x in own_files() if x["file"] == file), None)
    if not item:
        raise GuideError("That file isn't in the folder any more. Press Check again.")
    name = check_name(item["name"])
    for p in item["files"]:
        with open(p, "rb") as f:
            if f.read(4) != b"GGUF":
                raise GuideError(f"{os.path.basename(p)} isn't a complete GGUF file. If it is still being copied, wait and try again.")
    try:
        with urllib.request.urlopen(OLLAMA_URL + "/api/tags", timeout=10) as r:
            taken = {m.get("name") for m in json.load(r).get("models") or []}
    except (urllib.error.URLError, OSError):
        raise GuideError("Ollama isn't running. Start it, then try again.")
    if taken & {name, name + ":latest"}:
        raise GuideError(f"You already have a model called {name}. Rename the file, then press Check again.")
    if item["size"] + 2e9 > _free(ollama_models_dir()):
        raise GuideError(f"There isn't enough free space: Ollama makes its own copy of {item['size'] / 1e9:.1f} GB. Free some space, then try again.")

    def work(jid, stop):
        total, done, digests = item["size"] * 2, 0, {}
        for p in item["files"]:
            h = hashlib.sha256()
            with open(p, "rb") as f:
                while chunk := f.read(1 << 22):
                    if stop.is_set():
                        return
                    h.update(chunk)
                    done += len(chunk)
                    _set(jid, done=done, total=total, note="Reading the file")
            digests[p] = "sha256:" + h.hexdigest()
        host = urllib.parse.urlsplit(OLLAMA_URL)
        for p, digest in digests.items():
            size, before = os.path.getsize(p), done
            c = http.client.HTTPConnection(host.hostname, host.port or 80, timeout=600)
            try:
                c.request("HEAD", "/api/blobs/" + digest)
                r = c.getresponse()
                r.read()
                if r.status != 200:   # Ollama doesn't have it yet
                    c.putrequest("POST", "/api/blobs/" + digest)
                    c.putheader("Content-Length", str(size))
                    c.endheaders()
                    with open(p, "rb") as f:
                        while chunk := f.read(1 << 20):
                            if stop.is_set():
                                return
                            c.send(chunk)
                            done += len(chunk)
                            _set(jid, done=done, total=total, note="Copying it to Ollama")
                    r = c.getresponse()
                    text = r.read()
                    if r.status not in (200, 201):
                        raise GuideError(_ollama_error(text.decode("utf-8", "replace") or f"error {r.status}"))
            except ConnectionRefusedError:
                raise GuideError("Ollama isn't running. Start it, then try again.")
            finally:
                c.close()
            done = before + size
        _set(jid, done=total, total=total, note="Finishing")
        for _ in _post_lines("/api/create", {"model": name, "files": {os.path.basename(p): d for p, d in digests.items()}}, stop):
            pass
    _run("add-" + item["file"], item["name"], work, "add", name)


# ---- what the page shows
def state(cfg):
    here = comfy_here(cfg)
    with _lock:
        now = [dict(j) for j in jobs.values()]
    return {"pc": pc(), "jobs": now, "winget": bool(_winget()), "comfy": here, "comfy_app": bool(comfy_desktop()),
            "ollama": os.path.isfile(cfg.get("ollama_exe") or ""), "chat_dir": CHAT_DIR,
            "files": [{k: v for k, v in x.items() if k != "files"} for x in own_files()],
            "pictures": [{"key": k, "name": m["name"], "size": m["size"], "note": m["note"], "page": f"{HF}/{m['repo']}",
                          "suits": pc()["vram"] >= m["vram"] * .95e9, "have": here and bool(trainer.find_model(cfg, "checkpoints", m["file"]))}
                         for k, m in PICTURES.items()]}


def do(body, cfg, installed=None):
    """One button press. Returns what to add to the state."""
    a = body.get("action")
    if a == "install":
        install(body.get("name"), (lambda: installed(body.get("name"))) if installed else None)
    elif a == "open_comfy":
        app = comfy_desktop()
        if not app:
            raise GuideError("Lumi can't find Comfy Desktop. Open it from the Start menu.")
        os.startfile(app)
    elif a == "pull":
        pull(body.get("name"), int(body.get("size") or 0))
    elif a == "picture":
        get_picture_model(cfg, body.get("name"))
    elif a == "add":
        add_file(body.get("name"))
    elif a == "stop":
        stop(str(body.get("id")))
        time.sleep(.2)
    elif a == "clear":
        clear(str(body.get("id")))
    elif a == "folder":
        return {"opened": open_folder(cfg, body.get("name"))}
    elif a == "search":
        return {"results": search(body.get("words"), body.get("kind"))}
    elif a == "sizes":
        return {"sizes": sizes(body.get("name"))}
    else:
        raise GuideError("unknown action")
    return {}
