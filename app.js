{
const API = "https://okutgvpibrhhkgoedqwf.supabase.co/functions/v1/treno";
const STATIONS = [
  { code: "S03200", short: "Portogruaro", full: "Portogruaro-Caorle" },
  { code: "S02712", short: "Treviso", full: "Treviso Centrale" },
  { code: "S02589", short: "Mestre", full: "Venezia Mestre" },
  { code: "S02593", short: "Venezia S.L.", full: "Venezia Santa Lucia" },
];
const HOME = "S03200", WORK = "S02712";
// Tratte e località che interessano i percorsi dell'app, per filtrare gli avvisi
const AREA = /(portogruaro|caorle|treviso|mestre|motta di livenza|oderzo|san don[aà]|ceggia|fossalta|lison|meolo|quarto d'altino|mogliano|venezia\s*(s\.?\s*l\.?|santa lucia)?\s*[-–]\s*(trieste|udine|treviso|portogruaro)|treviso\s*[-–]|(trieste|udine)\s*[-–]\s*venezia)/i;

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const st = (code) => STATIONS.find((s) => s.code === code) || { code, short: code, full: code };
const store = {
  get(k, d) { try { const v = localStorage.getItem("treno:" + k); return v ? JSON.parse(v) : d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem("treno:" + k, JSON.stringify(v)); } catch {} },
};
const TZ = { timeZone: "Europe/Rome" };
const fmt = (ms) => new Intl.DateTimeFormat("it-IT", { ...TZ, hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
const isoDay = (ms = Date.now()) => new Intl.DateTimeFormat("en-CA", { ...TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const romeHour = () => +new Intl.DateTimeFormat("it-IT", { ...TZ, hour: "2-digit", hourCycle: "h23" }).format(new Date());
const noon = (iso) => new Date(iso + "T12:00:00");
const dayName = (iso, opts) => noon(iso).toLocaleDateString("it-IT", opts);
const pretty = (name) => (name || "").toLowerCase().replace(/(^|[\s\-'.(])\p{L}/gu, (m) => m.toUpperCase());
const mins = (a, b) => Math.round((b - a) / 6e4);
const dur = (m) => m >= 60 ? `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}′` : `${m}′`;

// --- Stato
const params = new URLSearchParams(location.search);
function autoRoute() { return romeHour() < 13 ? { from: HOME, to: WORK } : { from: WORK, to: HOME }; }
let manual = store.get("manual", null);
if (manual && Date.now() - manual.at > 3 * 3600e3) manual = null;
let route = params.get("from") && params.get("to") ? { from: params.get("from"), to: params.get("to") } : manual ? { from: manual.from, to: manual.to } : autoRoute();
let date = isoDay();
let filter = store.get("filter", "all");
const key = () => `day:${route.from}${route.to}:${date}`;
let data = store.get(key(), null);
let news = store.get("news", []);
let changes = store.get("changes", null);
let open = new Set();
let loading = 0, offline = false, showAll = false;
const isToday = () => date === isoDay();

function setRoute(from, to, isManual = true) {
  route = { from, to };
  manual = isManual ? { ...route, at: Date.now() } : null;
  store.set("manual", manual);
  data = store.get(key(), null);
  render(); load();
}
function setDate(d) {
  date = d; open.clear();
  data = store.get(key(), null);
  render(); load();
  document.querySelector(`.days [data-d="${d}"]`)?.scrollIntoView({ inline: "nearest", block: "nearest" });
}

// --- Dati
async function getJSON(url, opts) {
  const r = await fetch(url, opts);
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j;
}
async function load() {
  const k = key(), seq = ++loading;
  $("refresh").classList.add("spin");
  try {
    const [d, n] = await Promise.all([
      getJSON(`${API}?op=day&from=${route.from}&to=${route.to}&date=${date}`),
      getJSON(`${API}?op=news`).catch(() => null),
    ]);
    if (k === key()) { data = d; store.set(k, d); }
    if (n?.items) { news = n.items; store.set("news", news); }
    offline = false;
    if (isToday()) checkChanges();
  } catch (e) {
    offline = true; console.warn(e);
  } finally {
    if (seq === loading) $("refresh").classList.remove("spin");
    render();
  }
}
async function loadChanges() {
  try {
    const c = await getJSON(`${API}?op=changes&a=${HOME}&b=${WORK}&days=8`);
    changes = { at: Date.now(), items: c.items }; store.set("changes", changes);
  } catch (e) { console.warn(e); }
  render();
}

// --- Parole per lo stato di una soluzione
const live0 = (s) => s.legs[0]?.live || null;
function delayOf(s) { return Math.max(0, ...s.legs.map((l) => l.live?.delay || 0)); }
function sTags(s) {
  const t = [];
  if (s.bus) t.push(`<span class="tag bus">Bus</span>`);
  else if (s.changes) t.push(`<span class="tag via">Cambio a ${esc(pretty(s.via).replace("Venezia ", ""))}</span>`);
  else t.push(`<span class="tag dir">Diretto</span>`);
  if (!s.live) return t.join("");
  const L = s.legs.map((l) => l.live).filter(Boolean);
  if (L.some((v) => v.cancelled)) t.push(`<span class="tag bad">Cancellato</span>`);
  else if (L.some((v) => v.partial)) t.push(`<span class="tag bad">Limitato</span>`);
  else {
    const d = delayOf(s);
    if (d >= 5) t.push(`<span class="tag late">+${d}′</span>`);
    else if (d > 0) t.push(`<span class="tag ok">+${d}′</span>`);
    else if (L.length && L[0].running) t.push(`<span class="tag ok">In orario</span>`);
  }
  if (risk(s)) t.push(`<span class="tag bad">Coincidenza a rischio</span>`);
  return t.join("");
}
function risk(s) {
  if (s.legs.length < 2) return false;
  const [a, b] = s.legs;
  const slack = mins(a.arr, b.dep);
  return (a.live?.delay || 0) - (b.live?.delay || 0) > slack - 3;
}
function trainLabel(l) { return l.bus ? `Bus ${l.num}${l.replaces ? ` (al posto del treno ${l.replaces})` : ""}` : `${l.acr || ""} ${l.num}`.trim(); }

function relevantNews() {
  const now = Date.now(), out = [];
  for (const x of news) {
    const txt = x.title + " " + x.text;
    if (x.src === "Sciopero") {
      if (!x.start || x.end + 864e5 < now || x.start - now > 21 * 864e5) continue;
      if (!/nazional|veneto/i.test(x.scope || "")) continue;
      out.push({ ...x, score: 3 });
    } else if (x.strike) {
      if (typeof x.date === "number" && now - x.date > 7 * 864e5) continue;
      out.push({ ...x, score: 3 });
    } else if (AREA.test(txt)) {
      const notice = x.title === x.title.toUpperCase();
      if (!notice && typeof x.date === "number" && now - x.date > 6 * 3600e3) continue;
      if (!notice && /tornata regolare/i.test(txt) && typeof x.date === "number" && now - x.date > 2 * 3600e3) continue;
      out.push({ ...x, score: notice ? 1 : 2 });
    }
  }
  return out.sort((a, b) => b.score - a.score || (a.start || 0) - (b.start || 0));
}
function dayLabel(ms) {
  const d = isoDay(ms), t = isoDay();
  if (d === t) return "Oggi";
  if (d === isoDay(Date.now() + 864e5)) return "Domani";
  return new Date(ms).toLocaleDateString("it-IT", { ...TZ, weekday: "short", day: "numeric", month: "short" });
}

// --- Disegno
function render() {
  const f = st(route.from), t = st(route.to);
  $("fromName").textContent = f.short;
  $("toName").textContent = t.short;
  $("homeBtn").hidden = !manual;
  $("updated").textContent = data ? "agg. " + fmt(data.updated) : "—";
  renderDays();
  for (const b of $("filter").children) b.setAttribute("aria-pressed", b.dataset.f === filter);

  const now = Date.now();
  let sols = (data?.solutions || []);
  const shown = sols.filter((s) => filter === "all" || (filter === "direct" ? !s.changes : s.changes));
  const next = isToday() ? shown.find((s) => !s.legs.some((l) => l.live?.cancelled)) || shown[0] : null;

  // Riquadro principale
  const hero = $("next");
  if (!data) hero.innerHTML = `<div class="skeleton">${offline ? "Nessuna connessione. Riprovo tra poco…" : "Cerco i treni…"}</div>`;
  else if (!isToday()) hero.innerHTML = summary(sols);
  else if (!next) hero.innerHTML = `<div class="skeleton">Nessuna soluzione nelle prossime ore.</div>`;
  else hero.innerHTML = heroHTML(next, now);

  // Avvisi
  const rel = relevantNews();
  const few = showAll ? rel : rel.slice(0, 2);
  $("alerts").innerHTML = few.map(alertCard).join("") +
    (rel.length > 2 ? `<button class="more" id="moreBtn">${showAll ? "Mostra meno" : `Altri ${rel.length - 2} avvisi`}</button>` : "") +
    (offline && data ? `<div class="offline">Sei offline: dati delle ${esc(fmt(data.updated))}</div>` : "");

  // Lista
  $("listTitle").textContent = isToday() ? "Prossime partenze" : `Orario di ${dayName(date, { weekday: "long", day: "numeric", month: "long" })}`;
  const rest = shown.filter((s) => s !== next);
  $("list").innerHTML = rest.map(row).join("");
  $("list").hidden = !rest.length;
  $("empty").hidden = !!rest.length || !data;
  $("empty").textContent = filter === "all" ? "Nessun'altra soluzione." : "Nessuna soluzione di questo tipo.";

  renderChanges();
}

function renderDays() {
  const today = isoDay();
  const warn = new Set((changes?.items || []).filter((c) => c.from === route.from && c.to === route.to).map((c) => c.date));
  const list = Array.from({ length: 8 }, (_, i) => isoDay(Date.now() + i * 864e5));
  if (!list.includes(date)) list.push(date);
  $("days").innerHTML = list.map((d) => {
    const lbl = d === today ? "Oggi" : d === isoDay(Date.now() + 864e5) ? "Domani" : dayName(d, { weekday: "short" });
    return `<button role="tab" data-d="${d}" aria-selected="${d === date}" class="${warn.has(d) ? "warn" : ""}"><small>${esc(lbl)}</small><b>${noon(d).getDate()}</b></button>`;
  }).join("") + `<button class="cal" id="calBtn" aria-label="Scegli un altro giorno"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M7 2h2v2h6V2h2v2h3a1 1 0 0 1 1 1v15a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h3V2Zm12 8H5v9h14v-9ZM7 12h3v3H7v-3Z"/></svg></button>`;
}

function summary(sols) {
  const dir = sols.filter((s) => !s.changes && !s.bus).length, via = sols.filter((s) => s.changes).length, bus = sols.filter((s) => s.bus).length;
  const first = sols[0], last = sols[sols.length - 1];
  return `<div class="summary">
    <h3>${esc(pretty(dayName(date, { weekday: "long", day: "numeric", month: "long" })))}</h3>
    <div class="facts">
      <div class="fact"><small>Diretti</small><b>${dir}</b></div>
      <div class="fact"><small>Via Mestre</small><b>${via}</b></div>
      <div class="fact${bus ? " alert" : ""}"><small>Bus</small><b>${bus}</b></div>
    </div>
    <p>${sols.length ? `Prima partenza ${esc(fmt(first.dep))}, ultima ${esc(fmt(last.dep))}.` : "Nessuna soluzione trovata per questo giorno."}${bus ? " Alcune corse dirette sono sostituite da bus." : ""}</p>
  </div>`;
}

function heroHTML(s, now) {
  const l0 = s.legs[0], v = l0.live || {};
  const late = (v.delay || 0) > 0 && !v.cancelled;
  const eta = s.dep + (v.delay || 0) * 6e4;
  const m = mins(now, eta);
  const c = m <= 0 ? { big: "ora", small: "in partenza" } : m < 60 ? { big: m + "′", small: "alla partenza" } : { big: `${Math.floor(m / 60)}h${m % 60 ? " " + String(m % 60).padStart(2, "0") : ""}`, small: "alla partenza" };
  const arr = s.arr + (s.legs[s.legs.length - 1].live?.delay || 0) * 6e4;
  const d = delayOf(s);
  return `<div class="hero">
    <div class="lbl">Prossima partenza ${sTags(s)}</div>
    <div class="time">${late ? esc(fmt(eta)) + `<s>${esc(fmt(s.dep))}</s>` : esc(fmt(s.dep))}</div>
    <div class="count"><b>${esc(c.big)}</b>${esc(c.small)}</div>
    <div class="facts">
      <div class="fact${v.platformChanged ? " alert" : ""}"><small>${l0.bus ? "Fermata" : "Binario" + (v.platformChanged ? " cambiato" : "")}</small><b>${esc(l0.bus ? "Bus" : v.platform || "—")}</b></div>
      <div class="fact"><small>Arrivo</small><b>${esc(fmt(arr))}</b></div>
      <div class="fact${d >= 5 || v.cancelled ? " alert" : ""}"><small>Ritardo</small><b>${v.cancelled ? "—" : (d > 0 ? "+" + d + "′" : "0′")}</b></div>
    </div>
    <p class="status">${statusLine(s)}</p>
  </div>`;
}
function statusLine(s) {
  const l0 = s.legs[0], v = l0.live;
  const bits = [];
  bits.push(`${esc(trainLabel(l0))}${s.changes ? ` · cambio a ${esc(pretty(s.via))} (${mins(s.legs[0].arr, s.legs[1].dep)}′) e poi ${esc(trainLabel(s.legs[1]))}` : ""}`);
  if (v?.cancelled) return "Treno cancellato. Guarda le alternative qui sotto.";
  if (v?.note) bits.push(esc(v.note));
  if (v?.last) bits.push(`Ultimo rilevamento: <b>${esc(pretty(v.last.at))}</b> <i>${esc(v.last.time || "")}</i>`);
  else if (v && !v.running) bits.push("Non ancora partito dall'origine");
  if (risk(s)) bits.push("<b>Coincidenza a rischio</b>");
  return bits.join(" · ");
}

function alertCard(x, k) {
  const icon = x.strike
    ? `<svg viewBox="0 0 24 24"><path d="M12 2 1 21h22L12 2Zm1 15h-2v2h2v-2Zm0-7h-2v6h2v-6Z"/></svg>`
    : `<svg viewBox="0 0 24 24"><path d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20Zm1 15h-2v-6h2v6Zm0-8h-2V7h2v2Z"/></svg>`;
  let title, meta, body;
  if (x.src === "Sciopero") {
    title = `Sciopero ${dayLabel(x.start)}${x.end && x.end !== x.start ? " – " + dayLabel(x.end) : ""} · ${pretty(x.duration || "")}`;
    meta = `${pretty(x.who || "")} · ${pretty(x.scope || "")}`;
    body = `Indetto da ${esc(x.union)}. Fonte: calendario scioperi del Ministero dei Trasporti.`;
  } else {
    title = pretty(x.title.length > 110 ? x.title.slice(0, 110) + "…" : x.title);
    meta = `${x.src}${x.date ? " · " + (typeof x.date === "number" ? dayLabel(x.date) + " " + fmt(x.date) : x.date) : ""}`;
    body = esc(x.text || "") + (x.url ? ` <a href="${esc(x.url)}" target="_blank" rel="noopener">Dettagli</a>` : "");
  }
  return `<div class="alert-card${x.strike ? " strike" : ""}" role="button" tabindex="0" data-k="${k}" aria-expanded="false"><span class="ic">${icon}</span><b>${esc(title)}</b><small>${esc(meta)}</small><p>${body}</p></div>`;
}

function row(s) {
  const v = live0(s) || {};
  const late = (v.delay || 0) > 0 && !v.cancelled;
  const cancelled = s.legs.some((l) => l.live?.cancelled);
  const total = mins(s.dep, s.arr);
  const isOpen = open.has(s.id);
  return `<li class="${isOpen ? "open" : ""}">
    <button class="row${cancelled ? " cancel" : ""}" data-id="${esc(s.id)}" aria-expanded="${isOpen}">
      <span class="t">${esc(late ? fmt(s.dep + v.delay * 6e4) : fmt(s.dep))}</span>
      <span class="mid"><b>${sTags(s)}</b><small>Arrivo ${esc(fmt(s.arr))} · ${esc(dur(total))}${late ? ` · orario ${esc(fmt(s.dep))}` : ""}</small></span>
      <span class="bin${v.platformChanged ? " chg" : ""}"><small>${s.legs[0].bus ? "" : "bin."}</small><b>${esc(s.legs[0].bus ? "Bus" : v.platform || "—")}</b></span>
    </button>
    <ol class="legs">${legsHTML(s)}</ol>
  </li>`;
}
function legsHTML(s) {
  return s.legs.map((l, i) => {
    const v = l.live;
    const stops = v?.stops?.length ? `<ol class="stops">${v.stops.map((x, k, a) => `<li class="${x.passed ? "done" : ""}${k === a.length - 1 ? " end" : ""}"><span>${esc(pretty(x.name))}</span><span>${esc(x.plan || "")}</span></li>`).join("")}</ol>` : "";
    const xfer = i < s.legs.length - 1 ? (() => {
      const m = mins(l.arr, s.legs[i + 1].dep);
      return `<li class="xfer${risk(s) ? " risk" : ""}">Cambio a ${esc(pretty(l.to))}: ${m} minuti${risk(s) ? " · con il ritardo attuale è a rischio" : ""}</li>`;
    })() : "";
    const info = [trainLabel(l)];
    if (v?.platform) info.push(`binario ${v.platform}${v.platformChanged ? " (cambiato)" : ""}`);
    if (v?.cancelled) info.push("cancellato");
    else if (v?.delay) info.push(`ritardo ${v.delay}′`);
    if (v?.last) info.push(`visto a ${pretty(v.last.at)} ${v.last.time || ""}`);
    return `<li class="leg${l.bus ? " bus" : ""}"><h4><span>${esc(fmt(l.dep))}</span> ${esc(pretty(l.from))} → <span>${esc(fmt(l.arr))}</span> ${esc(pretty(l.to))}</h4><p>${esc(info.join(" · "))}</p>${stops}</li>${xfer}`;
  }).join("");
}

function renderChanges() {
  const box = $("changes");
  if (!changes) { box.innerHTML = `<p class="empty">Controllo i prossimi giorni…</p>`; return; }
  const today = isoDay();
  const items = changes.items.filter((c) => c.date > today);
  if (!items.length) { box.innerHTML = `<p class="empty">Nessun cambio d'orario nei prossimi 7 giorni tra ${esc(st(HOME).short)} e ${esc(st(WORK).short)}.</p>`; return; }
  // Raggruppa per direzione e tipo, con l'elenco dei giorni
  const groups = new Map();
  for (const c of items) {
    const k = `${c.from}>${c.to}>${c.kind}>${c.text.startsWith("Treno")}`;
    const g = groups.get(k) || { ...c, dates: new Map() };
    const d = g.dates.get(c.date) || []; d.push(c); g.dates.set(c.date, d);
    groups.set(k, g);
  }
  box.innerHTML = [...groups.values()].map((g) => {
    const dates = [...g.dates.keys()];
    const per = g.dates.get(dates[0]);
    const what = g.kind === "bus"
      ? (per.some((c) => c.text.startsWith("Treno")) ? `Treni diretti sostituiti da bus` : "Solo bus nei giorni festivi")
      : "Treni non in orario";
    const times = per.map((c) => c.dep).slice(0, 8).join(", ") + (per.length > 8 ? "…" : "");
    return `<div class="chg"><h4>${esc(st(g.from).short)} → ${esc(st(g.to).short)}: ${esc(what)}</h4>
      <p>${g.kind === "bus" ? "Corse delle" : "Mancano le corse delle"} ${esc(times)}${dates.length > 1 ? " (gli orari possono variare da un giorno all'altro)" : ""}</p>
      <div class="when">${dates.map((d) => `<button data-go="${d}" data-from="${g.from}" data-to="${g.to}">${esc(pretty(dayName(d, { weekday: "short", day: "numeric", month: "short" })))}</button>`).join("")}</div></div>`;
  }).join("");
}

// --- Avvisi mentre l'app è aperta (quelli ad app chiusa arrivano dal server)
function notify(title, body, tag) {
  if (!("Notification" in window) || Notification.permission !== "granted" || store.get("push", null)) return;
  const sent = store.get("sent", {});
  const k = tag + "|" + body;
  if (sent[k]) return;
  sent[k] = Date.now();
  for (const x in sent) if (Date.now() - sent[x] > 2 * 864e5) delete sent[x];
  store.set("sent", sent);
  navigator.serviceWorker?.ready.then((r) => r.showNotification(title, { body, tag, icon: "icons/icon-192.png", badge: "icons/badge.png" })).catch(() => {});
}
function checkChanges() {
  const now = Date.now();
  for (const s of (data?.solutions || []).filter((s) => s.dep - now < 90 * 6e4).slice(0, 4)) for (const l of s.legs) {
    const v = l.live; if (!v) continue;
    const name = `${fmt(l.dep)} da ${pretty(l.from)}`;
    if (v.cancelled) notify("Treno cancellato", `Il treno ${l.num} delle ${name} è cancellato.`, "c" + l.num);
    else if (v.delay >= 5) notify(`Ritardo +${v.delay} min`, `Il treno ${l.num} delle ${name} è in ritardo.`, "d" + l.num + Math.floor(v.delay / 5));
    if (v.platformChanged) notify("Cambio binario", `Il treno ${l.num} delle ${name} parte dal binario ${v.platform}.`, "p" + l.num + v.platform);
  }
}

// --- Iscrizione alle notifiche push
const WD = ["L", "M", "M", "G", "V", "S", "D"];
function prefs() {
  return store.get("prefs", { home: HOME, work: WORK, days: [1, 2, 3, 4, 5], out: ["06:00", "09:00"], back: ["16:00", "19:30"], digest: "20:30" });
}
function openNotif() {
  const p = prefs();
  $("outFrom").value = p.out[0]; $("outTo").value = p.out[1];
  $("backFrom").value = p.back[0]; $("backTo").value = p.back[1];
  $("digest").value = p.digest;
  $("wk").innerHTML = WD.map((n, i) => { const d = (i + 1) % 7; return `<label><input type="checkbox" value="${d}" ${p.days.includes(d) ? "checked" : ""}><span>${n}</span></label>`; }).join("");
  notifUI();
  $("notif").showModal();
}
function notifUI() {
  const on = !!store.get("push", null);
  const sup = "serviceWorker" in navigator && "PushManager" in window;
  $("notifStatus").textContent = !sup ? "Su questo browser le notifiche ad app chiusa non sono disponibili: installa l'app sulla schermata Home e riaprila da lì."
    : on ? "Avvisi attivi: ti scrivo per ritardi da 5 minuti, cancellazioni, cambi di binario e bus nelle fasce qui sotto, e la sera per i cambi d'orario e gli scioperi in arrivo."
    : "Ricevi gli avvisi anche con l'app chiusa, solo nelle fasce orarie che scegli.";
  $("notifSave").textContent = on ? "Salva" : "Attiva avvisi";
  $("notifTest").hidden = !on; $("notifOff").hidden = !on;
  $("bellDot").hidden = !on;
}
const b64 = (s) => { const p = "=".repeat((4 - (s.length % 4)) % 4); const r = atob((s + p).replace(/-/g, "+").replace(/_/g, "/")); return Uint8Array.from(r, (c) => c.charCodeAt(0)); };
async function savePush() {
  const p = {
    ...prefs(), out: [$("outFrom").value, $("outTo").value], back: [$("backFrom").value, $("backTo").value], digest: $("digest").value,
    days: [...$("wk").querySelectorAll("input:checked")].map((i) => +i.value),
  };
  store.set("prefs", p);
  const btn = $("notifSave"); btn.disabled = true; btn.textContent = "Un momento…";
  try {
    if ((await Notification.requestPermission()) !== "granted") throw new Error("Permesso negato: abilita le notifiche per Treno nelle impostazioni del telefono.");
    const reg = await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub) {
      const { publicKey } = await getJSON(`${API}?op=vapid`);
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64(publicKey) });
    }
    await getJSON(`${API}?op=subscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sub, prefs: p }) });
    store.set("push", { endpoint: sub.endpoint, at: Date.now() });
    notifUI();
    $("notifStatus").textContent = "Fatto. " + $("notifStatus").textContent;
  } catch (e) {
    $("notifStatus").textContent = "Non sono riuscito ad attivare gli avvisi: " + (e.message || e);
  } finally { btn.disabled = false; if (!store.get("push", null)) btn.textContent = "Attiva avvisi"; else btn.textContent = "Salva"; }
}
async function offPush() {
  try {
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription();
    if (sub) { await getJSON(`${API}?op=unsubscribe`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {}); await sub.unsubscribe(); }
  } catch {}
  store.set("push", null); notifUI();
}
async function testPush() {
  const p = store.get("push", null); if (!p) return;
  try { await getJSON(`${API}?op=test`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ endpoint: p.endpoint }) }); $("notifStatus").textContent = "Notifica di prova inviata."; }
  catch (e) { $("notifStatus").textContent = "Prova non riuscita: " + e.message; }
}

// --- Selettore stazioni
let picking = "from";
function openPicker(which) {
  picking = which;
  $("pickTitle").textContent = which === "from" ? "Parto da" : "Vado a";
  const cur = route[which];
  $("pickList").innerHTML = STATIONS.map((s) => `<button type="button" data-code="${s.code}" aria-current="${s.code === cur}">${esc(s.full)}<small>${s.code === HOME ? "casa" : s.code === WORK ? "lavoro" : ""}</small></button>`).join("");
  $("picker").showModal();
}

// --- Eventi
$("fromBtn").addEventListener("click", () => openPicker("from"));
$("toBtn").addEventListener("click", () => openPicker("to"));
$("pickList").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-code]"); if (!b) return;
  const code = b.dataset.code;
  let { from, to } = route;
  if (picking === "from") { if (code === to) to = from; from = code; } else { if (code === from) from = to; to = code; }
  $("picker").close();
  setRoute(from, to);
});
$("swap").addEventListener("click", () => {
  const s = $("swap"); s.classList.remove("turn"); void s.offsetWidth; s.classList.add("turn");
  setRoute(route.to, route.from);
});
$("days").addEventListener("click", (e) => {
  if (e.target.closest("#calBtn")) {
    const p = $("datePick"); p.value = date; p.min = isoDay();
    try { p.showPicker(); } catch { p.click(); }
    return;
  }
  const b = e.target.closest("button[data-d]"); if (b) setDate(b.dataset.d);
});
$("datePick").addEventListener("change", (e) => { if (e.target.value) setDate(e.target.value); });
$("filter").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-f]"); if (!b) return;
  filter = b.dataset.f; store.set("filter", filter); render();
});
$("homeBtn").addEventListener("click", () => { const a = autoRoute(); setRoute(a.from, a.to, false); });
$("refresh").addEventListener("click", load);
$("list").addEventListener("click", (e) => {
  const b = e.target.closest(".row"); if (!b) return;
  const id = b.dataset.id; open.has(id) ? open.delete(id) : open.add(id);
  b.parentElement.classList.toggle("open"); b.setAttribute("aria-expanded", open.has(id));
});
$("alerts").addEventListener("click", (e) => {
  if (e.target.closest("a")) return;
  if (e.target.id === "moreBtn") { showAll = !showAll; render(); return; }
  const c = e.target.closest(".alert-card"); if (c) c.setAttribute("aria-expanded", c.getAttribute("aria-expanded") !== "true");
});
$("alerts").addEventListener("keydown", (e) => { if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("alert-card")) { e.preventDefault(); e.target.click(); } });
$("changes").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-go]"); if (!b) return;
  route = { from: b.dataset.from, to: b.dataset.to };
  manual = { ...route, at: Date.now() }; store.set("manual", manual);
  setDate(b.dataset.go);
  scrollTo({ top: 0, behavior: "smooth" });
});
$("bell").addEventListener("click", openNotif);
$("notifSave").addEventListener("click", savePush);
$("notifOff").addEventListener("click", offPush);
$("notifTest").addEventListener("click", testPush);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState !== "visible") return;
  if (date < isoDay()) date = isoDay();
  if (!manual && isToday()) { const a = autoRoute(); if (a.from !== route.from) { route = a; data = store.get(key(), null); } }
  load();
  if (!changes || Date.now() - changes.at > 3 * 3600e3) loadChanges();
});
addEventListener("online", load);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
if (params.has("from")) history.replaceState(null, "", location.pathname + location.hash);
render();
load();
if (!changes || Date.now() - changes.at > 3 * 3600e3) loadChanges();
setInterval(() => { if (document.visibilityState === "visible" && isToday()) load(); }, 60e3);
setInterval(() => { if (isToday()) render(); }, 15e3);
}
