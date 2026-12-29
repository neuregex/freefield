import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { repoRoot, type ApiWorkflow } from "../server/registry.ts";

test("Studio /api/apps + /run sends dual-device graph to a local mock backend, not a real GPU", { timeout: 15_000 }, async () => {
  const out = await mkdtemp(join(tmpdir(), "freefield-placement-http-"));
  let submitted: ApiWorkflow | undefined;
  const src = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/freefield/status") {
      res.end(JSON.stringify({ comfyui: { devices: [0, 1].map((index) => ({
        type: "cuda", index, vram_total: 16 * 2 ** 30, vram_free: 15 * 2 ** 30,
      })) } }));
    } else if (req.url === "/freefield/prepare") res.end(JSON.stringify({ freed: false }));
    else if (req.url === "/api/v2/jobs") {
      const body: Buffer[] = [];
      for await (const chunk of req) body.push(chunk);
      submitted = JSON.parse(Buffer.concat(body).toString()).workflow;
      // This is a mock transport-boundary check, intentionally stop before job polling.
      res.statusCode = 400;
      res.end(JSON.stringify({ error: { code: "mock_stop", message: "no inference in HTTP test" } }));
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const free = createServer();
  const start = (s: typeof src) => new Promise<number>((resolve) => s.listen(0, "127.0.0.1", () => resolve((s.address() as AddressInfo).port)));
  const mockPort = await start(src);
  const studioPort = await start(free);
  await new Promise<void>((resolve) => free.close(() => resolve()));
  let child: ChildProcess | undefined;
  let stderr = "";
  try {
    child = spawn(process.execPath, [
      "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "server/server.ts",
    ], {
      cwd: repoRoot(),
      env: {
        PATH: process.env.PATH,
        HOME: out,
        PORT: String(studioPort),
        FREEFIELD_HOST: "127.0.0.1",
        FREEFIELD_OUT: out,
        FREEFIELD_GPU_MODE: "dual-placement",
        FREEFIELD_LITE: "1",
        COMFY_BASE_URL: `http://127.0.0.1:${mockPort}`,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr!.on("data", (chunk) => { stderr += chunk.toString(); });
    child.stdout!.resume();
    const base = `http://127.0.0.1:${studioPort}`;
    let catalog: any;
    for (let i = 0; i < 80; i++) {
      if (child.exitCode !== null) throw new Error(stderr || "Studio exited");
      try {
        const response = await fetch(`${base}/api/apps`, { signal: AbortSignal.timeout(2000) });
        if (response.ok) { catalog = await response.json(); break; }
      } catch { /* wait for listener */ }
      await delay(50);
    }
    assert.ok(catalog, stderr);
    const image = catalog.apps.find((a: any) => a.id === "z-image");
    assert.equal(image.gpu_placement.mode, "dual-placement");
    assert.equal(image.gpu_placement.pooled_vram, false);
    assert.deepEqual(image.gpu_placement.tested_variants, ["lite"]);
    assert.equal(catalog.apps.find((a: any) => a.id === "video").gpu_placement, null);
    const form = new FormData();
    form.set("prompt", "A red apple on a wooden table");
    form.set("seed", "123");
    const run = await fetch(`${base}/api/apps/z-image/run?variant=lite`, { method: "POST", body: form });
    assert.equal(run.status, 202, await run.text());
    for (let i = 0; !submitted && i < 80; i++) await delay(50);
    assert.ok(submitted, stderr);
    assert.equal(submitted["ff_dual_57_28"].inputs.device, "gpu:0");
    assert.equal(submitted["ff_dual_57_30"].inputs.device, "gpu:1");
    assert.equal(submitted["57:3"].inputs.seed, 123);
    assert.match(String(submitted["57:28"].inputs.unet_name), /nvfp4/);
  } finally {
    if (child && child.exitCode === null) {
      const done = new Promise((resolve) => child!.once("exit", resolve));
      child.kill("SIGTERM");
      await Promise.race([done, delay(1000)]);
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    src.closeAllConnections();
    await new Promise<void>((resolve) => src.close(() => resolve()));
    await rm(out, { recursive: true, force: true });
  }
});
