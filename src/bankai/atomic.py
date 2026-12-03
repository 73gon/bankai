"""Files written whole or not at all: to a temporary file beside them, then moved over them.

Every state store in bankai wrote its file this way with its own four lines (38 copies, Dec 2026). The
temporary file is named per process and thread: two threads of one process writing the same store took each
other's temporary file away mid-write ("heartbeat not written: [Errno 2]", Nov 2026).
"""

from __future__ import annotations

import json
import os
import threading
from pathlib import Path
from typing import Any


def write_text(path: Path, text: str) -> None:
    """``text`` as ``path``'s whole content, its folder made when missing."""
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(f".{os.getpid()}.{threading.get_ident()}.tmp")
    tmp.write_text(text, encoding="utf-8")
    tmp.replace(path)


def write_json(path: Path, data: Any, **dumps: Any) -> None:
    """``data`` as JSON, ``dumps`` passed to :func:`json.dumps` as each store always wrote it."""
    write_text(path, json.dumps(data, **dumps))
