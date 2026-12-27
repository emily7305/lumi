"""Lumi on your phone: pairing, the two extra addresses phones use, and Tailscale.

The PC window keeps using 127.0.0.1 and is trusted as before. Phones never reach that address. While phone access is
on, Lumi opens up to two more listeners, and everything that arrives there is treated as a phone:

  * home:  this PC's own address on the home network (http)
  * away:  127.0.0.1 on another port, which only Tailscale passes requests to (https)

Which rules apply depends on the listener, never on anything the request says about itself."""

import hashlib
import hmac
import ipaddress
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time

CODE_SECONDS = 300
CODE_TRIES = 5
MAX_PHONES = 12
ONLINE_SECONDS = 20
COOKIE = "lumi_phone"

_lock = threading.RLock()
_ts_lock = threading.Lock()   # its commands can take a while: requests from phones must not wait for them
_cfg = None              # the "phone" part of studio_data.json
_save = lambda: None
_make = None             # make(ip, port, kind) -> a running server for phones
_port = 0
_home = _away = None     # (ip, port, server)
_code = {"code": "", "until": 0.0, "tries": 0}
_seen_saved = {}
_ts = {"at": 0.0, "installed": False, "signed_in": False, "https": False, "address": "", "help": "", "name": ""}
_awake_stop = None
problem = ""             # why the home address couldn't open, in words for the card


def init(cfg, save, make, port):
    """cfg is a dict kept in studio_data.json; save() writes that file."""
    global _cfg, _save, _make, _port
    _cfg, _save, _make, _port = cfg, save, make, port
    cfg.setdefault("on", False)
    cfg.setdefault("phones", [])
    cfg.setdefault("opts", {"code": False, "awake": False})
    threading.Thread(target=_watch, daemon=True).start()
    if cfg["on"]:
        threading.Thread(target=_open, daemon=True).start()


def pc_name():
    return socket.gethostname() or "Your PC"


# ---- addresses
def _usable(ip):
    try:
        a = ipaddress.ip_address(ip)
    except ValueError:
        return False
    # only home-network addresses: never one the internet can reach, and not Tailscale's own (it has its own way in)
    return a.version == 4 and any(a in ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def home_ip():
    forced = os.environ.get("LUMI_PHONE_IP")   # for tests
    if forced:
        return forced
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.0.2.1", 9))   # sends nothing: only asks Windows which address it would use
        ip = s.getsockname()[0]
        if _usable(ip):
            return ip
    except OSError:
        pass
    finally:
        s.close()
    try:
        return next((ip for ip in socket.gethostbyname_ex(socket.gethostname())[2] if _usable(ip)), "")
    except OSError:
        return ""


def _close(which):
    if which:
        which[2].shutdown()
        which[2].server_close()


def _open_home():
    global _home, problem
    ip = home_ip()
    if _home and _home[0] == ip:
        return
    old, _home = _home, None
    _close(old)
    if not ip:
        problem = "This PC isn't on a home network right now."
        return
    try:
        _home = (ip, _port, _make(ip, _port, "home"))
        problem = ""
    except OSError as e:
        problem = f"Lumi couldn't open its address on the home network ({e.strerror or e})."


def _open_away():
    global _away
    if _away:
        return _away[1]
    want = int(_cfg.get("away_port") or 0)
    for port in ([want] if want else []) + [_port + n for n in range(1, 20)]:
        try:
            _away = ("127.0.0.1", port, _make("127.0.0.1", port, "away"))
        except OSError:
            continue
        if port != want:
            _cfg["away_port"] = port
            _save()
        return port
    return 0


def _open():
    with _lock:
        if not _cfg["on"]:
            return
        _open_home()
        if _cfg.get("away"):
            _open_away()
        _keep_awake(bool(_cfg["opts"].get("awake")))
    tailscale(True)


def _watch():
    """The home address can change (another network, a new lease): follow it."""
    while True:
        time.sleep(15)
        try:
            with _lock:
                if _cfg["on"] and home_ip() != (_home[0] if _home else ""):
                    _open_home()
        except Exception as e:
            print("Phone access:", e)


def hosts(kind):
    """The Host headers a request may carry on each listener."""
    if kind == "home":
        return {f"{_home[0]}:{_home[1]}"} if _home else set()
    out = {f"127.0.0.1:{_away[1]}"} if _away else set()
    if _ts["name"]:
        out |= {_ts["name"], f"{_ts['name']}:{_port}"}
    return out


# ---- keep the PC awake
def _keep_awake(on):
    global _awake_stop
    if not on:
        if _awake_stop:
            _awake_stop.set()
            _awake_stop = None
        return
    if _awake_stop or os.name != "nt":
        return
    stop = _awake_stop = threading.Event()

    def hold():   # Windows ties the request to a thread, so one thread keeps it for as long as it is wanted
        import ctypes
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000001)   # continuous, system required (the screen may turn off)
        stop.wait()
        ctypes.windll.kernel32.SetThreadExecutionState(0x80000000)
    threading.Thread(target=hold, daemon=True).start()


# ---- Tailscale
def _tailscale_exe():
    forced = os.environ.get("LUMI_TAILSCALE")   # for tests
    if forced:
        return forced
    p = os.path.join(os.environ.get("ProgramFiles", r"C:\Program Files"), "Tailscale", "tailscale.exe")
    return p if os.path.isfile(p) else shutil.which("tailscale")


def _run(exe, *args, wait=6):
    """(ok, output). A command that waits for you (to switch something on in the browser) is ended after `wait`."""
    cmd = [exe, *args] if not exe.endswith(".py") else [shutil.which("python") or "python", exe, *args]
    try:
        p = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
    except OSError as e:
        return False, str(e)
    try:
        out, _ = p.communicate(timeout=wait)
        return p.returncode == 0, out.decode("utf-8", "replace")
    except subprocess.TimeoutExpired:
        p.kill()
        out, _ = p.communicate()
        return False, out.decode("utf-8", "replace")


def _json(text):
    try:
        v = json.loads(text[text.index("{"):])
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def _served(exe, name):
    """What Tailscale already serves on Lumi's https port: "ours", "other" or ""."""
    web = _json(_run(exe, "serve", "status", "--json")[1]).get("Web") or {}
    site = web.get(f"{name}:{_port}")
    if not site:
        return ""
    return "ours" if _cfg.get("away_port") and f"127.0.0.1:{_cfg['away_port']}" in json.dumps(site) else "other"


def tailscale(refresh=False, setup=False):
    """Looks at Tailscale. Only setup=True (you pressed the button) changes it: it adds one private https address
    for Lumi and touches nothing else you serve."""
    with _ts_lock:
        if not refresh and not setup and time.time() - _ts["at"] < 60:
            return _ts
        new = {"at": time.time(), "installed": False, "signed_in": False, "https": False, "address": "", "help": "", "name": ""}
        exe = _tailscale_exe()
        if exe:
            new["installed"] = True
            st = _json(_run(exe, "status", "--json")[1])
            me = st.get("Self") or {}
            new["signed_in"] = st.get("BackendState") == "Running"
            new["name"] = str(me.get("DNSName") or "").rstrip(".").lower()
            if new["signed_in"] and new["name"] and _cfg["on"]:
                served = _served(exe, new["name"])
                if setup and not served:
                    port = _open_away()
                    if port:
                        ok, out = _run(exe, "serve", "--bg", f"--https={_port}", f"http://127.0.0.1:{port}", wait=20)
                        link = re.search(r"https://login\.tailscale\.com/[\w./?=&%-]+", out)
                        new["help"] = link.group(0) if link else ""
                        served = _served(exe, new["name"]) if ok else ""
                if served == "ours":
                    new["https"], new["address"] = True, f"https://{new['name']}:{_port}"
                    _open_away()
                    if not _cfg.get("away"):
                        _cfg["away"] = True
                        _save()
                elif served == "other":
                    new["help"] = "taken"
        _ts.update(new)
        return _ts


def _tailscale_off():
    exe = _tailscale_exe()
    if exe and _cfg.get("away") and _ts["name"] and _served(exe, _ts["name"]) == "ours":
        _run(exe, "serve", f"--https={_port}", "off")
    _cfg["away"] = False
    _ts.update(at=0.0, https=False, address="")


# ---- pairing
def new_code():
    with _lock:
        _code.update(code=f"{secrets.randbelow(1000000):06d}", until=time.time() + CODE_SECONDS, tries=0)


def _hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def pair(code, name):
    """(cookie value, "") or (None, what went wrong)."""
    code = code if isinstance(code, str) else ""
    name = re.sub(r"\s+", " ", re.sub(r"[\x00-\x1f\x7f<>]", "", name if isinstance(name, str) else "")).strip()[:40] or "My phone"
    with _lock:
        if not _cfg["on"]:
            return None, "Phone access is off. Turn it on in Settings on the PC."
        if not _code["code"] or time.time() > _code["until"]:
            return None, "This code has run out. Press New code on the PC, then use the new one."
        if not hmac.compare_digest(code.encode(), _code["code"].encode()):
            _code["tries"] += 1
            if _code["tries"] >= CODE_TRIES:
                _code["until"] = 0
                return None, "Too many wrong codes, so this one was switched off. Press New code on the PC."
            return None, "That code isn't right. Check it on the PC and try again."
        if len(_cfg["phones"]) >= MAX_PHONES:
            return None, f"{MAX_PHONES} phones are paired already. Remove one in Settings on the PC first."
        _code["until"] = 0   # works once
        token = secrets.token_urlsafe(32)
        now = int(time.time() * 1000)
        _cfg["phones"].append({"id": secrets.token_hex(6), "name": name, "hash": _hash(token), "paired": now, "seen": now})
        _save()
        return token, ""


def phone_for(cookie_header):
    """The paired phone a Cookie header belongs to, or None."""
    m = re.search(rf"(?:^|;\s*){COOKIE}=([A-Za-z0-9_-]{{20,100}})(?:;|$)", cookie_header or "")
    if not m:
        return None
    h = _hash(m.group(1))
    with _lock:
        if not _cfg["on"]:
            return None
        for p in _cfg["phones"]:
            if hmac.compare_digest(p["hash"], h):
                p["seen"] = int(time.time() * 1000)
                if time.time() - _seen_saved.get(p["id"], 0) > 600:
                    _seen_saved[p["id"]] = time.time()
                    _save()
                return p
    return None


def cookie(token, secure):
    return f"{COOKIE}={token}; Path=/; Max-Age={400 * 86400 if token else 0}; HttpOnly; SameSite=Strict" + ("; Secure" if secure else "")


def remove(pid):
    with _lock:
        _cfg["phones"] = [p for p in _cfg["phones"] if p["id"] != pid]
        _save()


def code_allowed():
    return bool(_cfg and _cfg["opts"].get("code"))


# ---- the card on the PC
def state():
    ts = tailscale() if _cfg["on"] else _ts
    now = time.time() * 1000
    with _lock:
        return {"on": _cfg["on"], "address": f"http://{_home[0]}:{_home[1]}" if _home else "", "problem": problem,
                "code": _code["code"], "code_until": int(_code["until"] * 1000),
                "phones": [{"id": p["id"], "name": p["name"], "seen": p["seen"], "online": now - p["seen"] < ONLINE_SECONDS * 1000}
                           for p in _cfg["phones"]],
                "opts": {"code": bool(_cfg["opts"].get("code")), "awake": bool(_cfg["opts"].get("awake"))},
                "tailscale": {k: ts[k] for k in ("installed", "signed_in", "https", "address", "help")}}


def do(body):
    global _home, _away, problem
    a = body.get("action")
    if a == "on":
        with _lock:
            _cfg["on"] = True
            _save()
            new_code()
        _open()
    elif a == "off":
        with _lock:
            _cfg["on"] = False
            _tailscale_off()
            _save()
            _code.update(code="", until=0.0, tries=0)
            home, away, _home, _away = _home, _away, None, None
            problem = ""
            _keep_awake(False)
        _close(home)
        _close(away)
    elif a == "new_code":
        new_code()
    elif a == "check":
        tailscale(setup=True)
    elif a == "remove":
        remove(body.get("id"))
    elif a == "opts":
        with _lock:
            for k in ("code", "awake"):
                if isinstance(body.get(k), bool):
                    _cfg["opts"][k] = body[k]
            _save()
            _keep_awake(_cfg["on"] and _cfg["opts"].get("awake"))
    else:
        raise ValueError("unknown action")
    return state()
