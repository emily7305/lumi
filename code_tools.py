"""
Tools for the Code tab's agent: files, search and shell commands.

Every path is resolved and must sit inside one of the workspace folders the
user opened. The browser asks the user before any write or command runs;
this module only enforces *where* things may happen.
"""

import fnmatch
import recycle
import os
import re
import subprocess
import sys

SKIP_DIRS = {".git", "node_modules", "__pycache__", ".venv", "venv", "env", ".mypy_cache", ".pytest_cache",
             "dist", "build", ".next", ".nuxt", "target", ".idea", ".vs", ".gradle", "bin", "obj", ".cache"}
MAX_READ_BYTES = 2_000_000
MAX_OUTPUT_CHARS = 30_000
TEXT_SNIFF = 4096


class ToolError(Exception):
    pass


# ---- paths
def _norm(p):
    return os.path.normcase(os.path.realpath(p))


def resolve(path, roots, cwd=None):
    """Turn a (possibly relative) path into an absolute one inside a workspace root."""
    if not roots:
        raise ToolError("No folder is open. Open a folder in the Code tab first.")
    path = (path or ".").strip().strip('"').strip("'")
    base = cwd or roots[0]
    full = os.path.realpath(path if os.path.isabs(path) else os.path.join(base, path))
    for r in roots:
        rr = _norm(r)
        try:
            if os.path.commonpath([rr, os.path.normcase(full)]) == rr:
                return full
        except ValueError:  # different drives
            continue
    raise ToolError(f"'{path}' is outside the open folders. Allowed: " + "; ".join(roots))


def rel(full, roots):
    for r in roots:
        try:
            if os.path.commonpath([_norm(r), os.path.normcase(full)]) == _norm(r):
                rp = os.path.relpath(full, r)
                return rp if len(roots) == 1 else os.path.join(os.path.basename(r), rp)
        except ValueError:
            pass
    return full


def is_text_file(path):
    try:
        with open(path, "rb") as f:
            chunk = f.read(TEXT_SNIFF)
    except OSError:
        return False
    return b"\x00" not in chunk


def read_text(path):
    if os.path.getsize(path) > MAX_READ_BYTES:
        raise ToolError(f"File is too large to read ({os.path.getsize(path):,} bytes).")
    with open(path, "rb") as f:
        data = f.read()
    if b"\x00" in data[:TEXT_SNIFF]:
        raise ToolError("This looks like a binary file.")
    for enc in ("utf-8", "utf-8-sig", "cp1252", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="replace")


def walk(root):
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".") or d in (".github",))
        for fn in sorted(filenames):
            yield os.path.join(dirpath, fn)


def _trunc(s, limit=MAX_OUTPUT_CHARS):
    if len(s) <= limit:
        return s
    half = limit // 2
    return s[:half] + f"\n\n… [{len(s) - limit:,} characters cut] …\n\n" + s[-half:]


# ---- tools
def list_dir(roots, path=".", depth=1, **_):
    full = resolve(path, roots)
    if not os.path.isdir(full):
        raise ToolError(f"Not a folder: {path}")
    depth = max(1, min(int(depth or 1), 4))
    lines, count = [], 0

    def rec(d, level, prefix):
        nonlocal count
        try:
            entries = sorted(os.scandir(d), key=lambda e: (not e.is_dir(), e.name.lower()))
        except OSError as e:
            lines.append(prefix + f"[cannot read: {e.strerror}]")
            return
        for e in entries:
            if count >= 500:
                return
            if e.is_dir() and e.name in SKIP_DIRS:
                lines.append(f"{prefix}{e.name}/ (skipped)")
                continue
            count += 1
            if e.is_dir():
                lines.append(f"{prefix}{e.name}/")
                if level < depth:
                    rec(e.path, level + 1, prefix + "  ")
            else:
                try:
                    size = e.stat().st_size
                except OSError:
                    size = 0
                lines.append(f"{prefix}{e.name}  ({size:,} B)")

    rec(full, 1, "")
    if count >= 500:
        lines.append("… (truncated at 500 entries)")
    return {"output": f"{rel(full, roots)}/\n" + "\n".join(lines or ["(empty)"])}


def tree_entries(roots, path, **_):
    """For the UI file tree: one level, structured."""
    full = resolve(path, roots)
    out = []
    for e in sorted(os.scandir(full), key=lambda e: (not e.is_dir(), e.name.lower())):
        try:
            out.append({"name": e.name, "path": e.path, "dir": e.is_dir(), "size": 0 if e.is_dir() else e.stat().st_size,
                        "skip": e.is_dir() and e.name in SKIP_DIRS})
        except OSError:
            continue
    return {"entries": out}


def read_file(roots, path, offset=1, limit=400, **_):
    full = resolve(path, roots)
    if not os.path.isfile(full):
        raise ToolError(f"File not found: {path}")
    text = read_text(full)
    lines = text.splitlines()
    offset = max(1, int(offset or 1))
    limit = max(1, min(int(limit or 400), 2000))
    chunk = lines[offset - 1: offset - 1 + limit]
    body = "\n".join(f"{i:>5}\t{l}" for i, l in enumerate(chunk, start=offset))
    more = len(lines) - (offset - 1 + len(chunk))
    note = f"\n… {more} more lines (call read_file with offset={offset + len(chunk)})" if more > 0 else ""
    return {"output": _trunc(f"{rel(full, roots)} ({len(lines)} lines)\n{body}{note}")}


def raw_file(roots, path, **_):
    full = resolve(path, roots)
    return {"content": read_text(full), "path": full}


def glob_files(roots, pattern, path=".", **_):
    base = resolve(path, roots)
    pat = pattern.replace("\\", "/").lstrip("./")
    # fnmatch's * already crosses folders, so "**/" just means "anywhere" — also try without it.
    pats = {pat, pat.replace("**/", ""), pat.replace("**", "*")}
    hits = []
    for f in walk(base):
        rp = os.path.relpath(f, base).replace("\\", "/")
        if any(fnmatch.fnmatch(rp.lower(), p.lower()) for p in pats) or ("/" not in pat and fnmatch.fnmatch(os.path.basename(rp).lower(), pat.lower())):
            hits.append(rel(f, roots))
            if len(hits) >= 300:
                break
    return {"output": "\n".join(hits) + ("\n… (first 300)" if len(hits) >= 300 else "") if hits else "No files matched."}


def grep(roots, pattern, path=".", glob=None, ignore_case=True, **_):
    base = resolve(path, roots)
    try:
        rx = re.compile(pattern, re.I if ignore_case else 0)
    except re.error as e:
        raise ToolError(f"Bad regex: {e}")
    files = [base] if os.path.isfile(base) else walk(base)
    out, n = [], 0
    for f in files:
        if glob and not fnmatch.fnmatch(os.path.basename(f), glob):
            continue
        try:
            if os.path.getsize(f) > MAX_READ_BYTES or not is_text_file(f):
                continue
            text = read_text(f)
        except (OSError, ToolError):
            continue
        for i, line in enumerate(text.splitlines(), 1):
            if rx.search(line):
                out.append(f"{rel(f, roots)}:{i}: {line.strip()[:240]}")
                n += 1
                if n >= 200:
                    return {"output": "\n".join(out) + "\n… (first 200 matches)"}
    return {"output": "\n".join(out) if out else "No matches."}


def write_file(roots, path, content, **_):
    full = resolve(path, roots)
    old = read_text(full) if os.path.isfile(full) else None
    os.makedirs(os.path.dirname(full), exist_ok=True)
    with open(full, "w", encoding="utf-8", newline="") as f:
        f.write(content)
    verb = "Updated" if old is not None else "Created"
    return {"output": f"{verb} {rel(full, roots)} ({len(content.splitlines())} lines)", "path": full, "old": old, "new": content}


def edit_file(roots, path, old_string, new_string, replace_all=False, **_):
    full = resolve(path, roots)
    if not os.path.isfile(full):
        raise ToolError(f"File not found: {path}. Use write_file to create it.")
    text = read_text(full)
    # Models often send \n while the file uses \r\n — match either way.
    crlf = "\r\n" in text
    o = old_string.replace("\r\n", "\n")
    nw = new_string.replace("\r\n", "\n")
    t = text.replace("\r\n", "\n")
    count = t.count(o)
    if not o:
        raise ToolError("old_string is empty.")
    if count == 0:
        raise ToolError("old_string was not found in the file. Read the file again and copy the text exactly (including indentation).")
    if count > 1 and not replace_all:
        raise ToolError(f"old_string appears {count} times. Include more surrounding lines to make it unique, or set replace_all=true.")
    new_t = t.replace(o, nw) if replace_all else t.replace(o, nw, 1)
    new_text = new_t.replace("\n", "\r\n") if crlf else new_t
    with open(full, "w", encoding="utf-8", newline="") as f:
        f.write(new_text)
    return {"output": f"Edited {rel(full, roots)} ({count if replace_all else 1} replacement{'s' if replace_all and count > 1 else ''})",
            "path": full, "old": text, "new": new_text}


# ---- command check
# A command runs in a real shell, so the open-folders rule can't be enforced on what it does. Instead every
# command is read before it runs: one that names a place outside the open folders, deletes, or changes the
# PC always needs the user's approval, in every permission mode (Auto included) and even after
# "Allow all commands". run_command refuses such a command unless the UI says the user approved it.
_QUOTED = re.compile(r'"([^"]*)"|\'([^\']*)\'')
_ABS_PATH = re.compile(r'(?<![\w$:])(?:[A-Za-z]:(?:[\\/][^\s"\'|;&<>(){},]*|(?=[\s"\'|;&]|$))|\\\\[^\s"\'|;&<>]+)')
_DOTDOT = re.compile(r'(?:^|[\s"\'=(,])((?:\.\.(?:[\\/][^\s"\'|;&<>(){},]*)?|[^\s"\'|;&<>(){},]*[\\/]\.\.(?:[\\/][^\s"\'|;&<>(){},]*)?|\.\.)(?=[\s"\'|;&)},]|$))')
_ROOTED = re.compile(r'(?:^|[\s"\'=(,])(\\(?!\\)[^\s"\'|;&<>(){},]+|/[A-Za-z0-9_.-]+/[^\s"\'|;&<>(){},]*)')
_VAR_PATH = re.compile(r'\$env:\w+|\$HOME\b|%[A-Za-z_]+%|\[Environment\]::|\$\{env:|(?<![\w.-])~(?=[\\/]|\s|$)|GetFolderPath', re.I)
_PS_DRIVES = re.compile(r'(?<![\w-])(?:HKLM|HKCU|HKCR|HKU|HKCC|Registry|Cert|WSMan):', re.I)
_W = r'(?<![\w.\-$])'      # start of a command word
_E = r'(?![\w\-])'         # end of a command word
RISKY = [
    (_W + r'(?:Remove-Item|ri|rm|rmdir|rd|del|erase|Clear-Content|clc|Clear-RecycleBin|shred|unlink)' + _E, "deletes files or folders"),
    (r'(?:os\.remove|os\.unlink|os\.rmdir|shutil\.rmtree|\.unlink\(|\.rmdir\(|fs\.rm|fs\.unlink|rimraf|del-cli)', "deletes files or folders"),
    (_W + r'git\s+(?:reset\s+--hard|clean\b|checkout\s+(?:--\s+)?\.(?=\s|$)|restore\b|stash\s+(?:drop|clear)|branch\s+-D\b|rm\b)', "throws away work in git"),
    (_W + r'git\s+push\b', "sends commits to a remote (others can see them)"),
    (_W + r'(?:format\s+[A-Za-z]:|diskpart|cipher\s+/w|vssadmin|bcdedit|mountvol|Format-Volume|Clear-Disk|Initialize-Disk)' + _E, "changes disks or the startup setup"),
    (_W + r'(?:reg(?:\.exe)?\s+(?:add|delete|import|copy)|Remove-ItemProperty|Set-ItemProperty|New-ItemProperty|regedit)' + _E, "changes the Windows registry"),
    (_W + r'(?:shutdown|Restart-Computer|Stop-Computer|logoff)' + _E, "shuts down or restarts the PC"),
    (_W + r'(?:Stop-Process|spps|kill|taskkill|pskill|Stop-Service|Restart-Service|Set-Service|sc(?:\.exe)?\s+(?:stop|delete|config))' + _E, "stops programs or services"),
    (_W + r'(?:Set-ExecutionPolicy|Set-MpPreference|Add-MpPreference|netsh|New-NetFirewallRule|Set-NetFirewall\w*|icacls|takeown|cacls|attrib|net\s+(?:user|localgroup|share)|schtasks|Register-ScheduledTask|setx)' + _E, "changes PC settings, permissions or scheduled tasks"),
    (r'-Verb\s+RunAs|' + _W + r'(?:runas|sudo|gsudo)' + _E, "asks for administrator rights"),
    (_W + r'(?:winget|choco|scoop)\s+(?:install|uninstall|upgrade)|' + _W + r'(?:Install-Module|Install-Package|Uninstall-Package)' + _E + r'|npm\s+(?:i|install|uninstall|rm)\s+(?:[^|;&]*\s)?(?:-g|--global)\b|pip\s+uninstall', "installs or removes software for the whole PC"),
    (_W + r'(?:iex|Invoke-Expression)' + _E + r'|\|\s*(?:sh|bash|python|node|pwsh|powershell)(?:\s|$)|DownloadString|-EncodedCommand|(?<![\w-])-enc\s', "runs code it downloads or hides"),
]


def check_command(roots, command, cwd=None, **_):
    """Reasons this command needs the user's approval ([] = none). Also offered to the UI as a tool."""
    command = str(command or "")
    reasons = []
    try:
        base = resolve(cwd or ".", roots)
    except ToolError:
        return {"reasons": ["runs in a folder outside the open folders"]}

    def outside(p):
        p = p.strip().strip("\"'").rstrip(",;")
        if not p:
            return
        try:
            resolve(p, roots, cwd=base)
        except ToolError:
            if f"reaches outside the open folders ({p})" not in reasons:
                reasons.append(f"reaches outside the open folders ({p})")

    texts = [command] + [a or b for a, b in _QUOTED.findall(command)]
    for t in texts:
        for m in _ABS_PATH.finditer(t):
            outside(m.group(0))
        for m in _DOTDOT.finditer(t):
            outside(m.group(1))
        for m in _ROOTED.finditer(t):
            outside(m.group(1))
    for a, b in _QUOTED.findall(command):          # a quoted path with spaces, e.g. "C:\Program Files\x"
        q = a or b
        if re.match(r'^(?:[A-Za-z]:[\\/]|\\\\)', q):
            outside(q)
    if _VAR_PATH.search(command):
        reasons.append("uses a path from a variable such as $env: or ~, which can point outside the open folders")
    if _PS_DRIVES.search(command):
        reasons.append("reaches the registry or certificate store")
    for rx, why in RISKY:
        if re.search(rx, command, re.I) and why not in reasons:
            reasons.append(why)
    return {"reasons": reasons, "output": "; ".join(reasons) or "No approval needed."}


def run_command(roots, command, cwd=None, timeout=120, approved=False, **_):
    workdir = resolve(cwd or ".", roots)
    if not os.path.isdir(workdir):
        raise ToolError(f"Not a folder: {cwd}")
    if not approved:
        why = check_command(roots, command, cwd)["reasons"]
        if why:
            raise ToolError("This command needs the user's approval first, because it " + "; it ".join(why) + ".")
    timeout = max(5, min(int(timeout or 120), 900))
    if sys.platform == "win32":
        args = ["powershell.exe", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command",
                "[Console]::OutputEncoding=[Text.Encoding]::UTF8; " + command]
        flags = subprocess.CREATE_NEW_PROCESS_GROUP | subprocess.CREATE_NO_WINDOW
    else:
        args, flags = ["bash", "-lc", command], 0
    p = subprocess.Popen(args, cwd=workdir, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                         creationflags=flags)
    try:
        out, _ = p.communicate(timeout=timeout)
        code = p.returncode
        timed_out = False
    except subprocess.TimeoutExpired:
        if sys.platform == "win32":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(p.pid)], capture_output=True)
        else:
            p.kill()
        out, _ = p.communicate()
        code, timed_out = -1, True
    text = out.decode("utf-8", errors="replace").replace("\r\n", "\n")
    head = f"$ {command}\n(cwd: {workdir})\n"
    tail = f"\n[timed out after {timeout}s — process killed]" if timed_out else f"\n[exit code {code}]"
    return {"output": _trunc(head + (text or "(no output)") + tail), "exit_code": code}


def revert(roots, path, content=None, **_):
    """UI-only: restore a file's earlier content, or delete a file the agent created."""
    full = resolve(path, roots)
    if content is None:
        if os.path.isfile(full):
            recycle.to_recycle_bin(full)
        return {"output": f"Moved {rel(full, roots)} to the Recycle Bin"}
    with open(full, "w", encoding="utf-8", newline="") as f:
        f.write(content)
    return {"output": f"Restored {rel(full, roots)}"}


TOOLS = {
    "list_dir": list_dir, "read_file": read_file, "glob": glob_files, "grep": grep,
    "write_file": write_file, "edit_file": edit_file, "run_command": run_command, "check_command": check_command,
    # UI helpers (not offered to the model)
    "tree": tree_entries, "raw_file": raw_file, "revert": revert,
}


def call(name, args, roots):
    fn = TOOLS.get(name)
    if not fn:
        raise ToolError(f"Unknown tool: {name}")
    if not isinstance(args, dict):
        raise ToolError("Tool arguments must be an object.")
    try:
        return fn(roots, **args)
    except TypeError as e:
        raise ToolError(f"Bad arguments for {name}: {e}")
    except PermissionError as e:
        raise ToolError(f"Permission denied: {e.filename or e}")
    except FileNotFoundError as e:
        raise ToolError(f"Not found: {e.filename or e}")
    except OSError as e:
        raise ToolError(f"{e.strerror or e}")


def pick_folder():
    """Open the native folder picker (runs in its own process so Tk has a main thread)."""
    code = ("import tkinter as t, tkinter.filedialog as f; r=t.Tk(); r.withdraw(); r.attributes('-topmost', True); "
            "print(f.askdirectory(title='Open folder in Lumi') or '')")
    p = subprocess.run([sys.executable, "-c", code], capture_output=True, text=True, timeout=600)
    path = p.stdout.strip()
    return os.path.normpath(path) if path else ""
