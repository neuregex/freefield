"""Pieces shared by the backend (infra/modal_app.py) and the LoRA lab (lab/lab_modal.py).

The image pins the exact ComfyUI commit the workflows in apps/ were validated against,
and installs every custom node pack the manifests declare. Model weights never go into
the image: they live in the "freefield-models" volume and are fetched per pack.
"""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.request
from pathlib import Path

import modal
from infra.model_download import download_url

from infra.modal_profile import enforce as _enforce_profile

ROOT = Path(__file__).resolve().parent.parent
if modal.is_local():   # on your machine, before modal run/deploy creates anything; never inside containers
    _enforce_profile(ROOT)
COMFYUI_COMMIT = "4fcb66254e833ef1f22a81f8bcdd033b57579618"   # ComfyUI 0.46.4
COMFY_API_PROXY = "comfy-api-proxy==0.1.6"
COMFY_DIR = "/comfyui"
MODELS_DIR = "/models"
MODEL_DIRS = ["diffusion_models", "text_encoders", "vae", "vae_approx", "loras", "checkpoints", "clip_vision",
              "latent_upscale_models", "upscale_models", "model_patches", "geometry_estimation",
              "background_removal", "frame_interpolation", "audio_encoders", "embeddings", "detection"]

models_volume = modal.Volume.from_name("freefield-models", create_if_missing=True)
lab_volume = modal.Volume.from_name("freefield-lab", create_if_missing=True)
hf_secret = modal.Secret.from_name("huggingface")        # HF_TOKEN, for gated repos (LTX-2.5, FLUX 3 Klein)
freefield_secret = modal.Secret.from_name("freefield")   # FREEFIELD_TOKEN, the gateway's bearer token


def custom_nodes() -> dict[str, str]:
    """repo URL → commit, from every packs/*.json (run tools/catalog.py packs first)."""
    out: dict[str, str] = {}
    for f in sorted((ROOT / "packs").glob("*.json")):
        if f.name == "index.json":
            continue
        for c in json.loads(f.read_text(encoding="utf-8")).get("custom_nodes", []):
            out[c["repo"]] = c["commit"]
    return out


def extra_model_paths() -> str:
    lines = ["freefield:", f"  base_path: {MODELS_DIR}"] + [f"  {d}: {d}" for d in MODEL_DIRS]
    return "\n".join(lines) + "\n"


def build_image() -> modal.Image:
    img = (
        modal.Image.debian_slim(python_version="3.12")
        .apt_install("git", "ffmpeg", "libgl1", "libglib2.0-0")
        .run_commands(
            f"git clone https://github.com/Comfy-Org/ComfyUI.git {COMFY_DIR}",
            f"cd {COMFY_DIR} && git checkout {COMFYUI_COMMIT}",
            f"pip install -r {COMFY_DIR}/requirements.txt torchaudio",
        )
        .pip_install(COMFY_API_PROXY, "aiohttp", "huggingface_hub[hf-xet]")   # hf-xet: fast downloads (hf_transfer is gone in hub 1.x)
    )
    for repo, commit in custom_nodes().items():
        name = repo.rstrip("/").rsplit("/", 1)[-1]
        target = f"{COMFY_DIR}/custom_nodes/{name}"
        img = img.run_commands(
            f"git clone {repo} {target} && cd {target} && git checkout {commit}",
            f"if [ -f {target}/requirements.txt ]; then pip install -r {target}/requirements.txt; fi",
        )
    yaml = extra_model_paths().replace("\n", "\\n")
    img = img.run_commands(f"printf '{yaml}' > {COMFY_DIR}/extra_model_paths.yaml")
    # code last, so editing it does not rebuild the layers above
    return (img.add_local_dir(ROOT / "apps", "/freefield/apps")
               .add_local_dir(ROOT / "packs", "/freefield/packs")
               .add_local_dir(ROOT / "lite", "/freefield/lite")
               .add_local_dir(ROOT / "infra", "/freefield/infra")
               .add_local_dir(ROOT / "tools", "/freefield/tools", ignore=["object_info*.json"])
               .add_local_dir(ROOT / "lab", "/freefield/lab", ignore=["results", "assets"]))


# ---------------------------------------------------------------- runtime helpers (run inside containers)
def ensure_models(models: list[dict], token: str | None = None, on_file=None) -> tuple[list[str], dict[str, str]]:
    """Download any missing model file into the volume.

    Downloads to local container NVMe (/tmp) first with direct HTTPS CDN
    (HF_HUB_DISABLE_XET=1) to avoid Modal FUSE slowdowns and Xet CAS stalls,
    then copies into /models.
    """
    os.environ["HF_HUB_DISABLE_XET"] = "1"
    from huggingface_hub import hf_hub_download

    fetched: list[str] = []
    failed: dict[str, str] = {}
    for m in models:
        name = m["file"].rsplit("/", 1)[-1]
        dest = Path(MODELS_DIR) / m["dir"] / name
        if dest.exists() and dest.stat().st_size > 0:
            print(f"  = {name}  (cached)", flush=True)
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        t0 = time.time()
        source = m.get("url") or m["repo"]
        part = None
        try:
            with tempfile.TemporaryDirectory(prefix="freefield-incoming-", dir="/tmp") as tmp:
                if "url" in m:
                    path = download_url(m, Path(tmp))
                else:
                    path = hf_hub_download(repo_id=m["repo"], filename=m["file"], local_dir=tmp,
                                           token=token or os.environ.get("HF_TOKEN"))
                t1 = time.time()
                with open(path, "rb") as src, tempfile.NamedTemporaryFile(
                    dir=dest.parent, suffix=".part", prefix=f".{dest.name}.", delete=False
                ) as dst:
                    part = Path(dst.name)
                    shutil.copyfileobj(src, dst, length=16 * 1024 * 1024)
                os.replace(part, dest)
        except Exception as e:  # gated, renamed upstream, network
            reason = f"{type(e).__name__}: {(str(e).strip().splitlines() or [''])[0][:200]}"
            failed[name] = f"{source}: {reason}"
            print(f"  ✗ {name}  {failed[name]}", flush=True)
            if "repo" in m and ("401" in reason or "403" in reason or "gated" in reason.lower()):
                print(f"    accept the license at https://huggingface.co/{m['repo']} with the account behind HF_TOKEN", flush=True)
            continue
        finally:
            if part is not None:
                part.unlink(missing_ok=True)
        if on_file is not None:
            on_file()
        fetched.append(name)
        print(f"  ↓ {name}  {m.get('gb', 0):.2f} GB  dl={t1 - t0:.0f}s  copy={time.time() - t1:.0f}s", flush=True)
    return fetched, failed


def start_comfyui(port: int = 8188, extra_args: str = "", env: dict[str, str] | None = None,
                  log_path: str | Path | None = None) -> subprocess.Popen:
    """ComfyUI on 127.0.0.1:port. env adds variables; log_path also writes its output to that file
    (the lab reads it to see what ComfyUI offloaded), while it still goes to the container's log."""
    cmd = ["python", "main.py", "--listen", "127.0.0.1", "--port", str(port), "--disable-auto-launch",
           "--extra-model-paths-config", f"{COMFY_DIR}/extra_model_paths.yaml"] + extra_args.split()
    full_env = {**os.environ, **(env or {})}
    if log_path is None:
        proc = subprocess.Popen(cmd, cwd=COMFY_DIR, env=full_env)
    else:
        import sys
        import threading
        proc = subprocess.Popen(cmd, cwd=COMFY_DIR, env=full_env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                text=True, bufsize=1, errors="replace")
        log = open(log_path, "a", encoding="utf-8")

        def tee() -> None:
            for line in proc.stdout:
                sys.stdout.write(line)
                log.write(line)
                log.flush()
        threading.Thread(target=tee, daemon=True).start()
    wait_http(f"http://127.0.0.1:{port}/system_stats", proc=proc)
    return proc


def wait_port(port: int, timeout_s: float = 60) -> None:
    import socket
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        with socket.socket() as s:
            if s.connect_ex(("127.0.0.1", port)) == 0:
                return
        time.sleep(0.5)
    raise TimeoutError(f"port {port} not open after {timeout_s:.0f}s")


def wait_http(url: str, timeout_s: float = 900, proc: subprocess.Popen | None = None) -> None:
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        if proc is not None and proc.poll() is not None:
            raise RuntimeError(f"process exited with {proc.returncode} before {url} came up")
        try:
            with urllib.request.urlopen(url, timeout=5) as r:
                if r.status == 200:
                    return
        except Exception:
            time.sleep(1)
    raise TimeoutError(f"{url} not up after {timeout_s:.0f}s")
