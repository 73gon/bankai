"""HTTP clients that share one TLS setup.

A new httpx client reads and parses every root certificate anew: about 100 ms of CPU, and bankai-web made
nearly one client a second (Dec 2026). The certificates are read once here and every client takes them. A client
is otherwise as before: made where it is used, closed there. Make one with these, not with httpx directly.
"""

from __future__ import annotations

import functools
import ssl
from typing import Any

import httpx


@functools.lru_cache(maxsize=1)
def tls() -> ssl.SSLContext:
    return httpx.create_ssl_context()


def async_client(**options: Any) -> httpx.AsyncClient:
    options.setdefault("verify", tls())
    return httpx.AsyncClient(**options)


def client(**options: Any) -> httpx.Client:
    options.setdefault("verify", tls())
    return httpx.Client(**options)


__all__ = ["async_client", "client", "tls"]
