// Nova KI Server: Google-Login, Multichat, Konten mit Sperre, Suche über Tavily.
// Daten liegen in Supabase (Postgres). Keine IP-Adressen werden gespeichert.
// Umgebung: TAVILY_API_KEY, ADMIN_TOKEN, GOOGLE_CLIENT_ID, SUPABASE_URL, SUPABASE_SERVICE_KEY,
// PORT (optional), ALLOW_ORIGIN (optional).
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";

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

// ---------- Supabase (REST, ohne Zusatzbibliothek) ----------
// Der Service-Key umgeht die Zeilensicherheit. Er darf nur auf dem Server liegen.
async function db(path, { method = "GET", body, prefer } = {}) {
  const url = process.env.SUPABASE_URL, key = process.env.SUPABASE_SERVICE_KEY;
  if (!url || !key) throw new Error("SUPABASE_URL oder SUPABASE_SERVICE_KEY fehlt");
  const headers = { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json" };
  if (prefer) headers.Prefer = prefer;
  const r = await fetch(`${url}/rest/v1/${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  if (!r.ok) throw new Error(`DB ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const text = await r.text();
  return text ? JSON.parse(text) : null;
}
const enc = encodeURIComponent;

// Prüft das Google-ID-Token direkt bei Google.
async function verifyGoogle(credential) {
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  if (!r.ok) return null;
  const t = await r.json();
  if (!process.env.GOOGLE_CLIENT_ID || t.aud !== process.env.GOOGLE_CLIENT_ID) return null;
  if (String(t.email_verified) !== "true" || !t.sub) return null;
  if (Number(t.exp) * 1000 < Date.now()) return null;
  return t;
}

// Sitzung aus dem Bearer-Token bestimmen. Liefert den Nutzer oder null.
async function userFromRequest(req) {
  const token = (req.headers.authorization || "").replace(/^Bearer /, "");
  if (!token) return null;
  const s = await db(`sessions?token_hash=eq.${sha(token)}&select=user_id`);
  if (!s.length) return null;
  const u = await db(`users?id=eq.${enc(s[0].user_id)}&select=*`);
  return u[0] || null;
}

// ---------- Suche (mit Cache in Supabase) ----------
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

async function ask(q) {
  const key = norm(q);
  const cached = await db(`search_cache?key=eq.${enc(key)}&select=answer,sources`);
  if (cached.length) return { sure: true, answer: cached[0].answer, sources: cached[0].sources, agree: cached[0].sources.length, cached: true };
  const res = pickAnswer(q, await search(q));
  if (res.sure) await db("search_cache", { method: "POST", body: { key, answer: res.answer, sources: res.sources }, prefer: "resolution=merge-duplicates" });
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
  console.log("Selbsttest OK:", r.agree, "Quellen bestätigen; Quellenfilter geprüft");
  process.exit(0);
}

// ---------- HTTP ----------
function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (c) => { body += c; if (body.length > 20000) { reject(new Error("zu groß")); req.destroy(); } });
    req.on("end", () => { try { resolve(JSON.parse(body || "{}")); } catch { reject(new Error("kein JSON")); } });
  });
}

const isAdmin = (req) => !!process.env.ADMIN_TOKEN && req.headers["x-admin-token"] === process.env.ADMIN_TOKEN;
const publicUser = (u) => ({ name: u.name, email: u.email, picture: u.picture });

const server = createServer(async (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", process.env.ALLOW_ORIGIN || "*");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-Admin-Token");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  if (req.method === "OPTIONS") return res.end();
  const u = new URL(req.url, "http://x");
  const path = u.pathname;
  const send = (code, obj) => { res.writeHead(code, { "Content-Type": "application/json; charset=utf-8" }); res.end(JSON.stringify(obj)); };

  try {
    // Google-Login: Google-ID-Token gegen Sitzung tauschen
    if (path === "/api/login" && req.method === "POST") {
      const { credential } = await readJson(req);
      const g = credential && (await verifyGoogle(credential));
      if (!g) return send(401, { error: "Google-Anmeldung ungültig" });
      const now = new Date().toISOString();
      // Name/E-Mail aktualisieren; Sperre und Zähler bleiben erhalten (nicht mit gesendet)
      await db("users?on_conflict=id", { method: "POST", prefer: "resolution=merge-duplicates", body: { id: g.sub, email: g.email, name: g.name || "", picture: g.picture || "", last_seen: now } });
      const [user] = await db(`users?id=eq.${enc(g.sub)}&select=*`);
      if (user.banned) return send(403, { error: "Konto gesperrt" });
      const token = randomBytes(32).toString("hex");
      await db("sessions", { method: "POST", body: { token_hash: sha(token), user_id: g.sub } });
      return send(200, { token, user: publicUser(user) });
    }

    if (path === "/api/me") {
      const user = await userFromRequest(req);
      if (!user) return send(401, { error: "nicht angemeldet" });
      if (user.banned) return send(403, { error: "Konto gesperrt" });
      return send(200, publicUser(user));
    }

    // Ab hier: nur angemeldete, nicht gesperrte Nutzer
    if (path.startsWith("/api/chats")) {
      const user = await userFromRequest(req);
      if (!user) return send(401, { error: "nicht angemeldet" });
      if (user.banned) return send(403, { error: "Konto gesperrt" });
      const parts = path.split("/").filter(Boolean); // ["api","chats",id?,"messages"?]
      const chatId = parts[2];

      if (parts.length === 2 && req.method === "GET") {
        return send(200, await db(`chats?user_id=eq.${enc(user.id)}&select=id,title,updated_at&order=updated_at.desc`));
      }
      if (parts.length === 2 && req.method === "POST") {
        const body = await readJson(req);
        const title = String(body.title || "Neuer Chat").slice(0, 80);
        const [chat] = await db("chats", { method: "POST", prefer: "return=representation", body: { user_id: user.id, title } });
        return send(200, { id: chat.id, title: chat.title, updated_at: chat.updated_at });
      }
      if (parts.length === 3 && req.method === "DELETE") {
        await db(`chats?id=eq.${enc(chatId)}&user_id=eq.${enc(user.id)}`, { method: "DELETE" });
        return send(200, { ok: true });
      }
      if (parts.length === 4 && parts[3] === "messages" && req.method === "GET") {
        const own = await db(`chats?id=eq.${enc(chatId)}&user_id=eq.${enc(user.id)}&select=id`);
        if (!own.length) return send(404, { error: "Chat nicht gefunden" });
        return send(200, await db(`messages?chat_id=eq.${enc(chatId)}&select=role,text,meta&order=id.asc`));
      }
      if (parts.length === 4 && parts[3] === "messages" && req.method === "POST") {
        const own = await db(`chats?id=eq.${enc(chatId)}&user_id=eq.${enc(user.id)}&select=id,title`);
        if (!own.length) return send(404, { error: "Chat nicht gefunden" });
        const { text } = await readJson(req);
        const q = String(text || "").slice(0, 200).trim();
        if (!q) return send(400, { error: "Text fehlt" });

        await db("messages", { method: "POST", body: { chat_id: chatId, role: "user", text: q, meta: "" } });
        let reply;
        try {
          const r = await ask(q);
          reply = r.sure
            ? { text: r.answer, meta: `🔎 Server-Suche · ${r.agree} Quellen stimmen überein` }
            : { text: "Dazu habe ich keine gesicherte Antwort gefunden. Formuliere die Frage vielleicht genauer.", meta: "" };
          await db("query_log", { method: "POST", body: { user_id: user.id, q, sure: !!r.sure } });
        } catch (e) {
          reply = { text: "Die Suche ist gerade nicht erreichbar.", meta: String(e.message || e).slice(0, 120) };
        }
        await db("messages", { method: "POST", body: { chat_id: chatId, role: "ai", text: reply.text, meta: reply.meta } });
        const title = own[0].title === "Neuer Chat" ? q.slice(0, 60) : own[0].title;
        await db(`chats?id=eq.${enc(chatId)}`, { method: "PATCH", body: { title, updated_at: new Date().toISOString() } });
        await db(`users?id=eq.${enc(user.id)}`, { method: "PATCH", body: { asks: (user.asks || 0) + 1, last_seen: new Date().toISOString() } });
        return send(200, reply);
      }
      return send(404, { error: "nicht gefunden" });
    }

    if (path === "/api/admin/users") {
      if (!isAdmin(req)) return send(401, { error: "nicht erlaubt" });
      const list = await db("users?select=id,email,name,created_at,last_seen,asks,banned&order=created_at.desc");
      return send(200, list.map((x) => ({ id: x.id, email: x.email, name: x.name, created: x.created_at, lastSeen: x.last_seen, asks: x.asks, banned: x.banned })));
    }

    if (path === "/api/admin/ban" && req.method === "POST") {
      if (!isAdmin(req)) return send(401, { error: "nicht erlaubt" });
      const { id, banned } = await readJson(req);
      await db(`users?id=eq.${enc(String(id))}`, { method: "PATCH", body: { banned: !!banned } });
      if (banned) await db(`sessions?user_id=eq.${enc(String(id))}`, { method: "DELETE" });
      return send(200, { ok: true });
    }

    if (path === "/api/logs") {
      if (!isAdmin(req)) return send(401, { error: "nicht erlaubt" });
      return send(200, await db("query_log?select=created_at,user_id,q,sure&order=id.desc&limit=500"));
    }

    send(404, { error: "nicht gefunden" });
  } catch (e) {
    send(502, { error: String(e.message || e) });
  }
});

server.listen(process.env.PORT || 3000, () => console.log(`Nova-Server läuft auf Port ${process.env.PORT || 3000}`));
