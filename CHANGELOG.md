# Changelog

All notable changes to Freefield are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [1.1] - 2026-12-21

Everything merged into `main` since the `v1.0` tag (27 Oct 2026 to 10 Dec 2026, 21 commits). The 120 apps are the
same; this release is about running them on more machines.

### Added

- One-click templates for RunPod and Vast.ai, and one Docker image with the backend and the studio that runs on any
  Docker host with an NVIDIA GPU. The default packs (64 apps, 22.9 GB) download while the studio is already open
  (#10, #13).
- Freefield on your own PC in one line: `start.ps1` for Windows (#16, #18) and `start.sh` for Linux (#25). They check
  the GPU, the driver (CUDA 13) and Docker, open the studio while the models download, warn when Docker keeps its data
  on a hard disk, and support `stop`, `logs` and `uninstall`. Windows also gets a desktop icon.
- Models panel in the studio: it says why an app is waiting (a missing Hugging Face token or a license not accepted
  yet), takes the token with no restart, and downloads more packs (#15, #16).
- "My GPU" and lite versions: pick your card (or let the studio read it), see what fits on it, and run quantized copies
  of the same models (`nvfp4`, `mxfp8`, `w6a8`, `w4a8`, `fp4 mixed`) loaded by ComfyUI's own loader nodes. 107 apps get
  a lite version, each pack has a `-lite` pack, and the VRAM map covers cards from 8 to 80 GB (#20).
- Russian UI and app catalog, next to English and Spanish (#1, by AlexMihaa).
- Community and Sponsors sections in the README, with the Discord link (#13, #22, #23, #24).

### Changed

- Top-bar menus stay open while the pointer moves to the panel, even diagonally (#17).
- The hosted demo gets 2 GB of memory.
- `music`: MiniMax Music 3 is listed under the MiniMax-Music3 Community License.

### Fixed

- RunPod: job and output links use the pod's public URL, so a studio or CLI outside the pod can open them (#26, by
  Kayvan Sylvan).
- Windows: model downloads keep running while the Models panel polls (#30, by Injae).
- Download errors name the actual cause: 401 for a missing or invalid token, 403 for a license not accepted; a pasted
  token loses its stray space or newline (#15).
- On your own machine the pod log says "this computer" and gives the `127.0.0.1` link (#14); model paths are no
  longer listed twice in the log (#15).
- `local_backend` finds `comfy-api-proxy` in a virtualenv that is not activated, and stops all three processes on
  SIGTERM.
- Docs: `FREEFIELD_BACKEND_NAME` added to the own-studio `.env` and the pod log (#34, by Wandré andrade).

### Security

- Hosted demo: each visitor sees only their own runs. Writes from other sites are refused, hosted or not, and so are
  unknown `Host` headers on a loopback server (DNS rebinding). Before this, any web page could start GPU runs on a
  local server through the visitor's browser. The gateway's private-address check no longer mistakes public
  `172.200-255.x` addresses for private ones (#8, by emilemourguans-sketch).

## [1.0] - 2026-10-27

The `#OpenSourceHiggsfield` submission: Higgsfield's creative apps rebuilt on ComfyUI, every model open weights, with
no API or partner nodes.

### Added

- 120 apps, each one a folder in `apps/` with an `app.json` manifest and a ComfyUI workflow in API format: 70 image,
  45 video, 2 audio and 3 utility apps. 119 are ready and `moss-image` is a draft. Of the ready ones, 39 have a
  workflow of their own, 5 are IC-LoRA apps (`genjutsu`, `reframe`, `sdr-hdr`, `mixed-media`, `dub`), plus `morph`,
  72 template apps (a fixed prompt over one of those pipelines) and 2 model-free smoke apps.
- Highlights: Create Image on FLUX 3 Image Klein with an optional prompt upsampler, Cinema Studio (image and video),
  an AI Influencer builder with a photo mode, Inpaint with a brush, Photodump, Moodboard, Soul ID-style characters
  from one or three photos with no training, Face Swap, Transformations (`morph`, 15), Effects (24 effect LoRAs on
  Wan 2.1), Mixed Media (16 looks), Dub, Relight, Recast, Reshoot, Music and SFX.
- A web studio laid out like Higgsfield's: Explore, Image, Video and Audio menus with every app and the open models
  behind them, forms drawn from each `app.json`, "Load this example", a Library with progress, and a How it works tab
  with every model, its size and license, and the VRAM per phase. English and Spanish UI.
- Runs on Modal (the backend scales to zero when idle), on your own ComfyUI without Modal, or as a hosted demo on
  Modal behind a passcode with a run cap.
- `tools/import_workflow.py`: draft a new app from any ComfyUI workflow.
- The LoRA lab: fixed-seed cases, an unattended queue and runs that wait for review before publishing. 48 GPU runs on
  Modal (L40S and H100, 20 to 26 Oct), 710 of 733 cases ok. Every example in the studio comes from one of them, with
  its time and peak VRAM; the run log is in `docs/lab-runs.md` and a VRAM map in `docs/vram-map.md`.
- CI on every push: manifest validator, tests, type check, generated packs and VRAM map, and a CPU-only ComfyUI that
  accepts every workflow and lab prompt.
- MIT license.

[1.1]: https://github.com/neuregex/freefield/compare/v1.0...v1.1
[1.0]: https://github.com/neuregex/freefield/releases/tag/v1.0
