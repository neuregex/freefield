"""Stream a direct model download to disk and verify it before publishing."""
from __future__ import annotations

import hashlib
import tempfile
import urllib.request
from pathlib import Path


def download_url(model: dict, staging: Path) -> Path:
    staging.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256()
    path = None
    try:
        request = urllib.request.Request(
            model["url"],
            headers={"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36"},
        )
        with urllib.request.urlopen(request, timeout=60) as response, \
                tempfile.NamedTemporaryFile(dir=staging, delete=False) as target:
            path = Path(target.name)
            for block in iter(lambda: response.read(1024 * 1024), b""):
                digest.update(block)
                target.write(block)
            if target.tell() == 0:
                raise ValueError("Empty model download")
            length = response.headers.get("Content-Length")
            if length is not None and target.tell() != int(length):
                raise ValueError("Truncated model download")
        expected = model.get("sha256")
        if expected and digest.hexdigest() != expected.lower():
            raise ValueError(f"SHA-256 mismatch for {model['file']}")
        return path
    except BaseException:
        if path is not None:
            path.unlink(missing_ok=True)
        raise
