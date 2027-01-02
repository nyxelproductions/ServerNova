// Nova KI Server: Google-Login, Konten mit Sperre, Suche über Tavily, Admin-Routen.
// Keine IP-Adressen werden gespeichert. Umgebung: TAVILY_API_KEY, ADMIN_TOKEN, GOOGLE_CLIENT_ID,
// DATA_DIR (optional), PORT (optional), ALLOW_ORIGIN (optional).
import { createServer } from "node:http";
import { appendFileSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomBytes } from "node:crypto";

const DATA_DIR = process.env.DATA_DIR || "./data";
const LOG = join(DATA_DIR, "log.jsonl");
const KB = join(DATA_DIR, "kb.json");
const ACC = join(DATA_DIR, "accounts.json");
const MIN_AGREE = 2;
const STOP = new Set(["der", "die", "das", "den", "dem", "des", "ein", "eine", "und", "oder", "ist", "sind", "war", "wie", "was", "wer", "wo", "wann", "warum", "kann", "mir", "dir", "ich", "du", "es", "bitte", "mal", "noch", "für", "von", "zu", "in", "im", "an", "am", "auf", "mit", "mein", "meine", "dein", "deine", "the", "and", "is", "of", "to"]);

const norm = (s) => String(s || "").toLowerCase().replace(/<[^>]*>/g, " ").replace(/[^\wäöüß\s]/g, " ").replace(/\s+/g, " ").trim();
const tokens = (s) => new Set(norm(s).split(" ").filter((w) => w.length > 2 && !STOP.has(w)));
const sha = (s) => createHash("sha256").update(s).digest("hex");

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

// Nur Antworten von diesen Seiten zählen; Unbekanntes wird verworfen.
const TRUSTED = ["wikipedia.org", "britannica.com", "bpb.de", "tagesschau.de", "dwds.de"];
export function isTrusted(url) {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return TRUSTED.some((d) => host === d || host.endsWith("." + d));
  } catch { return false; }
}

// ---------- Konten ----------
export const emptyAccounts = () => ({ users: {}, sessions: {} });
export function readAccounts() { return existsSync(ACC) ? JSON.parse(readFileSync(ACC, "utf8")) : emptyAccounts(); }
function writeAccounts(a) { mkdirSync(DATA_DIR, { recursive: true }); writeFileSync(ACC, JSON.stringify(a, null, 2)); }

// Legt ein Konto an oder aktualisiert es. Gesperrte Konten bleiben gesperrt.
export function upsertUser(acc, p) {
  const now = new Date().toISOString();
  const u = acc.users[p.sub] || { id: p.sub, created: now, asks: 0, banned: false };
  Object.assign(u, { email: p.email, name: p.name || "", picture: p.picture || "", lastSeen: now });
  acc.users[p.sub] = u;
  return u;
}

export function userForToken(acc, token) {
  if (!token) return null;
  const uid = acc.sessions[sha(token)];
  return (uid && acc.users[uid]) || null;
}

export function setBanned(acc, id, banned) {
  const u = acc.users[id];
  if (!u) return false;
  u.banned = !!banned;
  if (banned) for (const [h, uid] of Object.entries(acc.sessions)) if (uid === id) delete acc.sessions[h];
  return true;
}

// Prüft das Google-ID-Token direkt bei Google (keine Zusatzbibliothek nötig).
async function verifyGoogle(credential) {
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  if (!r.ok) return null;
  const t = await r.json();
  if (!process.env.GOOGLE_CLIENT_ID || t.aud !== process.env.GOOGLE_CLIENT_ID) return null;
  if (String(t.email_verified) !== "true" || !t.sub) return null;
  if (Number(t.exp) * 1000 < Date.now()) return null;
  return t;
}

// ---------- Suche ----------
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
  return (data.results || []).filter((r) => isTrusted(r.url)).map((r) => ({ title: norm(r.title), url: r.url, description: norm(r.content) }));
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
  if (!r.sure || r.agree < 2) { console.error("SELFTEST FEHLGESCHLAGEN (Antwort)", r); process.exit(1); }
  if (!isTrusted("https://de.wikipedia.org/wiki/X") || isTrusted("https://urbandictionary.com/x")) { console.error("SELFTEST FEHLGESCHLAGEN (Quellen)"); process.exit(1); }

  const acc = emptyAccounts();
  const u = upsertUser(acc, { sub: "1", email: "a@b.de", name: "A" });
  acc.sessions[sha("tok")] = "1";
  if (userForToken(acc, "tok") !== u) { console.error("SELFTEST FEHLGESCHLAGEN (Sitzung)"); process.exit(1); }
  setBanned(acc, "1", true);
  if (!acc.users["1"].banned || userForToken(acc, "tok")) { console.error("SELFTEST FEHLGESCHLAGEN (Sperre)"); process.exit(1); }
  upsertUser(acc, { sub: "1", email: "a@b.de", name: "A" });
  if (!acc.users["1"].banned) { console.error("SELFTEST FEHLGESCHLAGEN (Sperre bleibt nach Login)"); process.exit(1); }
  console.log("Selbsttest OK:", r.agree, "Quellen bestätigen; Quellenfilter, Konten und Sperre geprüft");
  process.exit(0);
}

// ---------- HTTP ----------
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 10000) { reject(new Error("zu groß")); req.destroy(); } });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { reject(new Error("kein JSON")); } });
  });
}

const bearer = (req) => (req.headers.authorization || "").replace(/^Bearer /, "");
const isAdmin = (req) => !!process.env.ADMIN_TOKEN && req.headers["x-admin-token"] === process.env.ADMIN_TOKEN;

const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOW_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  if (req.method === "OPTIONS") return res.end();
  const u = new URL(req.url, "http://x");
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };

  try {
    // Google-Login: Google-ID-Token gegen Sitzung tauschen
    if (u.pathname === "/api/login" && req.method === "POST") {
      const { credential } = await readJson(req);
      const g = credential && (await verifyGoogle(credential));
      if (!g) return send(401, { error: "Google-Anmeldung ungültig" });
      const acc = readAccounts();
      const user = upsertUser(acc, { sub: g.sub, email: g.email, name: g.name, picture: g.picture });
      if (user.banned) { writeAccounts(acc); return send(403, { error: "Konto gesperrt" }); }
      const token = randomBytes(32).toString("hex");
      acc.sessions[sha(token)] = user.id;
      writeAccounts(acc);
      return send(200, { token, user: { name: user.name, email: user.email, picture: user.picture } });
    }

    if (u.pathname === "/api/me") {
      const user = userForToken(readAccounts(), bearer(req));
      if (!user) return send(401, { error: "nicht angemeldet" });
      if (user.banned) return send(403, { error: "Konto gesperrt" });
      return send(200, { name: user.name, email: user.email, picture: user.picture });
    }

    if (u.pathname === "/api/ask") {
      const acc = readAccounts();
      const user = userForToken(acc, bearer(req));
      if (!user) return send(401, { error: "nicht angemeldet" });
      if (user.banned) return send(403, { error: "Konto gesperrt" });
      const q = (u.searchParams.get("q") || "").slice(0, 200).trim();
      if (!q) return send(400, { error: "q fehlt" });
      const result = await ask(q);
      user.asks = (user.asks || 0) + 1; user.lastSeen = new Date().toISOString();
      writeAccounts(acc);
      mkdirSync(DATA_DIR, { recursive: true });
      appendFileSync(LOG, JSON.stringify({ t: user.lastSeen, uid: user.id, q, sure: result.sure }) + "\n");
      return send(200, result);
    }

    if (u.pathname === "/api/admin/users") {
      if (!isAdmin(req)) return send(401, { error: "nicht erlaubt" });
      const list = Object.values(readAccounts().users)
        .map(({ id, email, name, created, lastSeen, asks, banned }) => ({ id, email, name, created, lastSeen, asks: asks || 0, banned: !!banned }))
        .sort((a, b) => (b.created > a.created ? 1 : -1));
      return send(200, list);
    }

    if (u.pathname === "/api/admin/ban" && req.method === "POST") {
      if (!isAdmin(req)) return send(401, { error: "nicht erlaubt" });
      const { id, banned } = await readJson(req);
      const acc = readAccounts();
      if (!setBanned(acc, String(id), banned)) return send(404, { error: "Konto nicht gefunden" });
      writeAccounts(acc);
      return send(200, { ok: true });
    }

    if (u.pathname === "/api/logs") {
      if (!isAdmin(req)) return send(401, { error: "nicht erlaubt" });
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      return res.end(existsSync(LOG) ? readFileSync(LOG, "utf8") : "");
    }

    send(404, { error: "nicht gefunden" });
  } catch (e) {
    send(502, { error: String(e.message || e) });
  }
});

server.listen(process.env.PORT || 3000, () => console.log(`Nova-Server läuft auf Port ${process.env.PORT || 3000}`));
