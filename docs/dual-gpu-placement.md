# Experimental dual-GPU component placement

Default operation is unchanged. Set `FREEFIELD_GPU_MODE=dual-placement` on the studio process (or CLI environment) to opt in. Make CUDA devices 0 and 1 available to the backend; the preflight requires at least 14 GiB on each and verifies both via the gateway status. A Docker instance needs both devices passed through, e.g. `--gpus all`; keep other workloads off those cards while benchmarking. Run only one job at a time (`FREEFIELD_MAX_ACTIVE=1` for the studio). Download the corresponding existing model packs normally.

This uses native ComfyUI device selector nodes from the pinned revision e3bee7ff, inserted before the consumers of selected model loaders. It does not partition an individual tensor, distribute a single denoiser's layers, or create a pooled memory allocator. An individual model must still fit its assigned device with room for activations; CPU offload and model movement may occur. The UI reports each card separately.

| Workflow | Placement | Verification |
|---|---|---|
| Z-image Lite | denoiser GPU0; text encoder and VAE GPU1 | 768×768, 4 steps |
| Camera Moves Lite | high denoiser GPU0, low denoiser GPU1, text encoder CPU, VAE GPU0 | 480×480, 49 frames, 4-step fast preset |
| Z-image Full | same component mapping | graph checked only, runtime unverified |
| Styles Lite/Full | denoiser GPU0; text encoder and VAE GPU1 | graph checked only, runtime unverified |

Unlisted workflows/variants retain the normal execution path. Graph changes require profile review; preflight failures do not silently fall back for a configured profile.

## Measured on 2× RTX 5060 Ti 16 GB

One cold local studio job for each test, sampling NVIDIA GPU memory/utilization at approximately 100 ms. These are exploratory measurements, not statistically significant performance benchmarks.

* Z-image Lite seed 12345, 768×768, 4 steps, same synthetic teapot prompt: baseline single GPU 5.16 s client elapsed; dual 5.02 s; both produced valid PNGs, and two repeated dual runs produced identical PNG bytes. Single-versus-dual byte equality was not observed. Dual observed GPU0 5,111 MiB/99%, GPU1 2,049 MiB/86%; single-card baseline 8,443 MiB.
* Camera Moves Lite from that image, Zoom In, 480×480, 49 frames, fast preset: 65.6 s studio, silent 3.06 s H.264 output. Individual peaks GPU0 12,735 MiB, GPU1 12,545 MiB, both reached 100%. Highest sampled simultaneous pair: 9,215 + 12,545 = 21,760 MiB (21.25 GiB). No single-card comparison for this workflow.

The simultaneous allocation demonstrates use of both devices within one workflow, beyond one card's capacity in aggregate. It does not imply support for arbitrary models exceeding 16 GB, universal acceleration, or an exact 32 GB memory pool.

## Verification

Run `npm run typecheck`, `npm run validate`, and `npm test`. Graph tests cover selected loader consumers, explicit device checks, variants and unchanged inputs/outputs. The local mock gateway HTTP test checks the actual studio submission path without requiring a GPU.
