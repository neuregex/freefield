# Hybrid local + cloud ComfyUI workflows alongside Freefield

Freefield runs every app in `apps/` on 100% open weights on local 24–48 GB NVIDIA GPUs, RunPod, Vast.ai, or Modal — and this guide keeps Freefield's open-weights core completely untouched.

If you are prototyping a ComfyUI graph on a MacBook or an 8–16 GB laptop GPU before renting a 24–48 GB pod, or combining Freefield's open-weights prep/masking/upscaling passes with hosted video or 2K image models (`Vivix W1.2`, `Kling 4.5 Preview`, `HappyWan`, `MAGI-2`, `Nano Banana 3`), you can run the MIT-licensed **[`ComfyUI-aiboom`](https://github.com/tenlyra-ai/ComfyUI-aiboom)** custom node pack in your own standalone ComfyUI installation alongside Freefield.

> **Disclosure:** This companion guide is contributed by the maintainers of `ComfyUI-aiboom` and `aiboom.ai`. Nothing here runs inside Freefield or modifies `apps/` or its pinned CI custom nodes.

## When this setup helps

- **Laptop / Apple Silicon / <16 GB VRAM drafting:** Keep Freefield's lightweight open-weights workflows (and local editing/compositing) on your machine, and offload heavy multi-second video renders without waiting for a 48 GB pod to spin up.
- **Mixing open-weights passes with hosted video models:** Generate or clean up keyframes/masks with Freefield's open-weights apps, then feed the resulting frame URL into a hosted image-to-video pass (`AiboomVideoGenerate`) and pull the MP4 straight back into ComfyUI's `output/aiboom/` folder.

## Setup (separate from Freefield's pinned custom nodes)

1. Install [`ComfyUI-aiboom`](https://github.com/tenlyra-ai/ComfyUI-aiboom) into your own ComfyUI instance's `custom_nodes/` directory (do not add it to Freefield's pinned `tools/ci_comfyui.sh` environment):

   ```sh
   cd ComfyUI/custom_nodes
   git clone https://github.com/tenlyra-ai/ComfyUI-aiboom.git
   cd ComfyUI-aiboom
   pip install -r requirements.txt
   ```

2. Create a personal MCP token at [aiboom.ai](https://aiboom.ai/#mcp) (`45` one-time starter credits after verified sign-in) and export it in your shell so no credential is ever saved inside a workflow JSON or PNG metadata:

   ```sh
   export AIBOOM_MCP_TOKEN="mcp_your_personal_token_here"
   ```

   *(Alternatively save the raw token to `~/.config/aiboom/token` with `chmod 600`.)*

3. Keep every run spend-bounded:
   - Wire `AiboomQuotePrice.quote_token` into `approved_quote_token` on `AiboomImageGenerate` or `AiboomVideoGenerate`.
   - Set `max_credits` at or above the quoted credit amount (the default `0` acts as a fail-closed dry-run lock even when `approved_quote_token` is connected).
   - Failed upstream provider jobs trigger a 100% auto-refund.

## Included nodes & reference pricing

`ComfyUI-aiboom` provides four nodes:
- `AiboomCatalog` — reads live model metadata and published web USD prices directly from `https://aiboom.ai/prices.json` (no token required).
- `AiboomQuotePrice` — requests a signed server-side MCP credit quote + single-use `quote_token` before spending.
- `AiboomImageGenerate` — 28 image & 4K upscale models (e.g., Nano Banana 3, Seedream 5.5, FLUX 3.1, `image_upscale`).
- `AiboomVideoGenerate` — 29 video models (e.g., Vivix W1.2, Kling 4.5 Preview, HappyWan, MAGI-2, Seedance 2.5); saves MP4s strictly inside ComfyUI's `output/aiboom/` directory using pinned-IP TLS downloads. *(Note: Suno V6 music is available on the web studio and MCP directly rather than as a ComfyUI video/image node.)*

For budgeting against cloud GPU pod time (`docs/cloud-gpus.md`), live web reference prices at `https://aiboom.ai/prices.json` (verified `2026-12-16` — Wholesale Club prices, 60–80% cheaper than retail subscriptions, `$9/mo` Club + eternal USD wallet + 100% auto-refund; MCP executions bill in aiboom credits):

| Model | Settings | Wholesale Club web reference |
| --- | --- | ---: |
| **Vivix W1.2** | `720p` · `5s` | `$0.068` |
| **Kling 4.5 Preview** | `480p` / `1080p` · `5s` | `$0.33` / `$1.33` |
| **HappyWan (Wan 4.0)** | `480p` / `720p` / `1080p` · `5s` | `$0.34` / `$0.68` / `$1.35` |
| **MAGI-2** | `1080p` · `5s` | `$0.59` |
| **Nano Banana 3** | `2K` · `1 image` | `$0.085` |
| **Suno V6** *(web / MCP)* | `2 tracks` | `$0.081` |

When you are ready to run 100% open weights at scale, switch straight back to Freefield's RunPod/Vast.ai templates in [`docs/cloud-gpus.md`](cloud-gpus.md) or local GPU packs in [`docs/vram-map.md`](vram-map.md).
