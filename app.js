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
const romeHour = () => +new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", hourCycle: "h23" }).format(new Date());
const fmt = (ms) => new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit" }).format(new Date(ms));
const pretty = (name) => (name || "").toLowerCase().replace(/(^|[\s\-'.(])\p{L}/gu, (m) => m.toUpperCase());

// --- Percorso: automatico (casa→lavoro la mattina, ritorno dal pomeriggio) o scelto a mano
function autoRoute() { return romeHour() < 13 ? { from: HOME, to: WORK } : { from: WORK, to: HOME }; }
let manual = store.get("manual", null);
if (manual && Date.now() - manual.at > 3 * 3600e3) manual = null;
let route = manual ? { from: manual.from, to: manual.to } : autoRoute();

function setRoute(from, to, isManual = true) {
  route = { from, to };
  manual = isManual ? { ...route, at: Date.now() } : null;
  store.set("manual", manual);
  data = store.get("data:" + from + to, null);
  render();
  load();
}

// --- Dati
let data = store.get("data:" + route.from + route.to, null);
let news = store.get("news", []);
let open = new Set();
let loading = false, offline = false, showAll = false;

async function load() {
  if (loading) return;
  loading = true; $("refresh").classList.add("spin");
  const key = route.from + route.to;
  try {
    const [t, n] = await Promise.all([
      fetch(`${API}?op=trains&from=${route.from}&to=${route.to}`).then((r) => r.json()),
      fetch(`${API}?op=news`).then((r) => r.json()).catch(() => null),
    ]);
    if (t.error) throw new Error(t.error);
    if (route.from + route.to === key) { data = t; store.set("data:" + key, t); }
    if (n?.items) { news = n.items; store.set("news", news); }
    offline = false;
    checkChanges();
  } catch (e) {
    offline = true;
    console.warn(e);
  } finally {
    loading = false; $("refresh").classList.remove("spin");
    render();
  }
}

// --- Stato di un treno in parole
function info(t) {
  const now = Date.now();
  const eta = t.dep + (t.delay || 0) * 6e4;
  const mins = Math.round((eta - now) / 6e4);
  let tag;
  if (t.cancelled) tag = `<span class="tag bad">Cancellato</span>`;
  else if (t.partial) tag = `<span class="tag bad">Limitato</span>`;
  else if (t.delay >= 5) tag = `<span class="tag late">+${t.delay} min</span>`;
  else if (t.delay > 0) tag = `<span class="tag ok">+${t.delay} min</span>`;
  else if (t.running && !t.departed) tag = `<span class="tag ok">In orario</span>`;
  else tag = `<span class="tag ok">Previsto</span>`;
  return { eta, mins, tag };
}
function countdown(mins) {
  if (mins <= 0) return { big: "ora", small: "in partenza" };
  if (mins < 60) return { big: mins + "′", small: "alla partenza" };
  const h = Math.floor(mins / 60), m = mins % 60;
  return { big: `${h}h${m ? " " + String(m).padStart(2, "0") : ""}`, small: "alla partenza" };
}

function relevantNews() {
  const now = Date.now();
  const out = [];
  for (const x of news) {
    const txt = x.title + " " + x.text;
    if (x.src === "Sciopero") {
      if (!x.start || x.end + 864e5 < now || x.start - now > 21 * 864e5) continue;
      if (!/nazional|veneto/i.test(x.scope || "")) continue;
      out.push({ ...x, score: 3 });
    } else if (x.strike) {
      if (x.date && now - x.date > 7 * 864e5) continue;
      out.push({ ...x, score: 3 });
    } else if (AREA.test(txt)) {
      // Gli avvisi programmati RFI hanno il titolo tutto maiuscolo; gli aggiornamenti in tempo reale scadono dopo 6 ore
      const notice = x.title === x.title.toUpperCase();
      if (!notice && typeof x.date === "number" && now - x.date > 6 * 3600e3) continue;
      if (!notice && /tornata regolare/i.test(txt) && typeof x.date === "number" && now - x.date > 2 * 3600e3) continue;
      out.push({ ...x, score: notice ? 1 : 2 });
    }
  }
  return out.sort((a, b) => b.score - a.score || (a.start || 0) - (b.start || 0));
}
function dayLabel(ms) {
  const d = new Date(ms), t = new Date();
  const k = (x) => x.toLocaleDateString("it-IT", { timeZone: "Europe/Rome" });
  if (k(d) === k(t)) return "Oggi";
  if (k(d) === k(new Date(t.getTime() + 864e5))) return "Domani";
  return d.toLocaleDateString("it-IT", { weekday: "short", day: "numeric", month: "short", timeZone: "Europe/Rome" });
}

// --- Disegno
function render() {
  const f = st(route.from), t = st(route.to);
  $("fromName").textContent = f.short;
  $("toName").textContent = t.short;
  const auto = !manual;
  $("routeHint").textContent = auto ? (route.from === HOME ? "Andata · percorso del mattino" : "Ritorno · percorso del pomeriggio") : `${f.full} → ${t.full}`;
  $("homeBtn").hidden = auto;
  $("updated").textContent = data ? "agg. " + fmt(data.updated) : "—";

  const now = Date.now();
  const list = (data?.trains || []).filter((x) => x.dep + (x.delay || 0) * 6e4 > now - 60e3 || (!x.departed && !x.cancelled && x.dep > now - 30 * 6e4));
  const next = list.find((x) => !x.cancelled && !x.departed) || list[0];

  // Prossimo treno
  const hero = $("next");
  if (!data) hero.innerHTML = `<div class="skeleton">${offline ? "Nessuna connessione. Riprovo tra poco…" : "Cerco i treni…"}</div>`;
  else if (!next) hero.innerHTML = `<div class="skeleton">Nessun treno diretto nelle prossime ore.</div>`;
  else {
    const i = info(next), c = countdown(i.mins);
    const late = next.delay > 0 && !next.cancelled;
    hero.innerHTML = `
      <div class="hero">
        <div class="lbl">Prossimo treno · ${esc(next.cat)} ${esc(next.num)} ${i.tag}</div>
        <div class="time">${late ? esc(fmt(i.eta)) + `<s>${esc(next.depTxt)}</s>` : esc(next.depTxt)}</div>
        <div class="count"><b>${esc(c.big)}</b>${esc(c.small)}</div>
        <div class="facts">
          <div class="fact${next.platformChanged ? " alert" : ""}"><small>Binario${next.platformChanged ? " cambiato" : ""}</small><b>${esc(next.platform || "—")}</b></div>
          <div class="fact"><small>Arrivo</small><b>${esc(next.arr ? fmt(next.arr + Math.max(0, next.delay || 0) * 6e4) : "—")}</b></div>
          <div class="fact${next.delay >= 5 || next.cancelled ? " alert" : ""}"><small>Ritardo</small><b>${next.cancelled ? "—" : (next.delay > 0 ? "+" + next.delay + "′" : "0′")}</b></div>
        </div>
        <p class="status">${statusLine(next)}</p>
      </div>`;
  }

  // Avvisi
  const rel = relevantNews();
  const shown = showAll ? rel : rel.slice(0, 2);
  $("alerts").innerHTML = shown.map((x, k) => alertCard(x, k)).join("") +
    (rel.length > 2 ? `<button class="more" id="moreBtn">${showAll ? "Mostra meno" : `Altri ${rel.length - 2} avvisi`}</button>` : "") +
    (offline && data ? `<div class="offline">Sei offline: dati delle ${esc(fmt(data.updated))}</div>` : "");

  // Lista
  const rest = list.filter((x) => x !== next);
  $("list").innerHTML = rest.map(row).join("");
  $("list").hidden = !rest.length;
  $("empty").hidden = !!rest.length || !data;
  $("empty").textContent = "Nessun altro treno diretto nelle prossime ore.";
}

function statusLine(t) {
  if (t.cancelled) return "Treno cancellato. Controlla le alternative qui sotto.";
  const bits = [];
  if (t.note) bits.push(esc(t.note));
  if (t.last) bits.push(`Ultimo rilevamento: <b>${esc(pretty(t.last.at))}</b> <i>${esc(t.last.time || "")}</i>`);
  else if (!t.running) bits.push("Non ancora partito dall'origine" + (t.dest ? ` · diretto a ${esc(pretty(t.dest))}` : ""));
  if (t.inStation) bits.unshift("<b>In stazione ora</b>");
  return bits.join(" · ") || `Diretto a ${esc(pretty(t.dest))}`;
}

function alertCard(x, k) {
  const strike = x.strike;
  const icon = strike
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
  return `<div class="alert-card${strike ? " strike" : ""}" role="button" tabindex="0" data-k="${k}" aria-expanded="false"><span class="ic">${icon}</span><b>${esc(title)}</b><small>${esc(meta)}</small><p>${body}</p></div>`;
}

function row(t) {
  const i = info(t);
  const late = t.delay > 0 && !t.cancelled;
  return `<li class="${open.has(t.id) ? "open" : ""}">
    <button class="row${t.cancelled ? " cancel" : ""}" data-id="${esc(t.id)}" aria-expanded="${open.has(t.id)}">
      <span class="t${t.departed ? " gone" : ""}">${esc(late ? fmt(i.eta) : t.depTxt)}</span>
      <span class="mid"><b>${i.tag} ${late ? `<small>orario ${esc(t.depTxt)}</small>` : ""}</b><small>Arrivo ${esc(t.arrTxt || "—")} · ${esc(t.cat)} ${esc(t.num)}${t.departed ? " · partito" : ""}</small></span>
      <span class="bin${t.platformChanged ? " chg" : ""}"><small>bin.</small><b>${esc(t.platform || "—")}</b></span>
    </button>
    <ol class="stops">${(t.stops || []).map((s, k, a) => `<li class="${s.passed ? "done" : ""}${k === a.length - 1 ? " end" : ""}"><span>${esc(pretty(s.name))}</span><span>${esc(s.plan || "")}</span></li>`).join("")}</ol>
  </li>`;
}

// --- Avvisi sul telefono (quando l'app è aperta o in background recente)
function notify(title, body, tag) {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  const sent = store.get("sent", {});
  const key = tag + "|" + body;
  if (sent[key]) return;
  sent[key] = Date.now();
  for (const k in sent) if (Date.now() - sent[k] > 2 * 864e5) delete sent[k];
  store.set("sent", sent);
  navigator.serviceWorker?.ready.then((r) => r.showNotification(title, { body, tag, icon: "icons/icon-192.png", badge: "icons/badge.png" }))
    .catch(() => { try { new Notification(title, { body, tag }); } catch {} });
}
function checkChanges() {
  const now = Date.now();
  const soon = (data?.trains || []).filter((t) => !t.departed && t.dep - now < 90 * 6e4 && t.dep > now - 10 * 6e4).slice(0, 3);
  for (const t of soon) {
    const name = `${t.depTxt} per ${pretty(st(route.to).short)}`;
    if (t.cancelled) notify("Treno cancellato", `Il treno delle ${name} è cancellato.`, "c" + t.id);
    else if (t.delay >= 5) notify(`Ritardo +${Math.floor(t.delay / 5) * 5} min`, `Il treno delle ${name} viaggia con ${t.delay} minuti di ritardo.`, "d" + t.id + Math.floor(t.delay / 5));
    if (t.platformChanged) notify("Cambio binario", `Il treno delle ${name} parte dal binario ${t.platform}.`, "p" + t.id + t.platform);
  }
  for (const x of relevantNews().filter((x) => x.src === "Sciopero" && x.start - now < 2 * 864e5)) {
    notify("Sciopero in arrivo", `${dayLabel(x.start)}: sciopero ${x.duration || ""} (${pretty(x.who || "")}).`, "s" + x.start + x.union);
  }
}
function notifState() {
  const b = $("notifBtn");
  if (!("Notification" in window)) { b.hidden = true; return; }
  const on = Notification.permission === "granted";
  b.textContent = on ? "Avvisi attivi" : Notification.permission === "denied" ? "Avvisi bloccati nelle impostazioni" : "Attiva avvisi";
  b.classList.toggle("on", on);
  b.disabled = Notification.permission !== "default";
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
$("notifBtn").addEventListener("click", async () => {
  try { await Notification.requestPermission(); } catch {}
  notifState();
  if (Notification.permission === "granted") notify("Avvisi attivi", "Ti avviso di ritardi, cancellazioni, cambi binario e scioperi.", "hello");
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (!manual) { const a = autoRoute(); if (a.from !== route.from) { route = a; data = store.get("data:" + a.from + a.to, null); } }
    load();
  }
});
addEventListener("online", load);

if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});
notifState();
render();
load();
setInterval(() => { if (document.visibilityState === "visible") load(); }, 60e3);
setInterval(render, 15e3);
}
