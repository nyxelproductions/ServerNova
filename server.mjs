// Nova KI Server: fragt Tavily Search, vergleicht mehrere Treffer, speichert Fragen und Ergebnisse.
// Keine IP-Adressen werden gespeichert. Umgebung: TAVILY_API_KEY, ADMIN_TOKEN, DATA_DIR (optional), PORT (optional).
import { createServer } from "node:http";
import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

const DATA_DIR = process.env.DATA_DIR || "./data";
const LOG = join(DATA_DIR, "log.jsonl");
const KB = join(DATA_DIR, "kb.json");
const MIN_AGREE = 2;
const STOP = new Set(["der", "die", "das", "den", "dem", "des", "ein", "eine", "und", "oder", "ist", "sind", "war", "wie", "was", "wer", "wo", "wann", "warum", "kann", "mir", "dir", "ich", "du", "es", "bitte", "mal", "noch", "für", "von", "zu", "in", "im", "an", "am", "auf", "mit", "mein", "meine", "dein", "deine", "the", "and", "is", "of", "to"]);

const norm = (s) => String(s || "").toLowerCase().replace(/<[^>]*>/g, " ").replace(/[^\wäöüß\s]/g, " ").replace(/\s+/g, " ").trim();
const tokens = (s) => new Set(norm(s).split(" ").filter((w) => w.length > 2 && !STOP.has(w)));

// Wählt die Aussage mit den meisten Frage-Wörtern und zählt, wie viele andere Quellen sie bestätigen.
export function pickAnswer(question, results) {
  const q = tokens(question);
  const items = results.map((r) => ({ ...r, text: `${r.title} ${r.description || ""}` }));
  let best = null;
  for (const it of items) {
    const t = tokens(it.text);
    const score = [...q].filter((w) => t.has(w)).length;
    if (!best || score > best.score) best = { ...it, score, t };
  }
  if (!best || best.score === 0) return { sure: false, sources: items.map((i) => i.url) };
  const agree = items.filter((it) => {
    const t = tokens(it.text);
    const common = [...best.t].filter((w) => t.has(w)).length;
    return common / Math.max(1, best.t.size) >= 0.3;
  });
  const sure = agree.length >= MIN_AGREE;
  return { sure, answer: best.description || best.title, sources: agree.map((a) => a.url), agree: agree.length };
}

async function search(q) {
  const key = process.env.TAVILY_API_KEY;
  if (!key) throw new Error("TAVILY_API_KEY fehlt");
  const res = await fetch("https://api.tavily.com/search", {
    method: "POST",
    headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query: q, max_results: 5, search_depth: "basic" }),
  });
  if (!res.ok) throw new Error(`Tavily ${res.status}`);
  const data = await res.json();
  return (data.results || []).map((r) => ({ title: norm(r.title), url: r.url, description: norm(r.content) }));
}

function readKb() { return existsSync(KB) ? JSON.parse(readFileSync(KB, "utf8")) : {}; }

async function ask(q) {
  const key = norm(q);
  const kb = readKb();
  if (kb[key]) return { ...kb[key], cached: true };
  const res = pickAnswer(q, await search(q));
  if (res.sure) { kb[key] = { answer: res.answer, sources: res.sources }; mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(KB, JSON.stringify(kb, null, 2)); }
  return res;
}

// Eingebauter Test: läuft mit "node server.mjs --selftest" ohne Schlüssel.
if (process.argv[2] === "--selftest") {
  const r = pickAnswer("wer ist Albert Einstein", [
    { title: "Albert Einstein", url: "a", description: "Albert Einstein war ein theoretischer Physiker." },
    { title: "Einstein", url: "b", description: "Albert Einstein war ein deutsch-amerikanischer Physiker." },
    { title: "Kochen", url: "c", description: "Rezepte für Suppen." },
  ]);
  if (!r.sure || r.agree < 2) { console.error("SELFTEST FEHLGESCHLAGEN", r); process.exit(1); }
  console.log("Selbsttest OK:", r.agree, "Quellen bestätigen");
  process.exit(0);
}

const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOW_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Admin-Token");
  if (req.method === "OPTIONS") return res.end();
  const u = new URL(req.url, "http://x");
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };

  if (u.pathname === "/api/ask") {
    const q = (u.searchParams.get("q") || "").slice(0, 200).trim();
    if (!q) return send(400, { error: "q fehlt" });
    try {
      const result = await ask(q);
      mkdirSync(DATA_DIR, { recursive: true });
      appendFileSync(LOG, JSON.stringify({ t: new Date().toISOString(), q, sure: result.sure }) + "\n");
      return send(200, result);
    } catch (e) {
      return send(502, { error: String(e.message || e) });
    }
  }

  if (u.pathname === "/api/logs") {
    if (!process.env.ADMIN_TOKEN || req.headers["x-admin-token"] !== process.env.ADMIN_TOKEN) return send(401, { error: "nicht erlaubt" });
    res.writeHead(200, { "Content-Type": "application/x-ndjson" });
    return res.end(existsSync(LOG) ? readFileSync(LOG, "utf8") : "");
  }

  send(404, { error: "nicht gefunden" });
});

server.listen(process.env.PORT || 3000, () => console.log(`Nova-Server läuft auf Port ${process.env.PORT || 3000}`));
