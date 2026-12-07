"""
Deleting things the user made (images, training images, projects, LoRAs, Code sessions) sends them to the
Windows Recycle Bin instead of erasing them, so a mistake can be undone from the Recycle Bin.

Windows decides what happens to something too big for the Recycle Bin: it shows its own warning
("permanently delete?") instead of erasing it silently. On other systems, files go to data/trash.
"""

import os
import shutil
import sys
import time

APP_DIR = os.path.dirname(os.path.abspath(__file__))
FALLBACK_DIR = os.path.join(APP_DIR, "data", "trash")


def _windows(path):
    import ctypes
    from ctypes import wintypes

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", wintypes.LPCWSTR),
                    ("pTo", wintypes.LPCWSTR), ("fFlags", ctypes.c_uint16), ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]

    FO_DELETE = 3
    FOF_SILENT, FOF_NOCONFIRMATION, FOF_ALLOWUNDO, FOF_NOERRORUI, FOF_WANTNUKEWARNING = 0x4, 0x10, 0x40, 0x400, 0x4000
    op = SHFILEOPSTRUCTW(wFunc=FO_DELETE, pFrom=os.path.abspath(path) + "\0",   # the API wants a double-null ending
                         fFlags=FOF_SILENT | FOF_NOCONFIRMATION | FOF_ALLOWUNDO | FOF_NOERRORUI | FOF_WANTNUKEWARNING)
    rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    if rc or op.fAnyOperationsAborted:
        raise OSError(f"couldn't move it to the Recycle Bin (code {rc}); it may be open in another program")


def to_recycle_bin(path):
    """Move a file or folder to the Recycle Bin. A path that is already gone is fine."""
    if not os.path.lexists(path):
        return
    if sys.platform == "win32":
        _windows(path)
        if os.path.lexists(path):
            raise OSError("couldn't move it to the Recycle Bin; it may be open in another program")
        return
    dest = os.path.join(FALLBACK_DIR, f"{time.strftime('%Y-%m-%d_%H-%M-%S')}_{os.path.basename(path.rstrip('/'))}")
    n = 1
    while os.path.exists(dest):
        n += 1
        dest = f"{dest}_{n}"
    os.makedirs(FALLBACK_DIR, exist_ok=True)
    shutil.move(path, dest)
