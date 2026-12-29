/** Experimental native component placement (ComfyUI e3bee7ff).
 * This is not tensor/layer parallelism and does not pool GPU memory. Restrict changes to explicitly audited graphs.
 * Placement nodes must go before every consumer of the loader output (including LoRA / sampling model patches).
 */
import type { ApiNode, ApiWorkflow, App } from "./registry.ts";
import type { Variant } from "./variants.ts";

export type GpuMode = "single" | "dual-placement";
type Placement = {
  loader: string;
  loaderClass: "UNETLoader" | "CLIPLoader" | "VAELoader";
  select: "SelectModelDevice" | "SelectCLIPDevice" | "SelectVAEDevice";
  socket: "model" | "clip" | "vae";
  device: "gpu:0" | "gpu:1" | "cpu";
};
type Profile = {
  variants: Variant[];
  placements: Placement[];
  notes: string;
  testedVariants?: Variant[];
};

const model = (loader: string, device: "gpu:0" | "gpu:1"): Placement =>
  ({ loader, loaderClass: "UNETLoader", select: "SelectModelDevice", socket: "model", device });
const clip = (loader: string, device: "gpu:0" | "gpu:1" | "cpu"): Placement =>
  ({ loader, loaderClass: "CLIPLoader", select: "SelectCLIPDevice", socket: "clip", device });
const vae = (loader: string, device: "gpu:0" | "gpu:1"): Placement =>
  ({ loader, loaderClass: "VAELoader", select: "SelectVAEDevice", socket: "vae", device });

const PROFILES: Readonly<Record<string, Profile>> = {
  "z-image": {
    variants: ["full", "lite"],
    placements: [model("57:28", "gpu:0"), clip("57:30", "gpu:1"), vae("57:29", "gpu:1")],
    notes: "Denoiser on GPU 0; text encoder and VAE on GPU 1. Z-image lite generated at 768×768, 4 steps on 2 × RTX 5060 Ti; full and larger inputs unverified.",
    testedVariants: ["lite"],
  },
  "styles": {
    variants: ["lite", "full"],
    placements: [model("30:10", "gpu:0"), clip("30:11", "gpu:1"), vae("30:12", "gpu:1")],
    notes: "Denoiser/LoRA on GPU 0; 5.24 GB text encoder and VAE on GPU 1. Lite recommended first; full denoiser is 13.49 GB before LoRA and activations.",
  },
  "camera-moves": {
    testedVariants: ["lite"],
    variants: ["lite"],
    placements: [model("92", "gpu:0"), model("95", "gpu:1"), clip("96", "cpu"), vae("91", "gpu:0")],
    notes: "Lite only: Wan high/low denoisers (9.06 GB each before LoRA and activations) on separate GPUs, text encoder on CPU, VAE on GPU 0. Generated 480×480, 49 frames with two GPUs; larger settings unverified. CPU text encode and phased residency/offload possible.",
  },
};

export function parseGpuMode(raw: string | undefined): GpuMode {
  if (raw === undefined || raw === "" || raw === "single") return "single";
  if (raw === "dual-placement") return raw;
  throw new Error("FREEFIELD_GPU_MODE must be single or dual-placement");
}

export function profileFor(id: string, variant: Variant): Profile | undefined {
  const profile = Object.hasOwn(PROFILES, id) ? PROFILES[id] : undefined;
  return profile?.variants.includes(variant) ? profile : undefined;
}

/** Never relabel the aggregate capacity as a single-GPU tier. */
export function placementInfo(id: string, mode: GpuMode) {
  const profile = Object.hasOwn(PROFILES, id) ? PROFILES[id] : undefined;
  return profile && mode === "dual-placement" ? {
    mode,
    variants: profile.variants,
    notes: profile.notes,
    tested_variants: profile.testedVariants ?? [],
    pooled_vram: false,
  } : null;
}

type Device = { type?: string; index?: number; vram_total?: number; vram_free?: number };
export type DeviceStatus = { comfyui?: { devices?: Device[] } };

export function requireDualCuda(status: DeviceStatus) {
  const devices = status.comfyui?.devices;
  if (!Array.isArray(devices)) throw new Error("Cannot verify dual CUDA devices from the Freefield gateway.");
  for (const i of [0, 1]) {
    const d = devices.find((candidate) => candidate.type === "cuda" && candidate.index === i);
    if (!d || typeof d.vram_total !== "number" || !Number.isFinite(d.vram_total) || d.vram_total < 14 * 2 ** 30) {
      throw new Error("Dual placement needs CUDA devices 0 and 1, each with at least 14 GiB total VRAM.");
    }
  }
}

function isLoaderLink(value: unknown, loader: string): value is [string, 0] {
  return Array.isArray(value) && value.length === 2 && value[0] === loader && value[1] === 0;
}

/** Clone and rewrite before SDK applies user values/model variants. Existing app bindings/outputs stay valid.
 * Fail closed on graph drift, rather than silently dropping a requested GPU.
 */
export function rewriteForDualPlacement(app: App, variant: Variant): ApiWorkflow {
  const profile = profileFor(app.id, variant);
  if (!profile || !app.graph) throw new Error(`${app.id} (${variant}): no audited dual-placement graph`);
  const graph = structuredClone(app.graph);
  for (const p of profile.placements) {
    if (graph[p.loader]?.class_type !== p.loaderClass) {
      throw new Error(`${app.id}: expected ${p.loaderClass} at node ${p.loader}; placement profile needs review`);
    }
    const selectId = `ff_dual_${p.loader.replace(/[^a-zA-Z0-9_]/g, "_")}`;
    if (Object.hasOwn(graph, selectId)) throw new Error(`${app.id}: placement ID collision ${selectId}`);
    let replaced = 0;
    for (const node of Object.values(graph)) for (const [field, value] of Object.entries(node.inputs)) {
      if (isLoaderLink(value, p.loader)) {
        node.inputs[field] = [selectId, 0];
        replaced++;
      }
    }
    if (!replaced) throw new Error(`${app.id}: loader ${p.loader} has no consumers; placement profile needs review`);
    const selector: ApiNode = {
      class_type: p.select,
      inputs: { [p.socket]: [p.loader, 0], device: p.device },
      _meta: { title: `Freefield ${p.device}: ${p.socket}` },
    };
    graph[selectId] = selector;
  }
  return graph;
}
