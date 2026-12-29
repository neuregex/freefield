// Minimal HTTP API for the web UI. Node's built-in http plus the Fetch API types; no framework.
//   GET    /api/apps                         catalog (what the UI needs to draw cards and forms)
//   GET    /api/apps/:id/workflow            the app's ComfyUI workflow in API format, as a download (open it in ComfyUI)
//   POST   /api/apps/:id/run                 multipart form: one field per input id, optional "preset";
//                                            ?variant=lite runs the lite version (lite/README.md)
//                                            → 202 with the history entry; the run continues in the background
//   GET    /api/history[?app=id]             every run started here, newest first (out/history/)
//   GET    /api/history/:id                  one run, with live progress while it is going
//   GET    /api/history/:id/files/:file      its inputs and outputs (byte ranges)
//   GET    /api/history/:id/preview          the latest live preview frame, when the backend sends them
//   POST   /api/history/:id/cancel           ask the backend to stop it
//   DELETE /api/history/:id                  forget it (and its files)
//   GET    /api/gpu[?device=1]               is the backend warm? (never wakes it; device=1 adds VRAM in use, only when warm)
//   POST   /api/gpu/wake                     start the GPU container now, while you prepare inputs
//   GET    /api/jobs/:id[/outputs/:oid]      raw SDK job view (kept for scripts; off on a hosted demo)
//   GET    /api/flags                        lab examples marked "mediocre" from the UI (lab/flags.json)
//   POST   /api/flags                        JSON { key, mediocre, note? }: mark or unmark one example
// On a backend that downloads its own models (a pod, your own GPU), the Models panel (server/models.ts):
//   GET    /api/models                       what each pack lacks and why, the download running now, the token's source
//   POST   /api/models/download              JSON { packs }: download them (after the one running, if any)
//   PUT    /api/models/token                 JSON { token }: keep a Hugging Face token on the backend (https only)
//   DELETE /api/models/token                 forget it
//   GET    /api/models/licenses[?repos=a,b]  which licenses that token can already read
// On your own Windows PC (start.ps1 sets FREEFIELD_DESKTOP_ICON=1), the desktop icon (server/desktop.ts):
//   POST   /api/desktop-icon                 JSON { want }: put an icon on the desktop or not (/api/gpu has the state)
// Everything else is served from web/ when it exists (with byte ranges, so videos seek everywhere).
// Hosted (server/guard.ts): FREEFIELD_PASSCODE closes every route behind a passcode, FREEFIELD_MAX_RUNS_PER_DAY and
// FREEFIELD_MAX_ACTIVE cap the runs (429 past them), lab marks become read-only and uploads are capped at
// FREEFIELD_MAX_UPLOAD_MB, and each visitor sees only their own runs. Hosted or not, requests from other sites are
// refused (guard.ts foreign()). FREEFIELD_OUT moves out/ (history, the run count), FREEFIELD_HOST the listening address.
// web/examples/ holds one example per app, written by lab/publish.py; /api/apps carries it along.
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { loadRegistry, repoRoot, isFileInput, type App } from "./registry.ts";
import { explainSubmitError, InputError, resolveValues, Runner, type Values } from "./runner.ts";
import { History } from "./history.ts";
import { Flags } from "./flags.ts";
import { DOOR_HTML, foreign, Guard, ownerDoor, plainHttpToIp } from "./guard.ts";
import { needOf, refusal, type Downloads } from "./models.ts";
import { hasLite, parseVariant, versionGb, type Variant } from "./variants.ts";
import { DesktopIcon } from "./desktop.ts";
import { placementInfo, parseGpuMode } from "./multigpu.ts";

const root = repoRoot();
const gpuMode = parseGpuMode(process.env.FREEFIELD_GPU_MODE);
const { apps, problems } = loadRegistry(root);
for (const p of problems.filter((x) => x.severity === "error")) console.error(`[registry] ${p.app}: ${p.message}`);
const byId = new Map(apps.map((a) => [a.id, a]));

// VRAM verdicts from tools/catalog.py (optional: the UI just shows less without it)
type Fit = "fits" | "offload" | "no";
type VramRow = {
  id: string; whole_gb: number; largest_phase_gb: number; verdict_24gb: string; measured_peak_gb: number | null;
  /** per version: weights on the GPU at once and in the largest phase (tools/catalog.py) */
  versions?: Record<Variant, { whole_gb: number; largest_phase_gb: number } | undefined>;
  /** card size in GB → whether each version fits, runs offloading to RAM, or does not run; measured when `measured` says so */
  tiers?: Record<string, Partial<Record<Variant, Fit>>>;
  /** RAM each version needs to run with offload */
  ram_gb?: Partial<Record<Variant, number>>;
  measured?: Record<string, Partial<Record<Variant, { ok: boolean; peak_gb: number | null; seconds: number | null }>>>;
};
const vramFile = join(root, "docs", "vram-map.json");
const vram = new Map<string, VramRow>(
  existsSync(vramFile) ? (JSON.parse(readFileSync(vramFile, "utf-8")).apps as VramRow[]).map((r) => [r.id, r]) : [],
);
let runner: Runner | null = null;
const getRunner = () => (runner ??= new Runner());
const draftsAllowed = process.env.FREEFIELD_DRAFTS === "1";
const outDir = process.env.FREEFIELD_OUT || join(root, "out");
const guard = Guard.fromEnv(join(outDir, "limits.json"));
const maxUploadMb = Number(process.env.FREEFIELD_MAX_UPLOAD_MB || (guard.hosted ? 100 : 0));
const port = Number(process.env.PORT ?? 3000);
const host = process.env.FREEFIELD_HOST || "127.0.0.1";
const origins = {
  loopbackOnly: ["127.0.0.1", "localhost", "::1", "[::1]"].includes(host),
  allowedHosts: (process.env.FREEFIELD_ALLOWED_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean),
};

// the backend scales to zero 10 minutes after its last request (infra/modal_app.py scaledown_window).
// lastContact only moves on real work (a run, a wake): status checks must not keep the GPU alive.
const WARM_MS = 9 * 60 * 1000;
// FREEFIELD_BACKEND_NAME: a backend that never sleeps (your own GPU, a pod on RunPod or Vast), shown by that name;
// the GPU pill is always ready and says the pod costs money while it runs. Unset: Modal's scale-to-zero, as before.
const alwaysOn = process.env.FREEFIELD_BACKEND_NAME?.trim() || "";
// the lite versions run where the backend downloads its own packs (your own GPU, a pod: it knows which files it has);
// a Modal deploy runs them only once its volume has the -lite packs and FREEFIELD_LITE=1 says so (lite/README.md)
const liteHere = Boolean(alwaysOn) || process.env.FREEFIELD_LITE === "1";
let lastContact = 0;
let waking: { since: number; error?: string } | null = null;
const contact = () => { lastContact = Date.now(); };
const history = new History(join(outDir, "history"), {
  onContact: contact,
  appInfo: (id) => {
    const app = apps.find((a) => a.id === id);
    if (!app) return undefined;
    const graph = app.graph ?? {};
    return { outputs: app.outputs.map((o) => o.node), nodes: Object.keys(graph).length, classOf: (n) => graph[n]?.class_type ?? null };
  },
  frames: (jobId, signal) => getRunner().frames(jobId, signal),
  recheck: (jobId) => getRunner().jobs().get(jobId),
});
const flags = new Flags(join(root, "lab", "flags.json"), apps);
const desktopIcon = DesktopIcon.fromEnv();

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".txt": "text/plain; charset=utf-8", ".woff2": "font/woff2",
  ".svg": "image/svg+xml", ".png": "image/png", ".webp": "image/webp", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".gif": "image/gif", ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".mp3": "audio/mpeg", ".wav": "audio/wav", ".flac": "audio/flac", ".ogg": "audio/ogg", ".m4a": "audio/mp4",
};

// one example per app (lab/publish.py); read on every catalog request so a new publish shows up without a restart
const examplesFile = join(root, "web", "examples", "index.json");
function loadExamples(): Record<string, unknown> {
  try {
    return existsSync(examplesFile) ? (JSON.parse(readFileSync(examplesFile, "utf-8")).apps ?? {}) : {};
  } catch {
    return {};
  }
}

const runnable = (a: App) => Boolean(a.workflowPath) && (a.status === "ready" || draftsAllowed);

/** The pack an app needs whose files the backend does not have, or null (see needOf for why they are missing). */
function missingPack(a: App, files: Set<string> | null): string | null {
  if (!files) return null;
  const lacks = a.models.some((m) => !m.optional && !files.has(`${m.dir}/${m.file.split("/").pop()}`));
  return lacks ? a.pack ?? "?" : null;
}

// infra/pod.py found a GPU this image cannot use: a card too old for CUDA 13, a driver older than it needs
const gpuProblem = (() => {
  try { return process.env.FREEFIELD_GPU_PROBLEM ? JSON.parse(process.env.FREEFIELD_GPU_PROBLEM) as Record<string, string> : null; }
  catch { return null; }
})();

/** A call to the gateway with its token. Calls that ask Hugging Face (a token, the licenses) get longer. */
function gateway(path: string, init: RequestInit = {}, timeoutMs = init.method && init.method !== "GET" ? 45_000 : 8000): Promise<Response> {
  const base = process.env.COMFY_BASE_URL!.replace(/\/$/, "");
  const auth: Record<string, string> = process.env.FREEFIELD_TOKEN ? { authorization: `Bearer ${process.env.FREEFIELD_TOKEN}` } : {};
  return fetch(`${base}${path}`, { ...init, headers: { ...(init.headers as Record<string, string> ?? {}), ...auth },
    signal: AbortSignal.timeout(timeoutMs) });
}

// Only known for a backend that is always on (a pod, your own GPU), which downloads its own models: a pod with
// FREEFIELD_PACKS=image,upscale cannot run Face Swap. Modal is never asked, since asking would wake a GPU, and it has
// every pack. Kept 30 s, 3 s while a download runs (the bar in the studio moves).
type Backend = { at: number; files: Set<string> | null; downloads: Downloads | null };
let backend: Backend = { at: 0, files: null, downloads: null };
async function backendState(fresh = false): Promise<Backend> {
  if (!alwaysOn || !process.env.COMFY_BASE_URL) return backend;
  const moving = backend.downloads?.job?.state === "running" || Boolean(backend.downloads?.queued?.length);
  if (!fresh && Date.now() - backend.at < (moving ? 3000 : 30_000)) return backend;
  const [files, downloads] = await Promise.all([
    gateway("/freefield/models").then(async (r) => {
      if (!r.ok) return null;
      const body = await r.json() as { folders?: Record<string, string[]> };
      return new Set(Object.entries(body.folders ?? {}).flatMap(([dir, names]) => names.map((n) => `${dir}/${n.split(/[\\/]/).pop()}`)));
    }).catch(() => null),   // an older gateway or ComfyUI still starting: nothing is marked
    gateway("/freefield/downloads").then(async (r) => (r.ok ? await r.json() as Downloads : null)).catch(() => null),
  ]);
  backend = { at: Date.now(), files, downloads };
  return backend;
}

/** What the Models panel shows: the gateway's view plus the apps of each pack and why each app waits. */
async function modelsView(fresh = false) {
  const { files, downloads } = await backendState(fresh);
  const needs: Record<string, unknown> = {};
  const needsLite: Record<string, unknown> = {};   // what the lite version of each app lacks (its own -lite pack)
  for (const a of apps) {
    const n = needOf(a, files, downloads);
    if (n) needs[a.id] = n;
    const l = hasLite(a) ? needOf(a, files, downloads, "lite") : null;
    if (l) needsLite[a.id] = l;
  }
  const packApps: Record<string, string[]> = {};
  for (const a of apps) {
    (packApps[a.pack] ??= []).push(a.id);
    if (hasLite(a)) (packApps[`${a.pack}-lite`] ??= []).push(a.id);
  }
  return { available: Boolean(downloads?.enabled), ...(downloads ?? {}), needs, needs_lite: needsLite, pack_apps: packApps,
    gpu_problem: gpuProblem };
}

function publicApp(a: App, files: Set<string> | null = null, downloads: Downloads | null = null) {
  return {
    id: a.id, name: a.name, section: a.section, summary: a.summary ?? "", status: a.status, pack: a.pack,
    runnable: runnable(a),
    missing_pack: missingPack(a, files),
    needs: needOf(a, files, downloads),
    higgsfield_feature: a.higgsfield_feature ?? null,
    modes: a.modes ?? null,
    mode_label: a.mode_label ?? null,
    inputs: a.inputs.map(({ bind: _bind, options, ...rest }) => ({
      ...rest, ...(options ? { options: options.map(({ sets: _sets, ...o }) => o) } : {}),
    })),
    presets: (a.presets ?? []).map((p) => ({ id: p.id, label: p.label })),
    outputs: a.outputs.map((o) => ({ type: o.type, label: o.label ?? null })),
    models: a.models.map((m) => ({
      name: m.file.split("/").pop(), repo: m.repo, gb: m.gb, license: m.license ?? null,
      gated: Boolean(m.gated), optional: Boolean(m.optional), phase: m.phase,
      lite: m.lite ? { name: m.lite.file.split("/").pop(), repo: m.lite.repo, gb: m.lite.gb, format: m.lite.format, source: m.lite.source } : null,
    })),
    vram: vram.has(a.id) ? {
      whole_gb: vram.get(a.id)!.whole_gb, largest_phase_gb: vram.get(a.id)!.largest_phase_gb,
      verdict: vram.get(a.id)!.verdict_24gb, measured_gb: vram.get(a.id)!.measured_peak_gb,
      versions: vram.get(a.id)!.versions ?? null, tiers: vram.get(a.id)!.tiers ?? null, ram_gb: vram.get(a.id)!.ram_gb ?? null,
      measured: vram.get(a.id)!.measured ?? null,
    } : null,
    // the lite version: its pack, what it downloads and what it still lacks on this backend
    lite: hasLite(a) ? {
      pack: `${a.pack}-lite`, gb: versionGb(a, "lite"), full_gb: versionGb(a, "full"),
      formats: [...new Set(a.models.filter((m) => m.lite && !m.optional).map((m) => m.lite!.format))],
      needs: needOf(a, files, downloads, "lite"),
    } : null,
    credits: a.credits ?? [],
    notes: a.notes ?? null,
    gpu_placement: placementInfo(a.id, gpuMode),
  };
}

function send(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** A file from disk, honouring Range so <video> can seek. */
function sendFile(req: IncomingMessage, res: ServerResponse, file: string, cache = "no-cache") {
  const size = statSync(file).size;
  const type = MIME[extname(file).toLowerCase()] ?? "application/octet-stream";
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
  if (range && (range[1] || range[2])) {
    const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
    const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (start > end || start >= size) {
      res.writeHead(416, { "content-range": `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { "content-type": type, "content-length": end - start + 1, "content-range": `bytes ${start}-${end}/${size}`,
      "accept-ranges": "bytes", "cache-control": cache });
    return createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { "content-type": type, "content-length": size, "accept-ranges": "bytes", "cache-control": cache });
  if (req.method === "HEAD") return res.end();
  return createReadStream(file).pipe(res);
}

async function toRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).byteLength;
    if (maxUploadMb && size > maxUploadMb * 2 ** 20) throw new InputError(`uploads are limited to ${maxUploadMb} MB here`);
    chunks.push(c as Buffer);
  }
  return new Request(`http://local${req.url}`, {
    method: req.method,
    headers: req.headers as Record<string, string>,
    body: chunks.length ? Buffer.concat(chunks) : undefined,
  });
}

async function readValues(app: App, request: Request): Promise<{ values: Values; preset?: string }> {
  const form = await request.formData();
  const values: Values = {};
  for (const input of app.inputs) {
    const v = form.get(input.id);
    if (v === null) continue;
    if (isFileInput(input)) {
      if (typeof v === "string") throw new InputError(`${input.id}: expected a file upload`);
      values[input.id] = { bytes: new Uint8Array(await v.arrayBuffer()), name: v.name, type: v.type };
    } else {
      values[input.id] = v;
    }
  }
  const preset = form.get("preset");
  return { values, preset: typeof preset === "string" && preset ? preset : undefined };
}

async function jobView(id: string) {
  const job = await getRunner().jobs().get(id);
  return {
    id: job.id,
    status: job.status,
    error: job.error ?? null,
    outputs: job.outputs.map((o) => ({ id: o.id, node: o.nodeId, name: o.name, type: o.type, url: `/api/jobs/${job.id}/outputs/${o.id}` })),
  };
}

/** Submit in the background; the entry tells the UI how it goes. */
function startRun(app: App, values: Values, preset?: string, owner?: string, variant: Variant = "full") {
  const entry = history.start(app, values, preset, owner, variant);
  void (async () => {
    try {
      const job = await getRunner().submit(app, values, preset, variant);
      contact();
      await history.follow(entry, job);
    } catch (e) {
      const explained = explainSubmitError(app, e, variant);
      const message = explained ?? (e as Error).message ?? String(e);
      console.error(`[${app.id}] ${message}`);
      history.fail(entry, message);
    }
  })();
  return history.view(entry);
}

const DONE = ["succeeded", "failed", "canceled", "expired", "lost"];
// runs accepted whose upload is still being read count too, so two requests at once cannot both pass FREEFIELD_MAX_ACTIVE
let admitting = 0;
const activeRuns = () => history.list(undefined, 50).filter((e) => !DONE.includes(e.status)).length + admitting;

let gpuCache: { at: number; body: unknown } | null = null;
async function gpuStatus(withDevice = false) {
  const configured = Boolean(process.env.COMFY_BASE_URL);
  const host = configured ? (alwaysOn || (guard.hosted ? "Modal" : new URL(process.env.COMFY_BASE_URL!).host)) : null;
  const warm = Boolean(alwaysOn && configured) || Date.now() - lastContact < WARM_MS;
  const running = activeRuns();
  const base = { configured, host, warm, always_on: Boolean(alwaysOn), problem: gpuProblem, desktop_icon: desktopIcon.state(),
    last_contact: lastContact ? new Date(lastContact).toISOString() : null,
    waking: waking ? { seconds: Math.round((Date.now() - waking.since) / 1000), error: waking.error ?? null } : null,
    running, demo: guard.hosted ? guard.status(running) : null };
  // only on request and only while warm: looking never starts a GPU, and the background poll never touches it
  if (!withDevice || !warm || !configured) return { ...base, device: null };
  if (gpuCache && Date.now() - gpuCache.at < 5000) return { ...base, device: gpuCache.body };
  let device: unknown = null;
  try {
    const r = getRunner();
    const res = await fetch(`${r.baseUrl}/freefield/status`, {
      headers: r.token ? { authorization: `Bearer ${r.token}` } : {}, signal: AbortSignal.timeout(4000),
    });
    if (res.ok) {
      const s = (await res.json()) as { app?: string; comfyui?: { system?: { ram_total?: number };
        devices?: { name?: string; type?: string; index?: number; vram_total?: number; vram_free?: number }[] } };
      const d = s.comfyui?.devices?.[0];
      const devices = (s.comfyui?.devices ?? []).map((card) => ({
        name: card.name ?? null, type: card.type ?? null, index: card.index ?? null,
        vram_total_gb: card.vram_total ? +(card.vram_total / 2 ** 30).toFixed(1) : null,
        vram_used_gb: card.vram_total && card.vram_free !== undefined ? +((card.vram_total - card.vram_free) / 2 ** 30).toFixed(1) : null,
      }));
      const ram = s.comfyui?.system?.ram_total;
      device = { app: s.app ?? null, name: d?.name ?? null, devices, mode: gpuMode, pooled_vram: false,
        vram_total_gb: d?.vram_total ? +(d.vram_total / 2 ** 30).toFixed(1) : null,
        vram_used_gb: d?.vram_total && d.vram_free !== undefined ? +((d.vram_total - d.vram_free) / 2 ** 30).toFixed(1) : null,
        // the studio's "My GPU" picks the card size from these on a backend that never sleeps (web/js/mygpu.js)
        ram_total_gb: ram ? +(ram / 2 ** 30).toFixed(1) : null };
    }
  } catch { /* status is best effort */ }
  gpuCache = { at: Date.now(), body: device };
  return { ...base, device };
}

function wake() {
  if (waking && !waking.error) return;
  const r = getRunner();   // throws without COMFY_BASE_URL: the caller answers 400
  waking = { since: Date.now() };
  const started = waking;
  fetch(`${r.baseUrl}/health`, { signal: AbortSignal.timeout(15 * 60 * 1000) })
    .then((res) => {
      if (!res.ok) throw new Error(`/health answered ${res.status}`);
      contact();
      if (waking === started) waking = null;
    })
    .catch((e) => { if (waking === started) waking = { ...started, error: (e as Error).message }; });
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url ?? "/", "http://local");
    const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    const refusedOrigin = foreign(req, origins);
    if (refusedOrigin) return send(res, 403, { error: refusedOrigin });
    if (guard.passcode) {
      const key = url.searchParams.get("key");
      const cookie = key !== null ? guard.login(key, !plainHttpToIp(req)) : null;
      if (cookie) {   // the passcode leaves the address bar and lives on as a cookie
        url.searchParams.delete("key");
        res.writeHead(303, { "set-cookie": cookie, location: url.pathname + url.search, "cache-control": "no-store" });
        return res.end();
      }
      if (!guard.admits(req.headers.cookie)) {
        if (parts[0] === "api") return send(res, 401, { error: "this demo needs its passcode: open the link you were given" });
        res.writeHead(401, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
        return res.end(alwaysOn ? ownerDoor(alwaysOn, String(req.headers["accept-language"] ?? "")) : DOOR_HTML);
      }
    }
    const visitor = guard.visitor(req.headers.cookie, !plainHttpToIp(req));   // hosted: this browser's id; locally undefined (no filter)
    if (visitor.setCookie) res.setHeader("set-cookie", visitor.setCookie);
    const me = visitor.id;
    if (parts[0] === "api") {
      const [, area, id, sub, arg] = parts;
      if (req.method === "GET" && area === "apps" && parts.length === 2) {
        const order = { image: 0, video: 1, audio: 2, utility: 3 } as Record<string, number>;
        const sorted = [...apps].sort((a, b) => order[a.section] - order[b.section]
          || Number(b.status === "ready") - Number(a.status === "ready") || a.name.localeCompare(b.name));
        const examples = loadExamples();
        const { files, downloads } = await backendState();
        return send(res, 200, { apps: sorted.map((a) => ({ ...publicApp(a, files, downloads), example: examples[a.id] ?? null })), drafts: draftsAllowed,
          hosted: guard.hosted, models_panel: Boolean(downloads?.enabled), lite_here: liteHere });
      }
      if (req.method === "GET" && area === "apps" && sub === "workflow") {
        // the app's ComfyUI workflow (API format) as a file: drag it onto ComfyUI's canvas to open the app as nodes
        const app = byId.get(id);
        if (!app?.workflowPath) return send(res, 404, { error: "no workflow" });
        const body = readFileSync(app.workflowPath);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8", "content-length": body.byteLength, "cache-control": "no-cache",
          "content-disposition": `attachment; filename="freefield-${app.id}.json"` });
        return res.end(body);
      }
      if (req.method === "POST" && area === "apps" && sub === "run") {
        const app = byId.get(id);
        if (!app) return send(res, 404, { error: "unknown app" });
        if (!app.workflowPath) throw new InputError(`${app.id} has no workflow yet`);
        if (!runnable(app)) throw new InputError(`${app.id} is a draft; start the server with FREEFIELD_DRAFTS=1 to run it anyway`);
        // ?variant=lite runs the smaller copies of its models (lite/README.md); an app without them runs full
        const variant: Variant = hasLite(app) ? parseVariant(url.searchParams.get("variant")) : "full";
        if (variant === "lite" && !liteHere) {
          throw new InputError(`${app.id}: this backend runs the full version only. On Modal, download the lite pack `
            + `(modal run infra/modal_app.py::download --pack ${app.pack}-lite), then set FREEFIELD_LITE=1`);
        }
        const { files, downloads } = await backendState();
        const need = needOf(app, files, downloads, variant);
        if (need) throw new InputError(refusal(app.id, need));
        const refused = guard.refuse(activeRuns());
        if (refused) return send(res, 429, { error: refused });
        admitting++;
        let view;
        try {
          const { values, preset } = await readValues(app, await toRequest(req));
          view = startRun(app, resolveValues(app, values), preset, me, variant);
        } finally {
          admitting--;
        }
        guard.record();
        return send(res, 202, view);
      }
      if (area === "history") {
        if (req.method === "GET" && !id) return send(res, 200, { entries: history.list(url.searchParams.get("app") || undefined, 300, me) });
        if (req.method === "GET" && id && !sub) {
          const e = history.get(id, me);
          return e ? send(res, 200, e) : send(res, 404, { error: "unknown run" });
        }
        if ((req.method === "GET" || req.method === "HEAD") && sub === "files" && arg) {
          const file = history.file(id, arg, me);
          return file ? sendFile(req, res, file, "private, max-age=31536000, immutable") : send(res, 404, { error: "not found" });
        }
        if (req.method === "GET" && sub === "preview") {
          const p = history.preview(id, me);
          if (!p) return send(res, 404, { error: "no preview" });
          res.writeHead(200, { "content-type": p.type, "content-length": p.bytes.byteLength, "cache-control": "no-store" });
          return res.end(p.bytes);
        }
        if (req.method === "POST" && sub === "cancel") return send(res, 200, { canceled: await history.cancel(id, me) });
        if (req.method === "DELETE" && id && !sub) return send(res, history.remove(id, me) ? 200 : 404, { removed: id });
      }
      if (area === "gpu") {
        if (req.method === "GET" && !id) return send(res, 200, await gpuStatus(url.searchParams.get("device") === "1"));
        if (req.method === "POST" && id === "wake") {
          try { wake(); } catch (e) { throw new InputError((e as Error).message); }
          return send(res, 202, await gpuStatus());
        }
      }
      if (area === "models") {
        // only where the backend downloads its own models: never on Modal (always-on is unset there), so the hosted
        // demo neither shows nor takes a Hugging Face token
        if (!alwaysOn || !process.env.COMFY_BASE_URL) return send(res, 404, { error: "this backend does not download its own models" });
        const relay = async (r: Response) => {
          const body = await r.json().catch(() => ({ error: `the gateway answered ${r.status}` }));
          if (r.status === 404) return send(res, 501, { error: "this backend's gateway is older than the Models panel: update it" });
          await backendState(true);
          return send(res, r.status, body);
        };
        if (req.method === "GET" && !id) return send(res, 200, await modelsView(url.searchParams.get("fresh") === "1"));
        if (req.method === "GET" && id === "licenses") {
          return relay(await gateway(`/freefield/licenses?repos=${encodeURIComponent(url.searchParams.get("repos") ?? "")}`, {}, 45_000));
        }
        if (req.method === "POST" && id === "download") {
          const body = await (await toRequest(req)).json().catch(() => null) as { packs?: unknown } | null;
          if (!body || !Array.isArray(body.packs) || !body.packs.every((p) => typeof p === "string")) throw new InputError('expected JSON { "packs": [...] }');
          return relay(await gateway("/freefield/downloads", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ packs: body.packs }) }));
        }
        if (id === "token" && req.method === "PUT") {
          // a token is a password to the owner's Hugging Face account: not over plain http to a bare IP (a Vast.ai port)
          if (plainHttpToIp(req)) {
            return send(res, 400, { error: "open Freefield through its https link to paste a token (it is in the log, the line with trycloudflare.com): over plain http, anyone on the way could read it" });
          }
          const body = await (await toRequest(req)).json().catch(() => null) as { token?: unknown } | null;
          if (!body || typeof body.token !== "string") throw new InputError('expected JSON { "token": "hf_..." }');
          return relay(await gateway("/freefield/hf-token", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ token: body.token }) }));
        }
        if (id === "token" && req.method === "DELETE") return relay(await gateway("/freefield/hf-token", { method: "DELETE" }));
      }
      if (area === "desktop-icon" && req.method === "POST" && parts.length === 2) {
        const body = await (await toRequest(req)).json().catch(() => null) as { want?: unknown } | null;
        if (!body || typeof body.want !== "boolean") throw new InputError("expected JSON { want: true | false }");
        const state = desktopIcon.answer(body.want);
        return state ? send(res, 200, { desktop_icon: state }) : send(res, 404, { error: "no launcher here to make a desktop icon" });
      }
      if (area === "flags" && parts.length === 2) {
        if (req.method === "GET") return send(res, 200, { mediocre: flags.list() });
        if (req.method === "POST") {
          if (guard.hosted) return send(res, 403, { error: "lab marks are read-only on the hosted demo" });
          const body = await (await toRequest(req)).json().catch(() => null) as { key?: unknown; mediocre?: unknown; note?: unknown } | null;
          if (!body || typeof body.key !== "string" || typeof body.mediocre !== "boolean") throw new InputError("expected JSON { key, mediocre, note? }");
          try {
            return send(res, 200, { mediocre: flags.set(body.key, body.mediocre, typeof body.note === "string" ? body.note : undefined) });
          } catch (e) {
            throw new InputError((e as Error).message);
          }
        }
      }
      // the raw job view reaches any backend job by id, past the history's per-visitor view: local scripts only
      if (area === "jobs" && guard.hosted) return send(res, 404, { error: "not found" });
      if (req.method === "GET" && area === "jobs" && parts.length === 3) {
        return send(res, 200, await jobView(id));
      }
      if (req.method === "GET" && area === "jobs" && sub === "outputs" && arg) {
        const job = await getRunner().jobs().get(id);
        const out = job.outputs.find((o) => o.id === arg);
        if (!out) return send(res, 404, { error: "unknown output" });
        const bytes = await out.toBytes();
        res.writeHead(200, { "content-type": out.contentType || "application/octet-stream", "content-length": bytes.byteLength });
        return res.end(bytes);
      }
      return send(res, 404, { error: "not found" });
    }
    // static web/
    const webRoot = join(root, "web");
    const rel = normalize(url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1))).replace(/^(\.\.[/\\])+/, "");
    const file = join(webRoot, rel);
    if (file.startsWith(webRoot) && existsSync(file) && statSync(file).isFile()) return sendFile(req, res, file);
    return send(res, 404, { error: "not found" });
  } catch (e) {
    const status = e instanceof InputError ? 400 : 500;
    if (status === 500) console.error(e);
    return send(res, status, { error: (e as Error).message });
  }
});

// runs that were still going when the server stopped are followed again
history.resume(async (jobId) => getRunner().jobs().get(jobId));

server.listen(port, host, () => console.log(`freefield on http://${host}:${port} (${apps.length} apps)`
  + (guard.passcode ? " · passcode required" : "") + (guard.maxRunsPerDay ? ` · ${guard.maxRunsPerDay} runs a day` : "")));
