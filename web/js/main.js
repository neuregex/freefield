// Boot and routing. Each route builds a view ({ node, dispose, active }) into <main>.
//   #/                 Explore         #/apps      the app store       #/app/<id>  an app's workspace
//   #/image #/video #/audio            the studios (open the last app used there)
//   #/library          history and lab examples                       #/vram      the VRAM map
import { el, closePopover, toast, api } from "./util.js";
import { t } from "./i18n.js";
import { loadCatalog, byId, lastAppFor, studioOf, FEATURED, hosted, modelsPanel } from "./catalog.js";
import { topbar, gpuState, pollGpu } from "./nav.js";
import { exploreView, appsView, libraryView, vramView } from "./views.js";
import { workspaceView, recreate, useIn } from "./workspace.js";
import { hooks, feed } from "./feed.js";
import { openViewer } from "./viewer.js";
import { openCompare } from "./compare.js";
import { flags } from "./flags.js";
import { modelsStrip, startModels, redrawModels } from "./models.js";
import { desktopIconCard } from "./desktop.js";
import { mygpu } from "./mygpu.js";

const main = el("main", { id: "main", class: "view" });
let bar = null;
let current = null;

function route() {
  const hash = location.hash || "#/";
  const m = /^#\/app\/([\w-]+)/.exec(hash);
  if (m) {
    const view = workspaceView(m[1]);
    const app = view.app;
    const featured = app && FEATURED.some((f) => f.id === app.id);
    return { ...view, active: app ? (featured ? app.id : studioOf(app)) : "apps" };
  }
  const studio = /^#\/(image|video|audio)$/.exec(hash);
  if (studio) {
    location.replace(`#/app/${lastAppFor(studio[1])}`);
    return null;
  }
  if (hash.startsWith("#/apps")) return appsView();
  if (hash.startsWith("#/library")) return libraryView();
  if (hash.startsWith("#/vram")) return vramView(gpuState.data?.device ? gpuState.data : null);
  return exploreView();
}

function render({ keepScroll = false, keepPopover = false } = {}) {
  if (!keepPopover) closePopover();
  const view = route();
  if (!view) return;   // redirected
  current?.dispose?.();
  current = view;
  main.replaceChildren(view.node);
  bar?.update(view.active);
  if (!keepScroll) window.scrollTo(0, 0);
  const app = view.app;
  document.title = app ? `${app.name} · Freefield` : "Freefield";
}

const strip = modelsStrip();   // under the top bar: a download on its way, apps waiting for a license
function buildBar() {
  const next = topbar({ onLang: () => { buildBar(); redrawModels(); render({ keepScroll: true }); } });
  if (bar) bar.node.replaceWith(next.node); else document.body.prepend(next.node);
  bar = next;
  bar.node.after(strip);
  gpuState.listeners.add(desktopIconCard);   // the bar clears the listeners when it is rebuilt (a new language)
  desktopIconCard(gpuState.data);
}

hooks.open = (items, key) => openViewer(items, key);
hooks.recreate = (item) => recreate(item);
hooks.retry = (item) => recreate(item, { run: true });
hooks.compare = (item) => openCompare(item);
hooks.useIn = (anchor, item, done) => useIn(anchor, item, done);
hooks.rerender = () => render({ keepScroll: true });
// another card size in "My GPU": every card, form and the VRAM map say again what fits (its panel stays open)
mygpu.on(() => render({ keepScroll: true, keepPopover: true }));

// a run starting or ending changes what the GPU pill should say
let activeRuns = 0;
feed.on(() => {
  const n = feed.active().length;
  if (n !== activeRuns) { activeRuns = n; pollGpu(); }
});

async function boot() {
  document.body.append(main);
  try {
    await loadCatalog();
    await flags.load();
  } catch (err) {
    main.replaceChildren(el("div", { class: "page" }, el("div", { class: "empty" }, `${err.message}. ${t("boot.error")}`)));
    return;
  }
  buildBar();
  window.addEventListener("hashchange", () => render());
  render();
  if (modelsPanel) startModels();
  if (hosted) wakeOnce();
}

// on the hosted demo the GPU starts when someone opens the page, so it is warm by the time they press Generate
async function wakeOnce() {
  try { if (sessionStorage.getItem("ff.woke") === "1") return; } catch { /* no storage: wake every visit */ }
  try {
    const g = await api("/api/gpu");
    if (g.configured && !g.warm && !g.waking) {
      await api("/api/gpu/wake", { method: "POST" });
      toast(t("gpu.autowake"));
      pollGpu();
    }
    try { sessionStorage.setItem("ff.woke", "1"); } catch { /* fine */ }
  } catch { /* the pill still offers the button */ }
}

window.addEventListener("unhandledrejection", (e) => {
  if (e.reason?.name === "AbortError") return;
  const stack = String(e.reason?.stack || "");
  if (/(?:chrome|moz|edge|safari)-extension:\/\//i.test(stack)) return;
  if (stack.includes("://") && !stack.includes(location.origin)) return;
  toast(String(e.reason?.message || e.reason), { error: true });
});
boot();
export { byId, t };
