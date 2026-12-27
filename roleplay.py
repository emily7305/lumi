"""
Lumi roleplay storage: characters (personas), roleplay chats with their memories, and character pictures.

Layout under DATA_DIR/roleplay/:
    personas/<id>.json      one file per character you made (Lumi herself lives in code;
                            personas/lumi.json only holds her pictures)
    chats/<id>.json         one file per chat: messages, pinned moments and memory notes
    images/<persona>/<file> portraits and reference pictures, kept with the character
    index.json              chat headers for fast listing, plus tombstones of deleted records
    trash/<stamp>_<what>/   deleted characters, chats and pictures are moved here, never erased

Every record carries id, created, updated and rev, and deletions leave a tombstone, so a phone app can
later sync by comparing them. Uses only the standard library.
"""

import json
import os
import re
import shutil
import threading
import time
import uuid

import sync

ID = re.compile(r"^[A-Za-z0-9_-]{1,64}$")
IMG = re.compile(r"^[A-Za-z0-9_-]{1,80}\.(png|jpg|jpeg|webp)$")
LUMI = "lumi"
_lock = threading.RLock()
ROOT = ""


class RPError(Exception):
    pass


def init(data_dir):
    global ROOT
    ROOT = os.path.join(data_dir, "roleplay")


def _p(*parts):
    return os.path.join(ROOT, *parts)


def _check(i, what="id"):
    if not ID.match(str(i or "")):
        raise RPError(f"bad {what}")
    return str(i)


def _read(path, default=None):
    try:
        with open(path, encoding="utf-8") as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def _write(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + f".{threading.get_ident()}.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False)
    os.replace(tmp, path)


def _now():
    return int(time.time() * 1000)


def _trash(src, label):
    """Move a file or folder into trash/ instead of deleting it."""
    if not os.path.exists(src):
        return
    dest = _p("trash", f"{time.strftime('%Y-%m-%d_%H-%M-%S')}_{label}")
    n = 1
    while os.path.exists(dest + (f"_{n}" if n > 1 else "")):
        n += 1
    dest += f"_{n}" if n > 1 else ""
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    shutil.move(src, dest)


# ---- index
def _index():
    idx = _read(_p("index.json"), {}) or {}
    idx.setdefault("chats", {})
    idx.setdefault("tombstones", {})
    return idx


def _header(c):
    msgs = c.get("messages") or []
    last = next((m for m in reversed(msgs) if m.get("content")), None)
    text = (last or {}).get("content") or ""
    if last and last.get("alts"):
        text = last["alts"][min(int(last.get("alt") or 0), len(last["alts"]) - 1)]
    return {"id": c["id"], "personaId": c.get("personaId"), "title": c.get("title") or "Chat",
            "created": c.get("created"), "updated": c.get("updated"), "rev": c.get("rev", 0),
            "count": sum(1 for m in msgs if m.get("role") != "picture"), "last": re.sub(r"\s+", " ", text)[:140], "lastRole": (last or {}).get("role")}


def _rebuild_index(idx):
    """Chat files that the index doesn't know (or an index that was lost) are read once and added."""
    d = _p("chats")
    known = set(idx["chats"])
    files = {fn[:-5] for fn in os.listdir(d) if fn.endswith(".json")} if os.path.isdir(d) else set()
    changed = False
    for cid in files - known:
        c = _read(os.path.join(d, cid + ".json"))
        if isinstance(c, dict) and c.get("id") == cid:
            idx["chats"][cid] = _header(c)
            changed = True
    for cid in known - files:
        idx["chats"].pop(cid, None)
        changed = True
    return changed


# ---- reads
def state():
    with _lock:
        personas = []
        d = _p("personas")
        if os.path.isdir(d):
            for fn in os.listdir(d):
                if fn.endswith(".json") and ID.match(fn[:-5]):
                    p = _read(os.path.join(d, fn))
                    if isinstance(p, dict):
                        personas.append(p)
        idx = _index()
        if _rebuild_index(idx):
            _write(_p("index.json"), idx)
        chats = sorted(idx["chats"].values(), key=lambda h: h.get("updated") or 0, reverse=True)
        return {"personas": personas, "chats": chats, "tombstones": idx["tombstones"]}


def load_chat(cid):
    c = _read(_p("chats", _check(cid) + ".json"))
    if not isinstance(c, dict):
        raise RPError("This chat isn't here any more.")
    return c


def image_path(pid, fn):
    _check(pid, "character")
    if not IMG.match(fn or ""):
        raise RPError("bad picture name")
    path = _p("images", pid, fn)
    if not os.path.isfile(path):
        raise RPError("picture not found")
    return path


# ---- characters
def save_persona(p):
    if not isinstance(p, dict):
        raise RPError("no character")
    pid = _check(p.get("id"), "character")
    with _lock:
        path = _p("personas", pid + ".json")
        old = _read(path, {}) or {}
        if pid == LUMI:   # Lumi is fixed in code: only her pictures are stored
            p = {"id": LUMI, "kind": "lumi"}
        # pictures are added and removed only through the picture actions, so a save from an older page
        # can't drop a picture made a moment ago
        p["images"] = old.get("images") or []
        if old.get("portrait") and "portrait" not in p:
            p["portrait"] = old["portrait"]
        if p.get("portrait") and p["portrait"] not in {i.get("file") for i in p["images"]}:
            p["portrait"] = None
        p["created"] = old.get("created") or p.get("created") or _now()
        p["updated"] = _now()
        p["rev"] = int(old.get("rev") or 0) + 1
        _write(path, p)
        _index_untomb(pid)
        return p


def _index_untomb(rid):
    idx = _index()
    if rid in idx["tombstones"]:
        idx["tombstones"].pop(rid)
        _write(_p("index.json"), idx)


def delete_persona(pid):
    """Moves the character, its pictures and every chat with it into trash/. Lumi can't be deleted."""
    _check(pid, "character")
    if pid == LUMI:
        raise RPError("Lumi is part of the app and can't be deleted.")
    with _lock:
        stamp = f"character_{pid}"
        moved = 0
        idx = _index()
        for cid, h in list(idx["chats"].items()):
            if h.get("personaId") == pid:
                _trash(_p("chats", cid + ".json"), f"{stamp}_chat_{cid}")
                idx["chats"].pop(cid, None)
                idx["tombstones"][cid] = _now()
                moved += 1
        _trash(_p("images", pid), f"{stamp}_pictures")
        _trash(_p("personas", pid + ".json"), stamp)
        idx["tombstones"][pid] = _now()
        _write(_p("index.json"), idx)
        return {"chats": moved}


# ---- chats
def edit_chat(cid, change):
    """The server's own change to a saved chat (a reply finished after the page was gone)."""
    with _lock:
        path = _p("chats", _check(cid, "chat") + ".json")
        c = _read(path)
        if not c or change(c) is False:
            return False
        c["rev"] = int(c.get("rev") or 0) + 1
        _write(path, c)
        idx = _index()
        idx["chats"][cid] = _header(c)
        _write(_p("index.json"), idx)
        return True


def save_chat(c, stale_ok=True, device="another device"):
    """stale_ok=False: someone else saved this chat since the page read it (rev is older). The two versions are
    merged when one only added to the other, else this one is kept as a second chat."""
    if not isinstance(c, dict):
        raise RPError("no chat")
    cid = _check(c.get("id"), "chat")
    _check(c.get("personaId"), "character")
    with _lock:
        path = _p("chats", cid + ".json")
        old = _read(path, {}) or {}
        extra = {}
        again = c.pop("again", False)   # a new version of the last reply is being written
        if old and not again:
            sync.keep_finished(old, c)
        if old and not stale_ok and int(old.get("rev") or 0) > int(c.get("rev") or 0):
            both = sync.merge_chat(old, c)
            if both is not None:
                c = extra["merged"] = both
            else:
                cid = uuid.uuid4().hex[:16]
                c = {**c, "id": cid, "title": sync.copy_title(c.get("title"), device)}
                extra["copied"] = {"id": cid, "title": c["title"]}
                path, old = _p("chats", cid + ".json"), {}
        c["created"] = old.get("created") or c.get("created") or _now()
        c["updated"] = c.get("updated") or _now()
        c["rev"] = int(old.get("rev") or 0) + 1
        _write(path, c)
        idx = _index()
        idx["chats"][cid] = _header(c)
        idx["tombstones"].pop(cid, None)
        _write(_p("index.json"), idx)
        return {"rev": c["rev"], "header": idx["chats"][cid], **extra}


def delete_chat(cid):
    _check(cid, "chat")
    with _lock:
        _trash(_p("chats", cid + ".json"), f"chat_{cid}")
        idx = _index()
        idx["chats"].pop(cid, None)
        idx["tombstones"][cid] = _now()
        _write(_p("index.json"), idx)


# ---- pictures
def _sniff(raw):
    if raw[:8] == bytes.fromhex("89504e470d0a1a0a"):
        return "png"
    if raw[:3] == bytes.fromhex("ffd8ff"):
        return "jpg"
    if raw[8:12] == b"WEBP":
        return "webp"
    raise RPError("That file isn't a PNG, JPEG or WebP picture.")


def add_image(pid, raw, meta=None):
    """Store a picture with a character. The first picture becomes the portrait."""
    _check(pid, "character")
    ext = _sniff(raw)
    meta = meta if isinstance(meta, dict) else {}
    with _lock:
        ppath = _p("personas", pid + ".json")
        p = _read(ppath)
        if not isinstance(p, dict):
            if pid != LUMI:
                raise RPError("Save the character first, then add pictures.")
            p = {"id": LUMI, "kind": "lumi", "images": [], "created": _now(), "rev": 0}
        d = _p("images", pid)
        os.makedirs(d, exist_ok=True)
        stamp = time.strftime("%Y%m%d_%H%M%S")
        n = 1
        while os.path.exists(os.path.join(d, f"{stamp}_{n}.{ext}")):
            n += 1
        fn = f"{stamp}_{n}.{ext}"
        with open(os.path.join(d, fn), "xb") as f:
            f.write(raw)
        entry = {"file": fn, "created": _now(), "kind": meta.get("kind") or "portrait"}
        for k in ("prompt", "negative", "seed", "model", "loras", "source", "chat"):
            if meta.get(k) not in (None, ""):
                entry[k] = meta[k]
        p.setdefault("images", []).append(entry)
        if not p.get("portrait") and entry["kind"] != "picture":   # a created picture never replaces the portrait by itself
            p["portrait"] = fn
        p["updated"] = _now()
        p["rev"] = int(p.get("rev") or 0) + 1
        _write(ppath, p)
        return {"image": entry, "portrait": p["portrait"], "images": p["images"]}


def set_portrait(pid, fn):
    _check(pid, "character")
    with _lock:
        ppath = _p("personas", pid + ".json")
        p = _read(ppath)
        if not isinstance(p, dict) or fn not in {i.get("file") for i in p.get("images") or []}:
            raise RPError("That picture isn't stored with this character.")
        p["portrait"] = fn
        p["updated"] = _now()
        p["rev"] = int(p.get("rev") or 0) + 1
        _write(ppath, p)
        return {"portrait": fn, "images": p["images"]}


def delete_image(pid, fn):
    _check(pid, "character")
    if not IMG.match(fn or ""):
        raise RPError("bad picture name")
    with _lock:
        ppath = _p("personas", pid + ".json")
        p = _read(ppath)
        if not isinstance(p, dict):
            raise RPError("character not found")
        _trash(_p("images", pid, fn), f"picture_{pid}_{os.path.splitext(fn)[0]}")
        p["images"] = [i for i in p.get("images") or [] if i.get("file") != fn]
        if p.get("portrait") == fn:
            p["portrait"] = p["images"][-1]["file"] if p["images"] else None
        p["updated"] = _now()
        p["rev"] = int(p.get("rev") or 0) + 1
        _write(ppath, p)
        return {"portrait": p.get("portrait"), "images": p["images"]}
