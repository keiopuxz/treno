import postgres from "npm:postgres@3.4.5";
import webpush from "npm:web-push@3.6.7";

// Treno: proxy leggero verso ViaggiaTreno per l'app "Treno" (solo lettura, nessun dato utente).
const VT = "https://www.viaggiatreno.it/infomobilita/resteasy/viaggiatreno";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers": "*",
};

const UA = "TrenoApp/1.0 (app personale pendolare)";
const cache = new Map<string, { t: number; v: unknown }>();
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const c = cache.get(key);
  if (c && Date.now() - c.t < ttl) return c.v as T;
  const v = await fn();
  cache.set(key, { t: Date.now(), v });
  if (cache.size > 500) for (const k of [...cache.keys()].slice(0, 200)) cache.delete(k);
  return v;
}

async function get(path: string, asText = false) {
  const r = await fetch(VT + path, { headers: { accept: "application/json, text/plain, */*", "user-agent": UA } });
  if (!r.ok) throw new Error(`viaggiatreno ${r.status} ${path}`);
  const t = await r.text();
  if (asText) return t;
  return t.trim() ? JSON.parse(t) : null;
}

// --- Stazioni -------------------------------------------------------------
type Station = { name: string; code: string };
async function station(q: string): Promise<Station> {
  const key = q.trim().toUpperCase();
  if (/^S\d{5}$/.test(key)) return { name: key, code: key };
  return cached("st:" + key, 7 * 864e5, async () => {
    const txt = (await get("/autocompletaStazione/" + encodeURIComponent(key), true)) as string;
    const rows = txt.split("\n").map((l) => l.trim()).filter(Boolean).map((l) => {
      const [name, code] = l.split("|");
      return { name, code };
    });
    if (!rows.length) throw new Error("Stazione non trovata: " + q);
    return rows.find((r) => r.name === key) || rows[0];
  });
}

// --- Date nel formato voluto da ViaggiaTreno (ora di Roma) ---------------
function romeOffsetMin(d: Date) {
  const s = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Rome", timeZoneName: "shortOffset" })
    .formatToParts(d).find((p) => p.type === "timeZoneName")?.value || "GMT+1";
  const m = s.match(/GMT([+-])(\d+)(?::(\d+))?/);
  return m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +(m[3] || 0)) : 60;
}
function vtDate(d: Date) {
  const off = romeOffsetMin(d);
  const l = new Date(d.getTime() + off * 6e4);
  const D = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][l.getUTCDay()];
  const M = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][l.getUTCMonth()];
  const p = (n: number) => String(n).padStart(2, "0");
  const o = `${off < 0 ? "-" : "+"}${p(Math.floor(Math.abs(off) / 60))}${p(Math.abs(off) % 60)}`;
  return `${D} ${M} ${p(l.getUTCDate())} ${l.getUTCFullYear()} ${p(l.getUTCHours())}:${p(l.getUTCMinutes())}:00 GMT${o}`;
}
const hhmm = (ms?: number | null) =>
  ms ? new Intl.DateTimeFormat("it-IT", { timeZone: "Europe/Rome", hour: "2-digit", minute: "2-digit" }).format(new Date(ms)) : null;

// --- Treni ----------------------------------------------------------------
// deno-lint-ignore no-explicit-any
type Any = any;
async function departures(code: string, at: Date): Promise<Any[]> {
  const slot = Math.floor(at.getTime() / 6e4);
  return cached(`dep:${code}:${slot}`, 45e3, async () =>
    (await get(`/partenze/${code}/${encodeURIComponent(vtDate(at))}`)) || []);
}
async function journey(orig: string, num: number, dateMs: number): Promise<Any> {
  return cached(`and:${orig}:${num}:${dateMs}`, 50e3, () => get(`/andamentoTreno/${orig}/${num}/${dateMs}`));
}

function stopInfo(f: Any) {
  const arrPlan = f.arrivo_teorico || f.programmata || null;
  const depPlan = f.partenza_teorica || f.programmata || null;
  return {
    id: f.id,
    name: f.stazione,
    arrPlan, depPlan,
    arrReal: f.arrivoReale || null,
    depReal: f.partenzaReale || null,
    delay: f.ritardo ?? 0,
    platform: f.binarioEffettivoArrivoDescrizione || f.binarioEffettivoPartenzaDescrizione ||
      f.binarioProgrammatoArrivoDescrizione || f.binarioProgrammatoPartenzaDescrizione || null,
    cancelled: f.actualFermataType === 3,
  };
}

async function trains(fromQ: string, toQ: string) {
  const [from, to] = await Promise.all([station(fromQ), station(toQ)]);
  const now = Date.now();
  const starts = [-20, 60, 140, 220, 300].map((m) => new Date(now + m * 6e4));
  const lists = await Promise.all(starts.map((d) => departures(from.code, d).catch(() => [])));
  const seen = new Map<string, Any>();
  for (const t of lists.flat()) {
    const k = `${t.numeroTreno}:${t.dataPartenzaTreno}`;
    if (!seen.has(k)) seen.set(k, t);
  }
  const cand = [...seen.values()]
    .filter((t) => t.orarioPartenza + (t.ritardo || 0) * 6e4 > now - 3 * 6e4)
    .sort((a, b) => a.orarioPartenza - b.orarioPartenza)
    .slice(0, 40);

  const out: Any[] = [];
  await Promise.all(cand.map(async (t) => {
    let j: Any;
    try { j = await journey(t.codOrigine, t.numeroTreno, t.dataPartenzaTreno); } catch { return; }
    const stops: Any[] = j?.fermate || [];
    const i = stops.findIndex((f) => f.id === from.code);
    const k = stops.findIndex((f) => f.id === to.code);
    if (i < 0 || k <= i) return;
    const a = stopInfo(stops[i]);
    const b = stopInfo(stops[k]);
    const delay = t.ritardo ?? j.ritardo ?? 0;
    const tipo = j.tipoTreno || "";
    const cancelled = t.provvedimento === 1 || tipo === "ST" || a.cancelled || b.cancelled;
    out.push({
      id: `${t.numeroTreno}-${t.dataPartenzaTreno}`,
      num: t.numeroTreno,
      cat: (t.categoriaDescrizione || t.categoria || "").trim(),
      dest: t.destinazione,
      dep: t.orarioPartenza,
      depTxt: hhmm(t.orarioPartenza),
      arr: b.arrPlan,
      arrTxt: hhmm(b.arrPlan),
      delay,
      platform: t.binarioEffettivoPartenzaDescrizione || t.binarioProgrammatoPartenzaDescrizione || a.platform,
      platformChanged: !!(t.binarioEffettivoPartenzaDescrizione && t.binarioProgrammatoPartenzaDescrizione &&
        t.binarioEffettivoPartenzaDescrizione.trim() !== t.binarioProgrammatoPartenzaDescrizione.trim()),
      inStation: !!t.inStazione,
      departed: !!a.depReal || (!t.nonPartito && !!t.circolante && t.orarioPartenza < now - 6e4 && !t.inStazione),
      running: !!t.circolante || !t.nonPartito,
      cancelled,
      partial: ["PP", "SI", "SF"].includes(tipo),
      note: [j.subTitle, t.subTitle].filter(Boolean)[0] || null,
      last: j.stazioneUltimoRilevamento && j.stazioneUltimoRilevamento !== "--"
        ? { at: j.stazioneUltimoRilevamento, time: hhmm(j.oraUltimoRilevamento) } : null,
      stops: stops.slice(i, k + 1).map(stopInfo).map((s) => ({
        name: s.name, plan: hhmm(s === stops[i] ? s.depPlan : s.arrPlan) || hhmm(s.depPlan),
        passed: !!(s.arrReal || s.depReal), cancelled: s.cancelled,
      })),
    });
  }));
  out.sort((a, b) => a.dep - b.dep);
  return { from, to, updated: now, trains: out.slice(0, 12) };
}

// --- Avvisi: infomobilità e scioperi --------------------------------------
const strip = (s: string) => s.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/&amp;/g, "&")
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n)).replace(/\s+/g, " ").trim();

async function src(name: string, fn: () => Promise<Any[]>, items: Any[], dbg: Any) {
  try { const r = await fn(); items.push(...r); dbg[name] = r.length; } catch (e) { dbg[name] = String(e); }
}
async function ext(url: string) {
  const r = await fetch(url, { headers: { accept: "text/html,application/xml,*/*", "user-agent": UA } });
  if (!r.ok) throw new Error(url + " " + r.status);
  return r.text();
}
const AREA = /(veneto|venezia|mestre|treviso|portogruaro|caorle|oderzo|motta di livenza|nazional|tutta italia|intera rete)/i;

async function news() {
  return cached("news", 5 * 6e4, async () => {
    const items: Any[] = [];
    const dbg: Any = {};
    await Promise.all([
      src("infomobilita", async () => {
        const html = (await get(`/infomobilitaRSS/false`, true)) as string;
        return [...html.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].map((m) => {
          const title = strip(m[1].match(/<a[^>]*>([\s\S]*?)<\/a>/i)?.[1] || "");
          const date = strip(m[1].match(/<h4>([\s\S]*?)<\/h4>/i)?.[1] || "") || null;
          const text = strip(m[1].match(/info-text[^>]*>([\s\S]*?)<\/div>/i)?.[1] || "");
          return { src: "Infomobilità", title, text: text.slice(0, 600), date };
        });
      }, items, dbg),
      ...[
        ["rfi-veneto-live", "infomobilita.rss.updates.veneto.xml", false],
        ["rfi-veneto-avvisi", "infomobilita.rss.notices.veneto.xml", false],
        ["rfi-avvisi", "infomobilita.rss.notices.xml", true],
      ].map(([name, file, onlyStrikes]) => src(name as string, async () => {
        const xml = await ext("https://www.rfi.it/content/rfi/it/news-e-media/" + file);
        return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/gi)].slice(0, 30).map((m) => {
          const g = (t: string) => strip((m[1].match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)<\\/${t}>`, "i"))?.[1] || "").replace(/<!\[CDATA\[|\]\]>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/<[^>]+>/g, " "));
          const pd = g("pubDate");
          return { src: "RFI", title: g("title"), text: g("description").slice(0, 600), date: pd ? new Date(pd).getTime() || null : null, url: g("link") || null, veneto: !onlyStrikes };
        }).filter((x) => !onlyStrikes || /sciopero/i.test(x.title + " " + x.text));
      }, items, dbg)),
      src("mit", async () => {
        let html = "";
        for (const url of ["https://scioperi.mit.gov.it/scioperi", "https://scioperi.mit.gov.it/", "https://scioperi.mit.gov.it/scioperi?page=1"]) {
          try { html = await ext(url); if (/ferroviari/i.test(html)) break; } catch (_) { /* prova il prossimo */ }
        }
        if (!html) throw new Error("scioperi non raggiungibile");
        dbg.mitLen = html.length;
        const out: Any[] = [];
        for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
          const cells = [...row[1].matchAll(/<td[^>]*>([\s\S]*?)<\/td>/gi)].map((c) => strip(c[1]));
          const line = cells.filter(Boolean).join(" · ");
          if (cells.length > 6 && /ferroviari/i.test(line)) {
            const d = (x: string) => { const m = x.match(/(\d{2})\/(\d{2})\/(\d{4})/); return m ? Date.UTC(+m[3], +m[2] - 1, +m[1], 12) : null; };
            out.push({
              src: "Sciopero", strike: true, start: d(cells[0]), end: d(cells[1]) || d(cells[0]),
              union: cells[2], who: cells[4], duration: cells[5], scope: cells[6],
              title: `Sciopero ${cells[5] || ""} · ${cells[4] || ""}`.trim(), text: `${cells[2]} · ${cells[6]}`, date: d(cells[0]),
              veneto: /nazional|veneto/i.test(cells[6] || ""),
            });
          }
        }
        dbg.mitSample = out.slice(0, 2);
        return out;
      }, items, dbg),
    ]);
    const seen = new Set<string>();
    const list = items.filter((x) => x.title && !seen.has(x.title + x.text) && seen.add(x.title + x.text)).map((x) => ({
      ...x,
      strike: !!x.strike || /sciopero/i.test(x.title + " " + x.text),
      local: !!x.veneto || AREA.test(x.title + " " + x.text),
    }));
    return { items: list, dbg };
  });
}

// --- LeFrecce: orari programmati, giorni futuri, soluzioni con cambio e bus ----
const LF = "https://www.lefrecce.it/Channels.Website.BFF.WEB/website";
async function lf(path: string, body?: unknown) {
  const r = await fetch(LF + path, {
    method: body ? "POST" : "GET",
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": UA, "accept-language": "it-IT" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const t = await r.text();
  if (!r.ok) throw new Error(`lefrecce ${r.status} ${t.slice(0, 200)}`);
  return JSON.parse(t);
}
const VIAS = ["VENEZIA MESTRE"];
const lfId = (code: string) => 830000000 + Number(code.slice(1));
const p2 = (n: number) => String(n).padStart(2, "0");

// Data e ora locali di Roma
function romeParts(ms = Date.now()) {
  const l = new Date(ms + romeOffsetMin(new Date(ms)) * 6e4);
  return { y: l.getUTCFullYear(), m: l.getUTCMonth() + 1, d: l.getUTCDate(), h: l.getUTCHours(), min: l.getUTCMinutes(), wd: l.getUTCDay() };
}
const romeDate = (ms = Date.now()) => { const p = romeParts(ms); return `${p.y}-${p2(p.m)}-${p2(p.d)}`; };
const romeHM = (ms = Date.now()) => { const p = romeParts(ms); return `${p2(p.h)}:${p2(p.min)}`; };
function romeMidnight(date: string) {
  const [y, m, d] = date.split("-").map(Number);
  const guess = Date.UTC(y, m - 1, d);
  return guess - romeOffsetMin(new Date(guess + 12 * 3600e3)) * 6e4;
}
const addDays = (date: string, n: number) => romeDate(romeMidnight(date) + n * 864e5 + 12 * 3600e3);
const toMin = (hm: string) => { const [h, m] = hm.split(":").map(Number); return h * 60 + m; };
const normName = (s: string) => (s || "").toUpperCase().normalize("NFD").replace(/[^A-Z]+/g, " ").trim();

type Leg = { from: string; to: string; dep: number; arr: number; cat: string; acr: string; num: string; orig: string | null; bus: boolean; walk: boolean; replaces: string | null; live?: Any };
type Sol = { id: string; dep: number; arr: number; duration: string; changes: number; legs: Leg[]; bus: boolean; via: string | null; live?: boolean };

function normSol(s: Any): Sol | null {
  const legs: Leg[] = (s.nodes || []).map((n: Any) => {
    const tr = n.train || {};
    const cat = tr.trainCategory || tr.denomination || "";
    const walk = !n.train || /piedi/i.test(cat);
    const bus = tr.acronym === "BU" || /autobus|\bbus\b/i.test(cat);
    const rep = String(tr.description || "").match(/Treno\s+(\d+)\s+effettuato con bus/i);
    return {
      from: n.origin, to: n.destination, dep: Date.parse(n.departureTime), arr: Date.parse(n.arrivalTime),
      cat, acr: tr.acronym || "", num: String(tr.name || ""), orig: n.bdoOrigin || null, bus, walk, replaces: rep ? rep[1] : null,
    };
  });
  if (!legs.length || legs.some((l) => l.walk)) return null;
  const dep = Date.parse(s.departureTime), arr = Date.parse(s.arrivalTime);
  return {
    id: legs.map((l) => l.num).join("+") + "@" + dep, dep, arr, duration: s.duration || "", changes: legs.length - 1, legs,
    bus: legs.some((l) => l.bus), via: legs.length > 1 ? legs[0].to : null,
  };
}

// Tutte le soluzioni regionali (dirette o con un cambio) di un giorno, a partire da un orario
async function plan(from: string, to: string, date: string, startHM = "04:00", direct = false): Promise<Sol[]> {
  const today = date === romeDate();
  return cached(`plan:${from}:${to}:${date}:${startHM}:${direct}`, today ? 10 * 6e4 : 3 * 3600e3, async () => {
    const out = new Map<string, Sol>();
    let t = startHM;
    for (let page = 0; page < 9; page++) {
      const res = await lf("/ticket/solutions", {
        departureLocationId: lfId(from), arrivalLocationId: lfId(to), departureTime: `${date}T${t}:00.000`,
        adults: 1, children: 0,
        criteria: { frecceOnly: false, regionalOnly: true, noChanges: direct, order: "DEPARTURE_DATE", limit: 10, offset: 0 },
        advancedSearchRequest: { bestFare: false },
      });
      const sols = (res.solutions || []).map((x: Any) => x.solution).filter(Boolean);
      if (!sols.length) break;
      let last = 0;
      for (const raw of sols) {
        const s = normSol(raw);
        last = Math.max(last, Date.parse(raw.departureTime));
        if (!s || romeDate(s.dep) !== date || s.changes > 1) continue;
        if (s.changes === 1 && !VIAS.includes(normName(s.via || ""))) continue; // abbonamento: solo diretti o via Mestre
        if (!out.has(s.id)) out.set(s.id, s);
      }
      if (!last || romeDate(last) !== date) break;
      const next = romeHM(last + 6e4);
      if (toMin(next) <= toMin(t)) break;
      t = next;
    }
    return [...out.values()].sort((a, b) => a.dep - b.dep || a.arr - b.arr);
  });
}

// Stato in tempo reale di una tratta in treno
async function trainOrigin(num: string, date: string): Promise<{ orig: string; ms: number } | null> {
  return cached(`orig:${num}:${date}`, 6 * 3600e3, async () => {
    const txt = String(await get(`/cercaNumeroTrenoTrenoAutocomplete/${num}`, true));
    const rows = txt.split("\n").map((l) => l.split("|")[1]).filter(Boolean).map((x) => { const [, o, ms] = x.trim().split("-"); return { orig: o, ms: +ms }; });
    const mid = romeMidnight(date);
    return rows.find((r) => Math.abs(r.ms - mid) < 864e5 / 2) || rows[0] || null;
  });
}
async function liveLeg(l: Leg, date: string) {
  if (l.bus || !/^\d+$/.test(l.num)) return null;
  let j: Any = null;
  const mid = romeMidnight(date);
  if (l.orig) j = await journey(l.orig, +l.num, mid).catch(() => null);
  if (!j?.fermate?.length) {
    const o = await trainOrigin(l.num, date).catch(() => null);
    if (o) j = await journey(o.orig, +l.num, o.ms).catch(() => null);
  }
  const stops: Any[] = j?.fermate || [];
  if (!stops.length) return null;
  const i = stops.findIndex((f) => normName(f.stazione) === normName(l.from));
  const k = stops.findIndex((f) => normName(f.stazione) === normName(l.to));
  const a = i >= 0 ? stops[i] : null, b = k >= 0 ? stops[k] : null;
  const departed = !!a?.partenzaReale;
  const delay = departed ? (a.ritardoPartenza ?? a.ritardo ?? j.ritardo ?? 0) : (j.ritardo ?? 0);
  const platEff = a?.binarioEffettivoPartenzaDescrizione?.trim(), platProg = a?.binarioProgrammatoPartenzaDescrizione?.trim();
  return {
    delay: delay || 0,
    platform: platEff || platProg || null,
    platformChanged: !!(platEff && platProg && platEff !== platProg),
    cancelled: j.tipoTreno === "ST" || j.provvedimento === 1 || a?.actualFermataType === 3 || b?.actualFermataType === 3,
    partial: ["PP", "SI", "SF"].includes(j.tipoTreno),
    departed, arrived: !!b?.arrivoReale,
    running: !!j.oraUltimoRilevamento,
    note: j.subTitle || null,
    last: j.stazioneUltimoRilevamento && j.stazioneUltimoRilevamento !== "--" ? { at: j.stazioneUltimoRilevamento, time: hhmm(j.oraUltimoRilevamento) } : null,
    stops: i >= 0 && k > i ? stops.slice(i, k + 1).map((f: Any, x: number) => ({
      name: f.stazione, plan: hhmm(x === 0 ? (f.partenza_teorica || f.programmata) : (f.arrivo_teorico || f.programmata)),
      passed: !!(f.arrivoReale || f.partenzaReale), cancelled: f.actualFermataType === 3,
    })) : [],
  };
}

async function day(from: string, to: string, date: string) {
  const now = Date.now();
  const today = date === romeDate(now);
  const start = today ? romeHM(Math.max(romeMidnight(date) + 4 * 3600e3, now - 45 * 6e4)) : "04:00";
  let sols = await plan(from, to, date, start);
  if (today) {
    // Aggiunge lo stato in tempo reale alle soluzioni delle prossime ore
    const soon = sols.filter((s) => s.dep < now + 4 * 3600e3).slice(0, 14);
    await Promise.all(soon.flatMap((s) => s.legs.map(async (l) => {
      l.live = await cached(`live:${l.num}:${l.from}:${date}`, 50e3, () => liveLeg(l, date)).catch(() => null);
    })));
    for (const s of soon) s.live = true;
    // Treni diretti in ritardo non più restituiti dall'orario: li recupera dal tabellone di partenza
    try {
      const live = await trains(from, to);
      for (const t of live.trains) {
        if (sols.some((s) => s.legs.some((l) => l.num === String(t.num)))) continue;
        sols.push({
          id: `${t.num}@${t.dep}`, dep: t.dep, arr: t.arr, duration: "", changes: 0, via: null, bus: false, live: true,
          legs: [{ from: pretty(NAMES[from] || from), to: pretty(NAMES[to] || to), dep: t.dep, arr: t.arr, cat: t.cat === "REG" ? "Regionale" : t.cat, acr: t.cat, num: String(t.num), orig: null, bus: false, walk: false, replaces: null,
            live: { delay: t.delay, platform: t.platform, platformChanged: t.platformChanged, cancelled: t.cancelled, partial: t.partial, departed: t.departed, running: t.running, note: t.note, last: t.last, stops: t.stops } }],
        });
      }
    } catch (_) { /* il tabellone è un di più */ }
    sols = sols.filter((s) => {
      const l0 = s.legs[0];
      const eta = s.dep + ((l0.live?.delay || 0) * 6e4);
      return eta > now - 2 * 6e4 && !l0.live?.departed;
    }).sort((a, b) => a.dep - b.dep || a.arr - b.arr);
  }
  return { from, to, date, today, updated: now, solutions: sols };
}
const pretty = (s: string) => (s || "").toLowerCase().replace(/(^|[\s\-'.(])\p{L}/gu, (m) => m.toUpperCase());

// --- Cambi d'orario nei prossimi giorni (bus sostitutivi, treni che spariscono) ---
const FESTIVI = ["01-01", "01-06", "04-25", "05-01", "06-02", "08-15", "11-01", "12-08", "12-25", "12-26"];
function dayType(date: string) {
  const wd = new Date(date + "T12:00:00Z").getUTCDay();
  if (wd === 0 || FESTIVI.includes(date.slice(5))) return "festivo";
  return wd === 6 ? "sabato" : "feriale";
}
async function changes(a: string, b: string, days = 8) {
  return cached(`chg:${a}:${b}:${days}:${romeDate()}`, 3 * 3600e3, async () => {
    const start = romeDate();
    const dates = Array.from({ length: days }, (_, i) => addDays(start, i));
    const out: Any[] = [];
    for (const [from, to] of [[a, b], [b, a]]) {
      const plans = await Promise.all(dates.map((d) => plan(from, to, d, "04:00", true).catch(() => null)));
      const byType: Record<string, Map<string, { n: number; dep: string }>> = {};
      const typeDays: Record<string, number> = {};
      dates.forEach((d, i) => {
        if (!plans[i]) return;
        const ty = dayType(d); typeDays[ty] = (typeDays[ty] || 0) + 1;
        const m = byType[ty] ||= new Map();
        for (const s of plans[i]!) for (const l of s.legs) {
          const key = l.bus ? l.replaces : l.num;
          if (!key) continue;
          const e = m.get(key) || { n: 0, dep: hhmm(l.dep)! }; e.n++; m.set(key, e);
        }
      });
      dates.forEach((d, i) => {
        const p = plans[i]; if (!p) return;
        for (const s of p) for (const l of s.legs) if (l.bus) {
          out.push({ date: d, from, to, kind: "bus", num: l.replaces || l.num, dep: hhmm(l.dep), arr: hhmm(l.arr), bus: l.num,
            text: l.replaces ? `Treno ${l.replaces} delle ${hhmm(l.dep)} sostituito da bus ${l.num}` : `Solo bus: corsa delle ${hhmm(l.dep)} (${l.num})` });
        }
        const ty = dayType(d);
        if ((typeDays[ty] || 0) < 2) return;
        const present = new Set(p.flatMap((s) => s.legs.map((l) => l.bus ? l.replaces : l.num)).filter(Boolean) as string[]);
        for (const [num, e] of byType[ty]) {
          if (e.n >= Math.ceil(typeDays[ty] / 2) && !present.has(num)) {
            out.push({ date: d, from, to, kind: "missing", num, dep: e.dep, text: `Treno ${num} delle ${e.dep} non in orario` });
          }
        }
      });
    }
    return out.sort((x, y) => x.date.localeCompare(y.date) || String(x.dep).localeCompare(String(y.dep)));
  });
}

// --- Notifiche push (iscrizioni salvate nello schema "treno") ------------------
let _sql: Any = null;
const db = () => (_sql ||= postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 }));
async function conf(key: string, make?: () => string) {
  const r = await db()`select value from treno.config where key = ${key}`;
  if (r.length) return r[0].value as string;
  if (!make) return null;
  const v = make();
  await db()`insert into treno.config (key, value) values (${key}, ${v}) on conflict (key) do nothing`;
  return (await db()`select value from treno.config where key = ${key}`)[0].value as string;
}
async function vapid() {
  return cached("vapid", 3600e3, async () => {
    let pair = await conf("vapid");
    if (!pair) { const k = webpush.generateVAPIDKeys(); pair = await conf("vapid", () => JSON.stringify(k)); }
    return JSON.parse(pair!) as { publicKey: string; privateKey: string };
  });
}
async function push(row: Any, msg: Any) {
  const k = await vapid();
  try {
    await webpush.sendNotification(row.sub, JSON.stringify(msg), {
      vapidDetails: { subject: "https://keiopuxz.github.io/treno/", publicKey: k.publicKey, privateKey: k.privateKey }, TTL: 1800,
    });
    return true;
  } catch (e) {
    const code = (e as Any).statusCode;
    if (code === 404 || code === 410) await db()`delete from treno.subs where endpoint = ${row.endpoint}`;
    return false;
  }
}
async function once(key: string) {
  const r = await db()`insert into treno.sent (key) values (${key}) on conflict do nothing returning key`;
  return r.length > 0;
}
const DEF = { home: "S03200", work: "S02712", days: [1, 2, 3, 4, 5], out: ["06:00", "09:00"], back: ["16:00", "19:30"], digest: "20:30" };
const NAMES: Record<string, string> = { S03200: "Portogruaro", S02712: "Treviso", S02589: "Mestre", S02593: "Venezia S.L." };
const nm = (c: string) => NAMES[c] || c;

async function tick() {
  const subs = await db()`select endpoint, sub, prefs from treno.subs`;
  const now = Date.now(), today = romeDate(now), nowM = toMin(romeHM(now)), wd = romeParts(now).wd;
  let sent = 0;
  for (const row of subs) {
    const p = { ...DEF, ...(row.prefs || {}) };
    const id = String(row.endpoint).slice(-24);
    const send = async (key: string, msg: Any) => { if (await once(id + "|" + key)) { if (await push(row, msg)) sent++; } };
    if (p.days.includes(wd)) {
      for (const [win, from, to] of [[p.out, p.home, p.work], [p.back, p.work, p.home]] as [string[], string, string][]) {
        if (nowM < toMin(win[0]) - 45 || nowM > toMin(win[1])) continue;
        const d = await day(from, to, today);
        const soon = d.solutions.filter((s) => s.dep > now - 5 * 6e4 && s.dep < now + 70 * 6e4 && toMin(romeHM(s.dep)) >= toMin(win[0]) && toMin(romeHM(s.dep)) <= toMin(win[1]));
        for (const s of soon) for (const l of s.legs) {
          const what = `${hhmm(l.dep)} ${nm(from)}→${nm(to)}`;
          const url = `./?from=${from}&to=${to}`;
          if (l.bus) await send(`bus:${today}:${l.num}`, { title: "Oggi c'è il bus", body: `La corsa delle ${hhmm(l.dep)} da ${pretty(l.from)} è un bus (${l.num}).`, tag: "bus" + l.num, url });
          const v = l.live; if (!v) continue;
          if (v.cancelled) await send(`c:${today}:${l.num}`, { title: "Treno cancellato", body: `Il treno ${l.num} delle ${what} è cancellato.`, tag: "c" + l.num, url });
          else if (v.delay >= 5) {
            const b = Math.floor(v.delay / 5) * 5;
            await send(`d:${today}:${l.num}:${b}`, { title: `Ritardo +${v.delay} min`, body: `Il treno ${l.num} delle ${what} viaggia con ${v.delay} minuti di ritardo.`, tag: "d" + l.num, url });
          }
          if (v.platformChanged) await send(`p:${today}:${l.num}:${v.platform}`, { title: `Cambio binario: ${v.platform}`, body: `Il treno ${l.num} delle ${hhmm(l.dep)} parte dal binario ${v.platform} a ${pretty(l.from)}.`, tag: "p" + l.num, url });
        }
      }
    }
    // Riepilogo serale: cambi d'orario in arrivo e scioperi
    if (nowM >= toMin(p.digest) && nowM < toMin(p.digest) + 10) {
      const lines: string[] = [];
      const ch = await changes(p.home, p.work).catch(() => []);
      for (const c of ch) {
        if (c.date === today) continue;
        const wdC = new Date(c.date + "T12:00:00Z").getUTCDay();
        if (!p.days.includes(wdC)) continue;
        const win = c.from === p.home ? p.out : p.back;
        if (toMin(c.dep) < toMin(win[0]) - 60 || toMin(c.dep) > toMin(win[1]) + 60) continue;
        if (await once(`${id}|chg:${c.date}:${c.from}:${c.num}:${c.kind}`)) {
          const dl = new Date(c.date + "T12:00:00Z").toLocaleDateString("it-IT", { weekday: "short", day: "numeric", month: "numeric", timeZone: "UTC" });
          lines.push(`${dl}: ${c.text} (${nm(c.from)}→${nm(c.to)})`);
        }
      }
      const n = await news().catch(() => ({ items: [] as Any[] }));
      for (const x of n.items.filter((x: Any) => x.src === "Sciopero" && x.veneto && x.start && x.start - now < 3 * 864e5 && x.end > now - 864e5)) {
        if (await once(`${id}|s:${x.start}:${x.union}`)) lines.push(`Sciopero ${new Date(x.start).toLocaleDateString("it-IT", { weekday: "short", day: "numeric", month: "numeric" })}: ${pretty(x.who || "")}, ${x.duration || ""}`);
      }
      if (lines.length) {
        if (await push(row, { title: lines.length === 1 ? "Novità sui tuoi treni" : `${lines.length} novità sui tuoi treni`, body: lines.slice(0, 4).join("\n") + (lines.length > 4 ? `\n…e altre ${lines.length - 4}` : ""), tag: "digest", url: "./#cambi" })) sent++;
      }
    }
  }
  await db()`delete from treno.sent where at < now() - interval '10 days'`;
  return { subs: subs.length, sent };
}

// --- Server -------------------------------------------------------------------
const json = (b: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(b), { status, headers: { ...CORS, "content-type": "application/json; charset=utf-8", ...extra } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const u = new URL(req.url);
  const q = (k: string, d = "") => u.searchParams.get(k) || d;
  const op = q("op", "trains");
  try {
    switch (op) {
      case "trains": return json(await trains(q("from", "S03200"), q("to", "S02712")), 200, { "cache-control": "public, max-age=30" });
      case "day": return json(await day(q("from", "S03200"), q("to", "S02712"), q("date", romeDate())), 200, { "cache-control": "public, max-age=30" });
      case "changes": return json({ items: await changes(q("a", "S03200"), q("b", "S02712"), Math.min(14, +q("days", "8"))) }, 200, { "cache-control": "public, max-age=600" });
      case "news": { const n = await news(); return json(q("debug") ? n : { items: n.items }, 200, { "cache-control": "public, max-age=120" }); }
      case "station": return json(await station(q("q")));
      case "raw": return json({ raw: String(await get(q("p", "/"), true)).slice(0, 8000) });
      case "lfraw": return json(await lf(q("p", "/"), q("b") ? JSON.parse(q("b")) : undefined));
      case "vapid": return json({ publicKey: (await vapid()).publicKey });
      case "subscribe": {
        const b = await req.json();
        if (!b?.sub?.endpoint || !/^https:\/\//.test(b.sub.endpoint)) return json({ error: "iscrizione non valida" }, 400);
        const prefs = { ...DEF, ...(b.prefs || {}) };
        await db()`insert into treno.subs (endpoint, sub, prefs) values (${b.sub.endpoint}, ${db().json(b.sub)}, ${db().json(prefs)})
          on conflict (endpoint) do update set sub = excluded.sub, prefs = excluded.prefs, seen_at = now()`;
        return json({ ok: true });
      }
      case "unsubscribe": {
        const b = await req.json();
        await db()`delete from treno.subs where endpoint = ${b?.endpoint || ""}`;
        return json({ ok: true });
      }
      case "test": {
        const b = await req.json();
        const r = await db()`select endpoint, sub from treno.subs where endpoint = ${b?.endpoint || ""}`;
        if (!r.length) return json({ error: "non iscritto" }, 404);
        return json({ ok: await push(r[0], { title: "Notifiche attive", body: "Ti avviso di ritardi, cancellazioni, cambi binario, bus e scioperi.", tag: "hello" }) });
      }
      case "tick": {
        const tok = await conf("tick_token");
        if (!tok || req.headers.get("x-tick") !== tok) return json({ error: "no" }, 403);
        return json(await tick());
      }
      default: return json({ error: "op sconosciuta" }, 400);
    }
  } catch (e) {
    return json({ error: String((e as Error).message || e) }, 502);
  }
});
