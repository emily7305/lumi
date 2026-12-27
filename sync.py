"""Saving that several open Lumi pages can share (the PC window and a paired phone, or two windows).

Each page used to send its whole chat list, so the last page to save removed what another page had just added.
Now a page sends only what it changed, with the revision it started from:

  * lists (chats, gallery, workflows, picture presets) are saved item by item
  * a chat that was changed somewhere else in the meantime is merged when one side only added to it, and kept as
    a second chat when both sides wrote something different, so no message is lost
  * settings are saved field by field

The files in data/store keep their old format. What changed and when is kept next to them in store_sync.json.
A page asks changes(since) every few seconds and gets what other pages saved."""

import copy
import json
import os
import threading
import uuid

LISTS = ("convs", "gallery", "workflows", "imgPresets")
MAX_GONE = 3000   # deletions remembered per list

lock = threading.RLock()
_file = _store = None
_write = None
_meta = {"seq": 0, "rev": {}}   # rev: kind -> id -> [revision, page that saved it, 1 if deleted]


def init(data_dir, store_dir, write):
    """write(key, value) saves one store file (server.store_write, which also moves inline pictures into files)."""
    global _file, _store, _write, _meta
    _file, _store, _write = os.path.join(data_dir, "store_sync.json"), store_dir, write
    try:
        with open(_file, encoding="utf-8") as f:
            m = json.load(f)
        _meta = {"seq": int(m["seq"]), "rev": dict(m["rev"])}
    except (OSError, ValueError, KeyError, TypeError):
        _meta = {"seq": 0, "rev": {}}


def _save_meta():
    os.makedirs(os.path.dirname(_file), exist_ok=True)
    tmp = _file + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(_meta, f)
    os.replace(tmp, _file)


def _mark(kind, iid, page, gone=False):
    _meta["seq"] += 1
    revs = _meta["rev"].setdefault(kind, {})
    revs[iid] = [_meta["seq"], page or "", 1 if gone else 0]
    if gone:
        dead = sorted((v[0], k) for k, v in revs.items() if v[2])
        for _, k in dead[:-MAX_GONE]:
            del revs[k]
    return _meta["seq"]


def mark(kind, iid, page="", gone=False):
    """Note a change to something saved elsewhere (a roleplay chat, a character, a code session)."""
    with lock:
        n = _mark(kind, iid, page, gone)
        _save_meta()
        return n


def _rev(kind, iid):
    return (_meta["rev"].get(kind) or {}).get(iid) or [0, "", 0]


def writer(kind, iid):
    with lock:
        return _rev(kind, iid)[1]


def revisions():
    """What a page needs at load: where the change list stands and the revision of each list item."""
    with lock:
        return {"seq": _meta["seq"], "revs": {k: {i: v[0] for i, v in (_meta["rev"].get(k) or {}).items() if not v[2]} for k in LISTS}}


def _path(key):
    return os.path.join(_store, key + ".json")


def read(key, default=None):
    try:
        with open(_path(key), encoding="utf-8") as f:
            return json.load(f)
    except FileNotFoundError:
        return default
    except (OSError, ValueError):
        # Unreadable: put it aside instead of writing over it, so it can still be repaired by hand.
        try:
            os.replace(_path(key), _path(key) + f".damaged-{uuid.uuid4().hex[:6]}")
        except OSError:
            raise OSError(f"{key}.json can't be read right now.")   # in use: the page tries again later
        return default


def _list(key):
    v = read(key, [])
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


# ---- merging two versions of one chat
def _same(a, b):
    if a.get("rid") and a.get("rid") == b.get("rid"):
        return True
    if a.get("id") and a.get("id") == b.get("id"):
        return True
    return all(a.get(k) == b.get(k) for k in ("role", "content", "imgIds", "urls"))


def _open(m):
    return bool(m.get("live") or m.get("streaming") or m.get("status") == "pending" or m.get("drawing"))


def merge_chat(cur, inc, key="messages"):
    """One chat from two versions when one side only added to the other; None when they went different ways."""
    a, b = cur.get(key) or [], inc.get(key) or []
    n = min(len(a), len(b))
    if not all(_same(x, y) for x, y in zip(a, b)):
        return None
    out = copy.deepcopy(inc if len(b) >= len(a) else cur)
    out[key] = [x if _open(y) and not _open(x) else y for x, y in zip(a, b)] + (a[n:] or b[n:])
    named = inc if inc.get("titleSet") or not cur.get("titleSet") else cur
    if named.get("titleSet"):
        out["title"], out["titleSet"] = named.get("title"), True
    out["updated"] = max(cur.get("updated") or 0, inc.get("updated") or 0)
    return out


def keep_finished(cur, inc, key="messages"):
    """A page that saves while its reply is still being written must not undo the finished one saved here."""
    done = {m.get("rid") or m.get("id"): m for m in cur.get(key) or [] if (m.get("rid") or m.get("id")) and not _open(m)}
    inc[key] = [done.get(m.get("rid") or m.get("id"), m) if _open(m) else m for m in inc.get(key) or []]
    return inc


def copy_title(title, device):
    return f"{(title or 'Chat')[:56]} (from {device})"


# ---- saving
def save_lists(lists, page, device):
    """{list: {"put": [{"item", "base", "at"}], "del": [{"id", "base"}]}} -> what happened to each item."""
    out = {}
    with lock:
        for key, ops in lists.items():
            if key not in LISTS:
                raise ValueError(f"bad list {key!r}")
            cur = _list(key)
            index = {x.get("id"): i for i, x in enumerate(cur)}
            res = {"revs": {}, "merged": [], "copied": []}
            changed = False
            for op in sorted(ops.get("put") or [], key=lambda o: o.get("at") or 0):
                item, base = op.get("item"), int(op.get("base") or 0)
                iid = item.get("id") if isinstance(item, dict) else None
                if not isinstance(iid, str) or not iid:
                    raise ValueError("an item has no id")
                rev, by, _gone = _rev(key, iid)
                if iid not in index:
                    at = max(0, min(int(op.get("at") or 0), len(cur)))
                    cur.insert(at, item)
                    index = {x.get("id"): i for i, x in enumerate(cur)}
                elif cur[index[iid]] == item:
                    res["revs"][iid] = rev
                    continue
                elif key != "convs" or rev <= base or by == page:
                    cur[index[iid]] = keep_finished(cur[index[iid]], item) if key == "convs" else item
                else:
                    theirs = cur[index[iid]]
                    both = merge_chat(theirs, item)
                    if both is not None:
                        cur[index[iid]] = both
                        changed = True
                        res["merged"].append({"item": both, "rev": _mark(key, iid, page)})
                    else:
                        mine = {**item, "id": uuid.uuid4().hex[:16], "title": copy_title(item.get("title"), device), "titleSet": True}
                        cur.insert(0, mine)
                        index = {x.get("id"): i for i, x in enumerate(cur)}
                        changed = True
                        res["copied"].append({"from": iid, "id": mine["id"], "title": mine["title"],
                                              "rev": _mark(key, mine["id"], page), "theirs": {"item": theirs, "rev": rev}})
                    continue
                changed = True
                res["revs"][iid] = _mark(key, iid, page)
            for op in ops.get("del") or []:
                iid, base = op.get("id"), int(op.get("base") or 0)
                if iid not in index:
                    continue
                rev, by, _gone = _rev(key, iid)
                if key == "convs" and rev > base and by != page:   # someone wrote in it since: it stays
                    res["merged"].append({"item": cur[index[iid]], "rev": rev})
                    continue
                cur.pop(index[iid])
                index = {x.get("id"): i for i, x in enumerate(cur)}
                changed = True
                _mark(key, iid, page, gone=True)
            if changed:
                _write(key, cur)
            out[key] = res
        _save_meta()
    return out


def save_fields(fields, page):
    """{key: {"set": {field: value}, "unset": [field], "init": {field: value}}}: change parts of one saved object (the
    settings). init holds a page's defaults: they are only used for fields nobody has saved yet. Returns what is saved
    now, because the other device may have changed other fields meanwhile."""
    out = {}
    with lock:
        for key, f in fields.items():
            cur = read(key, {})
            cur = cur if isinstance(cur, dict) else {}
            cur = {**(f.get("init") or {}), **cur, **(f.get("set") or {})}
            for k in f.get("unset") or []:
                cur.pop(k, None)
            _write(key, cur)
            _mark("keys", key, page)
            out[key] = cur
        _save_meta()
    return out


def save_items(items, page, device):
    """Whole values. A list from a page that was open before this version existed only adds and updates."""
    with lock:
        lists = {}
        for k, v in items.items():
            if k in LISTS and isinstance(v, list):
                lists[k] = {"put": [{"item": x, "base": 0, "at": i} for i, x in enumerate(v) if isinstance(x, dict) and x.get("id")]}
            elif k not in LISTS:
                _write(k, v)
                _mark("keys", k, page)
        if lists:
            save_lists(lists, page, device)
        _save_meta()


def edit_item(key, iid, change, page=""):
    """The server's own change to one item (a finished reply, a finished picture). change(item) returns False to
    leave it. The page keeps its place as the last writer only if it was that already; otherwise it could save over
    something it never saw."""
    with lock:
        cur = _list(key)
        for x in cur:
            if x.get("id") == iid:
                if change(x) is False:
                    return False
                _write(key, cur)
                _mark(key, iid, page if _rev(key, iid)[1] == page else "server")
                _save_meta()
                return True
    return False


def changes(since, page, skip_keys=()):
    """Everything other pages saved after revision `since`."""
    with lock:
        out = {"seq": _meta["seq"], "lists": {}, "keys": {}, "ids": {}}
        if since > _meta["seq"]:   # the change list was reset: the page takes everything again
            out["all"] = True
            since = -1
        for kind, revs in _meta["rev"].items():
            new = {i: v for i, v in revs.items() if v[0] > since and v[1] != page}
            if not new and not (out.get("all") and kind in LISTS):
                continue
            if kind in LISTS:
                cur = _list(kind)
                out["lists"][kind] = {
                    "put": [{"item": x, "rev": _rev(kind, x.get("id"))[0], "at": i} for i, x in enumerate(cur)
                            if out.get("all") or x.get("id") in new],
                    "del": [i for i, v in new.items() if v[2]]}
            elif kind == "keys":
                out["keys"] = {k: read(k) for k in new if k not in skip_keys}
            else:
                out["ids"][kind] = list(new)
        return out
