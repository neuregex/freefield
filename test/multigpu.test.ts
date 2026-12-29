import { test } from "node:test";
import assert from "node:assert/strict";
import { loadRegistry, type ApiWorkflow } from "../server/registry.ts";
import { placementInfo, parseGpuMode, profileFor, rewriteForDualPlacement, requireDualCuda } from "../server/multigpu.ts";
import { Runner } from "../server/runner.ts";

const { apps } = loadRegistry();
const byId = (id: string) => apps.find((a) => a.id === id)!;
const total = 16 * 2 ** 30;
const cuda0 = { type: "cuda", index: 0, vram_total: total };
const cuda1 = { type: "cuda", index: 1, vram_total: total };

test("single GPU is the default; explicit unknown modes are rejected", () => {
  assert.equal(parseGpuMode(undefined), "single");
  assert.equal(parseGpuMode("single"), "single");
  assert.throws(() => parseGpuMode("32GB"), /FREEFIELD_GPU_MODE/);
  assert.equal(placementInfo("styles", "single"), null);
  assert.equal(placementInfo("styles", "dual-placement")?.pooled_vram, false);
  assert.deepEqual(placementInfo("styles", "dual-placement")?.tested_variants, []);
  assert.deepEqual(placementInfo("z-image", "dual-placement")?.tested_variants, ["lite"]);
  assert.deepEqual(placementInfo("camera-moves", "dual-placement")?.tested_variants, ["lite"]);
});

test("camera-moves restricts dual placement to lite; unaudited apps unchanged", () => {
  assert.equal(profileFor("camera-moves", "full"), undefined);
  assert.ok(profileFor("camera-moves", "lite"));
  assert.equal(profileFor("video", "full"), undefined);
  assert.equal(profileFor("toString", "full"), undefined);
});

test("z-image graph uses native selectors, preserves loader and bindings, original untouched", () => {
  const app = byId("z-image");
  const original = JSON.stringify(app.graph);
  const g = rewriteForDualPlacement(app, "full");
  assert.deepEqual(g.ff_dual_57_28.inputs, { model: ["57:28", 0], device: "gpu:0" });
  assert.equal(g.ff_dual_57_28.class_type, "SelectModelDevice");
  assert.deepEqual(g["57:11"].inputs.model, ["ff_dual_57_28", 0]);
  assert.deepEqual(g["57:27"].inputs.clip, ["ff_dual_57_30", 0]);
  assert.deepEqual(g.ff_dual_57_30.inputs, { clip: ["57:30", 0], device: "gpu:1" });
  assert.deepEqual(g["57:8"].inputs.vae, ["ff_dual_57_29", 0]);
  assert.equal(g["57:28"].inputs.unet_name, app.graph!["57:28"].inputs.unet_name);
  assert.deepEqual(g["9"], app.graph!["9"]);
  for (const binding of app.inputs.flatMap((i) => i.bind ?? [])) assert.ok(binding.field in g[binding.node].inputs);
  assert.equal(JSON.stringify(app.graph), original);
});

test("camera movement lite: separate high/low denoisers before LoRA and CPU text encoder", () => {
  const g = rewriteForDualPlacement(byId("camera-moves"), "lite");
  assert.deepEqual(g["ff_dual_92"].inputs, { model: ["92", 0], device: "gpu:0" });
  assert.deepEqual(g["ff_dual_95"].inputs, { model: ["95", 0], device: "gpu:1" });
  assert.deepEqual(g["ff_lora_high"].inputs.model, ["ff_dual_92", 0]);
  assert.deepEqual(g["ff_lora_low"].inputs.model, ["ff_dual_95", 0]);
  assert.deepEqual(g["ff_dual_96"].inputs, { clip: ["96", 0], device: "cpu" });
  assert.deepEqual(g["99"].inputs.clip, ["ff_dual_96", 0]);
  assert.deepEqual(g["103"].inputs.latent_image, ["102", 0], "the same workflow sends high-noise output to low-noise sampler");
  assert.throws(() => rewriteForDualPlacement(byId("camera-moves"), "full"), /no audited/);
});

test("styles routes the unpatched bypass and LoRA to GPU0, both CLIP consumers to GPU1", () => {
  const g = rewriteForDualPlacement(byId("styles"), "full");
  assert.deepEqual(g["30:22"].inputs.on_false, ["ff_dual_30_10", 0]);
  assert.deepEqual(g["30:15"].inputs.model, ["ff_dual_30_10", 0]);
  assert.deepEqual(g["30:6"].inputs.clip, ["ff_dual_30_11", 0]);
  assert.deepEqual(g["30:16"].inputs.clip, ["ff_dual_30_11", 0]);
});

test("unexpected loader class or ID collision fails instead of silently assigning a different graph", () => {
  const app = structuredClone(byId("z-image"));
  app.graph!["57:28"].class_type = "SomethingElse";
  assert.throws(() => rewriteForDualPlacement(app, "lite"), /expected UNETLoader/);
  const colliding = structuredClone(byId("z-image"));
  colliding.graph!.ff_dual_57_28 = { class_type: "Unknown", inputs: {} };
  assert.throws(() => rewriteForDualPlacement(colliding, "lite"), /collision/);
});

test("dual preflight rejects one GPU, two reports of the same index, CPU and small cards", () => {
  requireDualCuda({ comfyui: { devices: [cuda1, cuda0] } });
  for (const devices of [[cuda0], [cuda0, cuda0], [cuda0, { ...cuda1, type: "cpu" }], [cuda0, { ...cuda1, vram_total: 8 * 2 ** 30 }]]) {
    assert.throws(() => requireDualCuda({ comfyui: { devices } }), /needs CUDA devices/);
  }
  assert.throws(() => requireDualCuda({}), /Cannot verify/);
});

function backend(devices: typeof cuda0[]) {
  const paths: string[] = [];
  let sent: ApiWorkflow | undefined;
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    paths.push(url.pathname);
    if (url.pathname === "/freefield/status") return Response.json({ comfyui: { devices } });
    if (url.pathname === "/freefield/prepare") return Response.json({ freed: false });
    if (url.pathname === "/api/v2/jobs") {
      const body = input instanceof Request ? await input.clone().json() : JSON.parse(String(init?.body));
      sent = body.workflow;
      return Response.json({ id: "sample-id", status: "queued" }, { status: 201 });
    }
    throw new Error(`unexpected test request: ${url.pathname}`);
  }) as typeof fetch;
  return { paths, fetcher, graph: () => sent };
}

test("actual Runner SDK submission preflights both devices and sends the transformed lite graph", async () => {
  const api = backend([cuda0, cuda1]);
  const r = new Runner({ baseUrl: "http://backend.test", token: "t", fetch: api.fetcher, gpuMode: "dual-placement" });
  const result = await r.submit(byId("z-image"), { prompt: "a red apple", seed: 33 }, undefined, "lite");
  assert.equal(result.id, "sample-id");
  assert.deepEqual(api.paths, ["/freefield/status", "/freefield/prepare", "/api/v2/jobs"]);
  const graph = api.graph()!;
  assert.equal(graph["ff_dual_57_30"].inputs.device, "gpu:1");
  assert.match(String(graph["57:28"].inputs.unet_name), /nvfp4/);
  assert.equal(graph["57:3"].inputs.seed, 33);
});

test("actual Runner refuses supported dual-mode app before prepare or submit if second card missing", async () => {
  const api = backend([cuda0]);
  const r = new Runner({ baseUrl: "http://backend.test", token: "t", fetch: api.fetcher, gpuMode: "dual-placement" });
  await assert.rejects(r.submit(byId("z-image"), { prompt: "apple" }), /needs CUDA devices/);
  assert.deepEqual(api.paths, ["/freefield/status"]);
});

test("single mode does not request status or insert selector nodes", async () => {
  const api = backend([cuda0]);
  const r = new Runner({ baseUrl: "http://backend.test", token: "t", fetch: api.fetcher, gpuMode: "single" });
  await r.submit(byId("z-image"), { prompt: "apple" });
  assert.deepEqual(api.paths, ["/freefield/prepare", "/api/v2/jobs"]);
  assert.ok(!Object.keys(api.graph()!).some((id) => id.startsWith("ff_dual_")));
});
