"""Work that carries on when the page that asked for it goes away.

A phone drops its connection whenever its screen turns off. A reply or a picture that was already started is then
finished here and saved where it belongs, and the page picks it up when it is back.

Nothing here talks to a model or judges anything. A reply is recorded as it leaves server.py, so after every check
in _chat_guarded, and pictures are saved through the same checked route as always."""

import json
import threading
import time

KEEP = 1800        # how long a finished reply can still be picked up, in seconds
_lock = threading.RLock()
_replies = {}      # id -> Reply
_pictures = {}     # ComfyUI prompt id -> Picture


class Stopped(ConnectionAbortedError):
    """You pressed Stop. The same kind of error as a closed connection, so the reply ends the same way."""


# ---- replies
class Reply:
    def __init__(self, rid, info):
        self.id, self.info = rid, info
        self.state = "running"          # running | done | error | stopped
        self.content = self.thinking = self.error = ""
        self.tool_calls, self.end = [], {}
        self.started, self.ended = time.time(), None
        self.stop = threading.Event()

    def line(self, j):
        if isinstance(j.get("error"), str):
            self.error = j["error"]
        m = j.get("message") or {}
        self.content += m.get("content") or ""
        self.thinking += m.get("thinking") or ""
        self.tool_calls += m.get("tool_calls") or []
        if j.get("lumi_replace") is not None:   # held by a content check
            self.content, self.thinking, self.tool_calls = j["lumi_replace"], "", []
        if j.get("done"):
            self.end = {k: j[k] for k in ("eval_count", "eval_duration", "total_duration", "prompt_eval_count",
                                          "done_reason", "lumi_blocked") if k in j}
            self.end["done"] = True

    def stats(self):
        e = self.end
        if e.get("lumi_blocked"):
            return "Held by a content check"
        if self.state == "stopped":
            return "stopped"
        out = [f"{e.get('eval_count') or 0} tokens"]
        if e.get("eval_count") and e.get("eval_duration"):
            out.append(f"{e['eval_count'] / (e['eval_duration'] / 1e9):.1f} tok/s")
        if e.get("total_duration"):
            out.append(f"{e['total_duration'] / 1e9:.1f}s")
        return " · ".join(out)

    def public(self):
        return {"id": self.id, "state": self.state, "content": self.content, "thinking": self.thinking,
                "tool_calls": self.tool_calls, "error": self.error, "end": self.end}


class Tee:
    """Stands in for the connection to the page: passes everything on, keeps a copy of the reply, and lets the
    reply go on when the page is gone. Only Stop ends it early."""
    def __init__(self, wfile, reply):
        self.wfile, self.reply = wfile, reply
        self.gone = self.in_body = False
        self.ok, self.buf = True, b""

    def write(self, data):
        if self.reply.stop.is_set():
            raise Stopped()
        self._read(bytes(data))
        if not self.gone:
            try:
                self.wfile.write(data)
            except OSError:
                self.gone = True
        return len(data)

    def flush(self):
        if not self.gone:
            try:
                self.wfile.flush()
            except OSError:
                self.gone = True

    def _read(self, data):
        self.buf += data
        if not self.in_body:
            head, sep, rest = self.buf.partition(b"\r\n\r\n")
            if not sep:
                return
            self.in_body, self.buf = True, rest
            self.ok = b" 200 " in head.split(b"\r\n", 1)[0]
        while b"\n" in self.buf:
            line, self.buf = self.buf.split(b"\n", 1)
            self._line(line)

    def _line(self, line):
        try:
            j = json.loads(line)
        except ValueError:
            return
        if isinstance(j, dict):
            self.reply.line(j)

    def close(self):
        if self.buf.strip():   # an error answer has no line end
            self._line(self.buf)
            self.buf = b""


def _tidy():
    old = time.time() - KEEP
    for d in (_replies, _pictures):
        for k in [k for k, v in d.items() if v.ended and v.ended < old]:
            del d[k]


def begin_reply(rid, info):
    with _lock:
        _tidy()
        r = _replies[rid] = Reply(rid, info)
        return r


def end_reply(reply, tee, save):
    """save(reply) puts the finished reply into its chat."""
    tee.close()
    if reply.stop.is_set():
        reply.state = "stopped"
    elif reply.end.get("done") and tee.ok:
        reply.state = "done"
    else:
        reply.state = "error"
        reply.error = reply.error or "The model stopped in the middle of the reply."
    try:
        # a page that is still there deals with an error itself (it may ask again in another way)
        if reply.state == "done" or tee.gone:
            save(reply)
    finally:
        reply.ended = time.time()


def reply(rid):
    with _lock:
        return _replies.get(rid)


def stop_reply(rid):
    r = reply(rid)
    if r:
        r.stop.set()
    return bool(r)


# ---- pictures
class Picture:
    def __init__(self, pid, info):
        self.id, self.info = pid, info
        self.saved, self.images, self.error = {}, [], ""
        self.lock = threading.Lock()
        self.started, self.ended = time.time(), None

    def save_once(self, im, save):
        """The page and the server may both ask to save a picture: the second one gets the first one's answer."""
        key = (im.get("filename") or "", im.get("subfolder") or "", im.get("type") or "temp")
        with self.lock:
            if key not in self.saved:
                self.saved[key] = save(im)
            return self.saved[key]


def watch_picture(pid, info, fetch, save, finish):
    """fetch(path) reads JSON from ComfyUI; save(image) saves one picture; finish(picture) files the result."""
    with _lock:
        _tidy()
        if pid in _pictures:
            return
        p = _pictures[pid] = Picture(pid, info)

    def run():
        missing = 0
        try:
            while missing < 8:
                time.sleep(1)
                try:
                    entry = fetch("/history/" + pid).get(pid)
                    if not entry:
                        q = fetch("/queue")
                        waiting = [x[1] for k in ("queue_running", "queue_pending") for x in q.get(k) or []]
                        missing = 0 if pid in waiting else missing + 1
                        continue
                except (OSError, ValueError):
                    missing += 0.1   # ComfyUI doesn't answer: it may be busy, so wait longer before giving up
                    continue
                st = entry.get("status") or {}
                if st.get("status_str") == "error":
                    why = next((x[1] for x in st.get("messages") or [] if x[0] == "execution_error"), None)
                    p.error = f"{why.get('node_type')}: {why.get('exception_message')}" if why else "Cancelled"
                    return
                if st.get("completed") is False and st.get("status_str") != "success":
                    continue
                for out in (entry.get("outputs") or {}).values():
                    for im in out.get("images") or []:
                        r = p.save_once(im, save)
                        if r.get("error"):
                            p.error = r["error"]
                        else:
                            p.images.append(r)
                return
            p.error = "The picture was stopped before it was done."
        except Exception as e:
            p.error = str(e)
        finally:
            try:
                finish(p)
            finally:
                p.ended = time.time()
    threading.Thread(target=run, daemon=True).start()


def picture(pid):
    with _lock:
        return _pictures.get(pid)


def drawing(message):
    """Whether a picture for this roleplay message is still being made."""
    with _lock:
        return any(not p.ended and (p.info.get("persona") or {}).get("message") == message for p in _pictures.values())


# ---- what is running now
_pages = {}        # page id -> {"at", "items", "approvals", "turn"}: the coding agent runs in a page, which reports here
_answers = {}      # page id -> {approval id: answer}
_news = threading.Condition(_lock)
PAGE_TIMEOUT = 40


def report(page, items, approvals, wait=0):
    """A page says what its agent is doing, then waits up to `wait` seconds for an answer given on another device.
    A newer report from the same page ends the older wait."""
    with _news:
        turn = (_pages.get(page) or {}).get("turn", 0) + 1
        if items or approvals:
            _pages[page] = {"at": time.time(), "items": items, "approvals": approvals, "turn": turn}
        else:
            _pages.pop(page, None)
            _answers.pop(page, None)
        _news.notify_all()
        end = time.time() + wait
        while wait and time.time() < end and not _answers.get(page) and (_pages.get(page) or {}).get("turn") == turn:
            _news.wait(max(0.05, end - time.time()))
        if (_pages.get(page) or {}).get("turn") != turn:
            return {}
        return _answers.pop(page, {})


def answer(page, aid, what):
    with _news:
        p = _live().get(page)
        if not p or not any(a.get("id") == aid for a in p["approvals"]):
            return False
        _answers.setdefault(page, {})[aid] = what
        p["approvals"] = [a for a in p["approvals"] if a.get("id") != aid]   # answered: nobody is asked twice
        _news.notify_all()
        return True


def _live():
    now = time.time()
    return {k: v for k, v in _pages.items() if now - v["at"] < PAGE_TIMEOUT}


def approvals(not_from=""):
    with _lock:
        return [{**a, "page": k} for k, v in _live().items() if k != not_from for a in v["approvals"]]


def running(code=True):
    """Items for the phone's "Working now" list."""
    out = []
    with _lock:
        for k, v in _live().items():
            for a in v["approvals"]:
                out.append({"kind": "approval", "label": "The agent needs your OK", "detail": (a.get("text") or "")[:120] if code else "",
                            "view": "code"})
            if not v["approvals"]:
                out += [{**i, "detail": i.get("detail", "") if code else ""} for i in v["items"]]
        for p in _pictures.values():
            if not p.ended:
                out.append({"kind": "image", "label": "Making a picture", "detail": (p.info.get("label") or "")[:80],
                            "view": p.info.get("view") or "image"})
        for r in _replies.values():
            if r.state == "running" and r.info.get("view") != "code":
                out.append({"kind": "chat", "label": "Writing a reply", "detail": (r.info.get("title") or "")[:80],
                            "view": r.info.get("view") or "chat"})
    return out
