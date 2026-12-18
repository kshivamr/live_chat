// Minimal .env loader (local use only; on Render set env vars in the dashboard)
try {
  for (const l of require("fs").readFileSync(".env", "utf8").split(/\r?\n/)) {
    const m = l.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/i);
    if (m && !l.trim().startsWith("#") && !(m[1] in process.env)) process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
  }
} catch {}
const express = require("express");
const { Pool } = require("pg");

const app = express();
app.use(express.json());
app.use(express.static("public"));

const MODEL = process.env.MODEL || "claude-sonnet-5-5";
const DATA_URL = process.env.DATA_URL || "";       // your live data (JSON / CSV / text URL)
const API_KEY = process.env.ANTHROPIC_API_KEY;

// ---------- Database (falls back to memory if DATABASE_URL is not set) ----------
let pool = null;
const mem = []; // {session_id, role, content}
if (process.env.DATABASE_URL) {
  const url = process.env.DATABASE_URL;
  pool = new Pool({
    connectionString: url,
    ssl: /\.render\.com/.test(url) ? { rejectUnauthorized: false } : false,
  });
  pool.query(`CREATE TABLE IF NOT EXISTS messages (
    id SERIAL PRIMARY KEY, session_id TEXT NOT NULL, role TEXT NOT NULL,
    content TEXT NOT NULL, created_at TIMESTAMPTZ DEFAULT now())`)
    .then(() => console.log("DB ready"))
    .catch((e) => console.error("DB init failed:", e.message));
}
async function save(sid, role, content) {
  if (pool) await pool.query("INSERT INTO messages(session_id,role,content) VALUES($1,$2,$3)", [sid, role, content]);
  else mem.push({ session_id: sid, role, content });
}
async function history(sid, limit = 20) {
  if (pool) {
    const r = await pool.query(
      "SELECT role,content FROM (SELECT * FROM messages WHERE session_id=$1 ORDER BY id DESC LIMIT $2) t ORDER BY id", [sid, limit]);
    return r.rows;
  }
  return mem.filter((m) => m.session_id === sid).slice(-limit);
}

// ---------- Live data (cached 30s so it stays fresh but not hammered) ----------
let cache = { at: 0, text: "" };
async function liveData() {
  if (!DATA_URL) return "(No DATA_URL configured.)";
  if (Date.now() - cache.at < 30000) return cache.text;
  const r = await fetch(DATA_URL);
  if (!r.ok) throw new Error("Data source returned " + r.status);
  cache = { at: Date.now(), text: (await r.text()).slice(0, 60000) };
  return cache.text;
}

// ---------- Routes ----------
app.get("/health", (_q, res) => res.send("ok"));

app.get("/api/history", async (req, res) => {
  res.json(await history(String(req.query.sid || ""), 50));
});

app.post("/api/chat", async (req, res) => {
  try {
    const { sid, message } = req.body;
    if (!sid || !message) return res.status(400).json({ error: "sid and message required" });
    if (!API_KEY) return res.status(500).json({ error: "ANTHROPIC_API_KEY is not set" });

    const data = await liveData().catch((e) => "(Could not load live data: " + e.message + ")");
    await save(sid, "user", message);
    const msgs = await history(sid);

    const r = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": API_KEY, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        system:
          "You are a helpful assistant. Answer using ONLY the live data below when the question is about it; " +
          "if the answer isn't in the data, say so. Current time: " + new Date().toISOString() +
          "\n\n<live_data>\n" + data + "\n</live_data>",
        messages: msgs,
      }),
    });
    const j = await r.json();
    if (!r.ok) return res.status(502).json({ error: j.error?.message || "Anthropic API error" });
    const reply = j.content.map((b) => b.text || "").join("");
    await save(sid, "assistant", reply);
    res.json({ reply });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.listen(process.env.PORT || 3000, () => console.log("Listening"));
