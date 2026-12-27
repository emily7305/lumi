"""
Start Ollama and ComfyUI in the background when Lumi starts (if they aren't running yet).

- Ollama: runs "ollama.exe serve" hidden (no window, no tray icon). Like ComfyUI, an Ollama that Lumi
  started stops when Lumi closes; one you started yourself is never touched.
- ComfyUI: runs ComfyUI Desktop's own Python + main.py hidden, with the same model/input/output
  folders the desktop app uses. It is tied to Lumi's process (Windows job object), so closing
  Lumi's window also stops that ComfyUI and frees its graphics memory. A ComfyUI you started yourself is
  never touched.

Paths are auto-detected on first run and stored in studio_data.json under "services" — edit them
there if your install lives somewhere else.
"""

import glob
import os
import shutil
import subprocess
import sys
import threading
import time
import urllib.request

LOCAL = os.environ.get("LOCALAPPDATA", "")
ROAMING = os.environ.get("APPDATA", "")

state = {
    "ollama": {"state": "unknown", "detail": ""},
    "comfy": {"state": "unknown", "detail": ""},
}
_procs = {}
_job = None


def _up(url, timeout=2):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as r:
            return r.status == 200
    except Exception:
        return False


# ---- detection
def detect():
    """Best-guess launch settings for this PC."""
    ollama_cli = os.path.join(LOCAL, "Programs", "Ollama", "ollama.exe")
    if not os.path.isfile(ollama_cli):   # a system-wide install, or one on PATH
        for cand in (os.path.join(os.environ.get("ProgramFiles", ""), "Ollama", "ollama.exe"), shutil.which("ollama") or ""):
            if cand and os.path.isfile(cand):
                ollama_cli = cand
                break
    base = os.path.join(LOCAL, "Comfy-Desktop", "ComfyUI-Installs", "ComfyUI")
    if not os.path.isfile(os.path.join(base, "ComfyUI", "main.py")):   # an install with another name: the newest one
        mains = glob.glob(os.path.join(LOCAL, "Comfy-Desktop", "ComfyUI-Installs", "*", "ComfyUI", "main.py"))
        if mains:
            base = os.path.dirname(os.path.dirname(max(mains, key=os.path.getmtime)))
    py = os.path.join(base, "ComfyUI", ".venv", "Scripts", "python.exe")
    if not os.path.isfile(py):
        py = os.path.join(base, "standalone-env", "python.exe")
    yamls = sorted(glob.glob(os.path.join(ROAMING, "Comfy Desktop", "instance-model-paths", "*.yaml")),
                   key=os.path.getmtime, reverse=True)
    shared = os.path.join(LOCAL, "Comfy-Desktop", "ComfyUI-Shared")
    return {
        "autostart_ollama": True,
        "autostart_comfy": True,
        "ollama_exe": ollama_cli,          # the bare server; the app would open a window
        "comfy_python": py,
        "comfy_main": os.path.join(base, "ComfyUI", "main.py"),
        "comfy_args": [
            *(["--extra-model-paths-config", yamls[0]] if yamls else []),
            "--input-directory", os.path.join(shared, "input"),
            "--output-directory", os.path.join(shared, "output"),
            "--listen", "127.0.0.1", "--port", "8188",
        ],
    }


# ---- job object (Windows)
def _make_job():
    """A job object with KILL_ON_JOB_CLOSE: children assigned to it die with this process."""
    if sys.platform != "win32":
        return None
    import ctypes
    from ctypes import wintypes
    k32 = ctypes.WinDLL("kernel32", use_last_error=True)
    job = k32.CreateJobObjectW(None, None)

    class IO_COUNTERS(ctypes.Structure):
        _fields_ = [(n, ctypes.c_ulonglong) for n in ("r", "w", "o", "rb", "wb", "ob")]

    class BASIC(ctypes.Structure):
        _fields_ = [("PerProcessUserTimeLimit", ctypes.c_longlong), ("PerJobUserTimeLimit", ctypes.c_longlong),
                    ("LimitFlags", wintypes.DWORD), ("MinimumWorkingSetSize", ctypes.c_size_t),
                    ("MaximumWorkingSetSize", ctypes.c_size_t), ("ActiveProcessLimit", wintypes.DWORD),
                    ("Affinity", ctypes.c_size_t), ("PriorityClass", wintypes.DWORD), ("SchedulingClass", wintypes.DWORD)]

    class EXT(ctypes.Structure):
        _fields_ = [("BasicLimitInformation", BASIC), ("IoInfo", IO_COUNTERS), ("ProcessMemoryLimit", ctypes.c_size_t),
                    ("JobMemoryLimit", ctypes.c_size_t), ("PeakProcessMemoryUsed", ctypes.c_size_t),
                    ("PeakJobMemoryUsed", ctypes.c_size_t)]

    info = EXT()
    info.BasicLimitInformation.LimitFlags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
    k32.SetInformationJobObject(job, 9, ctypes.byref(info), ctypes.sizeof(info))  # 9 = ExtendedLimitInformation
    return (k32, job)


def _attach(proc):
    global _job
    if sys.platform != "win32":
        return
    if _job is None:
        _job = _make_job()
    k32, job = _job
    import ctypes
    h = k32.OpenProcess(0x1F0FFF, False, proc.pid)
    if h:
        k32.AssignProcessToJobObject(job, h)
        k32.CloseHandle(h)


# ---- starting
def _hidden():
    if sys.platform == "win32":
        si = subprocess.STARTUPINFO()
        si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        si.wShowWindow = 0
        return {"startupinfo": si, "creationflags": subprocess.CREATE_NO_WINDOW | subprocess.CREATE_NEW_PROCESS_GROUP}
    return {}


def found(which):
    """An app that was missing has been installed since."""
    if state[which]["state"] == "missing":
        state[which].update(state="off", detail="installed, not started yet")


def start_ollama(cfg, ollama_url):
    s = state["ollama"]
    if _up(ollama_url + "/api/version"):
        s.update(state="running", detail="already running")
        return
    exe = cfg.get("ollama_exe", "")
    # Never launch "ollama app.exe": newer versions open a chat window. Run the bare server instead —
    # no window, no tray icon — using ollama.exe from the same folder.
    if os.path.basename(exe).lower() == "ollama app.exe":
        exe = os.path.join(os.path.dirname(exe), "ollama.exe")
    if not os.path.isfile(exe):
        s.update(state="missing", detail="Ollama isn't installed (or isn't where Lumi looks). Settings, Models, can install it.")
        return
    s.update(state="starting", detail="launching Ollama in the background…")
    env = dict(os.environ)
    host = ollama_url.split("://", 1)[-1].rstrip("/")
    env.setdefault("OLLAMA_HOST", host)
    try:
        p = subprocess.Popen([exe, "serve"], cwd=os.path.dirname(exe), env=env, stdin=subprocess.DEVNULL,
                             stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **_hidden())
        _procs["ollama"] = p
        _attach(p)          # an Ollama that Lumi started stops when Lumi closes, like ComfyUI
    except OSError as e:
        s.update(state="error", detail=str(e))
        return
    for _ in range(60):
        if p.poll() is not None:
            s.update(state="error", detail=f"Ollama exited (code {p.returncode})")
            return
        if _up(ollama_url + "/api/version"):
            s.update(state="running", detail="started in the background by Lumi (stops when Lumi closes)")
            return
        time.sleep(1)
    s.update(state="error", detail="Ollama did not respond within 60 s")


def start_comfy(cfg, comfy_url, log_dir):
    s = state["comfy"]
    if _up(comfy_url + "/system_stats"):
        s.update(state="running", detail="already running")
        return
    py, main = cfg.get("comfy_python", ""), cfg.get("comfy_main", "")
    if not (os.path.isfile(py) and os.path.isfile(main)):
        s.update(state="missing", detail="ComfyUI isn't installed (or isn't where Lumi looks). Settings, Models, can install it.")
        return
    os.makedirs(log_dir, exist_ok=True)
    log_path = os.path.join(log_dir, "comfyui.log")
    s.update(state="starting", detail="loading ComfyUI (can take ~30-60 s)…", log=log_path)
    try:
        log = open(log_path, "w", encoding="utf-8", errors="replace")
        p = subprocess.Popen([py, "-s", main, *cfg.get("comfy_args", [])], cwd=os.path.dirname(os.path.dirname(main)),
                             stdin=subprocess.DEVNULL, stdout=log, stderr=subprocess.STDOUT, **_hidden())
        _procs["comfy"] = p
        _attach(p)
    except OSError as e:
        s.update(state="error", detail=str(e))
        return
    for _ in range(240):
        if p.poll() is not None:
            s.update(state="error", detail=f"ComfyUI exited (code {p.returncode}) — see {log_path}")
            return
        if _up(comfy_url + "/system_stats"):
            s.update(state="running", detail="started by Lumi (stops when Lumi closes)")
            return
        time.sleep(1)
    s.update(state="error", detail=f"ComfyUI did not respond within 4 min — see {log_path}")


def start(which, cfg, ollama_url, comfy_url, log_dir):
    """Start one service in a background thread (no-op if it's already starting)."""
    if state[which]["state"] == "starting":
        return
    target = (lambda: start_ollama(cfg, ollama_url)) if which == "ollama" else (lambda: start_comfy(cfg, comfy_url, log_dir))
    threading.Thread(target=target, daemon=True).start()


def autostart(cfg, ollama_url, comfy_url, log_dir):
    if cfg.get("autostart_ollama", True):
        start("ollama", cfg, ollama_url, comfy_url, log_dir)
    else:
        state["ollama"].update(state="off", detail="autostart disabled")
    if cfg.get("autostart_comfy", True):
        start("comfy", cfg, ollama_url, comfy_url, log_dir)
    else:
        state["comfy"].update(state="off", detail="autostart disabled")


def stop_started():
    """Stop the ComfyUI/Ollama we launched (the job object also does this if we're killed)."""
    for key in ("comfy", "ollama"):
        p = _procs.get(key)
        if p and p.poll() is None:
            if sys.platform == "win32":
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
            else:
                p.terminate()
