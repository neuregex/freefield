// The top bar: studios (with a menu of their apps on hover, menu.js), featured apps, the "My GPU" chip (the card size
// every app is judged against, gpupicker.js), language, and the GPU pill that tells whether the backend is warm (and
// wakes it on request; looking never starts it).
import { el, icon, logoMark, api, popover, closePopover, toast, live } from "./util.js";
import { t, lang, LANGS, setLang } from "./i18n.js";
import { byId, FEATURED } from "./catalog.js";
import { attachMenus } from "./menu.js";
import { models, openModels, gpuProblemText } from "./models.js";
import { detect, noteDevice } from "./mygpu.js";
import { gpuChip } from "./gpupicker.js";

export const gpuState = { data: null, listeners: new Set() };
let pollTimer = null;

async function pollGpu() {
  clearTimeout(pollTimer);
  try {
    gpuState.data = await api("/api/gpu");
  } catch {
    gpuState.data = null;
  }
  live.gpuWarm = Boolean(gpuState.data?.warm);
  for (const fn of gpuState.listeners) fn(gpuState.data);
  detect(gpuState.data);   // your own GPU or a pod: its card size becomes "My GPU" (asked once)
  const busy = gpuState.data?.waking || gpuState.data?.running;
  pollTimer = setTimeout(pollGpu, busy ? 3000 : 15000);
}

function gpuPill() {
  const dot = el("span", { class: "dot" });
  const label = el("span", {});
  const pill = el("button", { class: "gpu", type: "button", "aria-haspopup": "dialog" }, dot, label);
  const draw = (g) => {
    pill.className = "gpu";
    if (!g) { label.textContent = "…"; return; }
    if (!g.configured) { pill.classList.add("off"); label.textContent = t("gpu.none"); }
    else if (g.waking?.error) { pill.classList.add("error"); label.textContent = t("gpu.failed"); }
    else if (g.waking) { pill.classList.add("waking"); label.textContent = t("gpu.waking", { s: g.waking.seconds }); }
    else if (g.warm) { pill.classList.add("warm"); label.textContent = t("gpu.ready"); }
    else label.textContent = t("gpu.asleep");
  };
  gpuState.listeners.add(draw);
  draw(gpuState.data);
  pill.onclick = async () => {
    // VRAM in use is asked for only now, and the server only asks a backend that is already warm
    if (gpuState.data?.warm) {
      try { gpuState.data = await api("/api/gpu?device=1"); draw(gpuState.data); noteDevice(gpuState.data); } catch { /* keep what we had */ }
    }
    const g = gpuState.data;
    const wake = el("button", { class: "btn lime small", type: "button", onclick: async () => {
      try { gpuState.data = await api("/api/gpu/wake", { method: "POST" }); draw(gpuState.data); pollGpu(); closePopover(); }
      catch (err) { toast(err.message, { error: true }); }
    } }, icon("bolt"), t("gpu.pop.wake"));
    const lines = [];
    if (!g?.configured) lines.push(el("p", { class: "help" }, t("gpu.pop.none")));
    else {
      lines.push(el("p", { class: "help" }, `${t("gpu.pop.backend")}: ${g.host}`));
      if (g.waking?.error) lines.push(el("p", { class: "help", style: { color: "var(--bad)" } }, g.waking.error), wake);
      else if (g.waking) lines.push(el("p", { class: "help" }, t("gpu.pop.waking")));
      else if (g.warm) {
        lines.push(el("p", { class: "help" }, t(!g.always_on ? "gpu.pop.ready" : g.host === "this computer" ? "gpu.pop.local" : "gpu.pop.always")));
        const cards = g.device?.devices?.length ? g.device.devices : (g.device ? [g.device] : []);
        for (const card of cards.filter((d) => d.vram_total_gb)) {
          const label = card.index !== null && card.index !== undefined ? `GPU ${card.index} · ${card.name || ""}` : card.name || "GPU";
          lines.push(el("div", { style: { display: "grid", gap: "6px" } },
            el("div", { style: { display: "flex", justifyContent: "space-between", fontSize: "12.5px" } }, el("span", { class: "dim" }, `${t("gpu.pop.vram")} · ${label}`),
              el("b", {}, `${card.vram_used_gb ?? "?"} / ${card.vram_total_gb} ${t("unit.gb")}`)),
            el("div", { class: "vbar" }, el("i", { style: { width: `${((card.vram_used_gb ?? 0) / card.vram_total_gb) * 100}%` } }))));
        }
        if (g.device?.mode === "dual-placement") lines.push(el("p", { class: "help" },
          "Experimental dual component placement on selected workflows; per-card VRAM, not pooled."));

        if (g.device?.app) lines.push(el("p", { class: "help" }, `${t("gpu.pop.loaded")}: ${byId.get(g.device.app)?.name ?? g.device.app}`));
      } else lines.push(el("p", { class: "help" }, t("gpu.pop.asleep")), wake);
      if (g.running) lines.push(el("p", { class: "help" }, t("gpu.pop.running", { n: g.running })));
      if (g.problem) lines.push(el("p", { class: "help", style: { color: "var(--bad)" } }, gpuProblemText(g.problem)));
      if (models.data?.available) {
        lines.push(el("button", { class: "btn small", type: "button", onclick: () => { closePopover(); openModels(); } }, icon("layers"), t("gpu.pop.models")));
      }
      if (g.demo?.max_runs_per_day) lines.push(el("p", { class: "help" }, t("gpu.pop.demo", { n: g.demo.runs_left, max: g.demo.max_runs_per_day })));
    }
    popover(pill, el("div", { class: "pad", style: { width: "300px" } }, ...lines), { align: "end" });
  };
  return pill;
}

/** Build the bar once; update() marks the current page. */
export function topbar({ onLang }) {
  gpuState.listeners.clear();   // a rebuilt bar (language change) replaces the old pill
  const items = [
    ["explore", "#/", "compass"], ["image", "#/image", "image"], ["video", "#/video", "video"], ["audio", "#/audio", "audio"],
    ["apps", "#/apps", "layers"], ["library", "#/library", "film"],
  ];
  const links = new Map();
  const nav = el("nav", { class: "nav-main", "aria-label": "Freefield" });
  for (const [key, hash] of items) {
    const a = el("a", { href: hash }, t(`nav.${key}`));
    links.set(key, a);
    nav.append(a);
  }
  nav.append(el("span", { class: "sep opt-hide" }));
  for (const f of FEATURED) {
    const app = byId.get(f.id);
    if (!app) continue;
    const a = el("a", { href: `#/app/${app.id}`, class: "opt-hide" }, app.name, f.tag ? el("span", { class: `tag${f.tag === "new" ? "" : " violet"}` }, t(`tag.${f.tag}`)) : null);
    links.set(app.id, a);
    nav.append(a);
  }
  const vram = gpuChip();   // its panel links to the VRAM map
  links.set("vram", vram);
  const langBtn = el("button", { class: "icon-btn", type: "button", title: t("nav.lang"), "aria-label": t("nav.lang") }, icon("globe"));
  langBtn.onclick = () => popover(langBtn, el("div", {}, ...LANGS.map(([code, name]) => el("button", { class: "opt", type: "button", "aria-selected": String(code === lang),
    onclick: () => { closePopover(); setLang(code); onLang(); } }, name, el("span", { class: "chk" }, icon("check"))))), { align: "end" });
  // phones: the same links in a menu
  const menuBtn = el("button", { class: "icon-btn menu-btn", type: "button", "aria-label": t("nav.menu") }, icon("menu"));
  menuBtn.onclick = () => popover(menuBtn, el("div", {}, ...[...items.map(([key, hash, ic]) => [t(`nav.${key}`), hash, ic]),
    ...FEATURED.filter((f) => byId.has(f.id)).map((f) => [byId.get(f.id).name, `#/app/${f.id}`, "spark"]), [t("nav.vram"), "#/vram", "chip"]]
    .map(([label, hash, ic]) => el("a", { class: "opt", href: hash, onclick: closePopover }, icon(ic), label))));
  const bar = el("header", { class: "topbar" },
    menuBtn,
    el("a", { class: "logo", href: "#/", "aria-label": "Freefield" }, logoMark(), el("span", { class: "word" }, "freefield")),
    nav,
    el("div", { class: "nav-right" }, vram, langBtn, gpuPill(), el("a", { class: "btn lime small cta", href: "#/image" }, icon("spark"), t("nav.create"))));
  attachMenus(bar, links);
  if (!pollTimer) pollGpu();
  return {
    node: bar,
    update(active) {
      for (const [key, a] of links) {
        if (key === active) a.setAttribute("aria-current", "page");
        else a.removeAttribute("aria-current");
      }
    },
  };
}
export { pollGpu };
