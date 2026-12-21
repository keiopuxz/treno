// Treno: proxy leggero verso ViaggiaTreno per l'app "Treno" (solo lettura, nessun dato utente).
const VT = "https://www.viaggiatreno.it/infomobilita/resteasy/viaggiatreno";
const CORS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, OPTIONS",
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
        const html = await ext("https://scioperi.mit.gov.it/");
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

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: CORS });
  const u = new URL(req.url);
  const op = u.searchParams.get("op") || "trains";
  try {
    let body: unknown;
    if (op === "trains") {
      body = await trains(u.searchParams.get("from") || "S03200", u.searchParams.get("to") || "S02712");
    } else if (op === "news") { const n = await news(); body = u.searchParams.get("debug") ? n : { items: n.items }; }
    else if (op === "raw") body = { raw: String(await get(u.searchParams.get("p") || "/", true)).slice(0, 8000) };
    else if (op === "station") body = await station(u.searchParams.get("q") || "");
    else return new Response(JSON.stringify({ error: "op sconosciuta" }), { status: 400, headers: { ...CORS, "content-type": "application/json" } });
    return new Response(JSON.stringify(body), {
      headers: { ...CORS, "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=30" },
    });
  } catch (e) {
    return new Response(JSON.stringify({ error: String((e as Error).message || e) }), {
      status: 502, headers: { ...CORS, "content-type": "application/json" },
    });
  }
});
