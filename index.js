// WhatsApp results bot. It only relays messages: every decision (which student, which
// wording, how long to wait) comes from the dashboard, so nothing needs editing here.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";

import makeWASocket, { DisconnectReason, fetchLatestBaileysVersion, useMultiFileAuthState } from "baileys";
import pino from "pino";

// The dashboard's address is already filled in. API_URL is only needed if the dashboard moves to another address.
const DASHBOARD_URL = "https://project--4ff97a6c-f44e-4ac4-90f4-15f645276b19.lovable.app/api/public/bot";
const API_URL = (process.env.API_URL || DASHBOARD_URL).replace(/\/+$/, "");
// The host's own public address. Render fills RENDER_EXTERNAL_URL in by itself.
const SELF_URL = (process.env.RENDER_EXTERNAL_URL || process.env.PUBLIC_URL || "").replace(/\/+$/, "");
// The link code is handed over by the dashboard once this server's address is pasted there.
let token = "";
const PORT = Number(process.env.PORT || 3000);
const AUTH_DIR = path.resolve("./auth");
const MAX_DELAY_MS = 15000;


let state = "connecting";
let phone = null;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readBody(req) {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
      if (raw.length > 2000) req.destroy();
    });
    req.on("end", () => resolve(raw));
    req.on("error", () => resolve(""));
    req.on("close", () => resolve(raw));
  });
}

// A link code is accepted only if the dashboard itself confirms it, so nobody else can link this bot.
async function acceptLinkCode(candidate) {
  if (!/^[0-9a-f]{64}$/.test(candidate)) return false;
  try {
    const res = await fetch(`${API_URL}/session`, { headers: { authorization: `Bearer ${candidate}` } });
    if (!res.ok) return false;
  } catch {
    return false;
  }
  token = candidate;
  console.log("Linked to the dashboard");
  return true;
}

// Health page (the uptime monitor opens it to keep the free host awake) and the linking door.
http
  .createServer(async (req, res) => {
    const send = (code, body) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "POST" && req.url === "/link") {
      let candidate = "";
      try {
        candidate = String(JSON.parse(await readBody(req)).token || "");
      } catch {
        candidate = "";
      }
      return (await acceptLinkCode(candidate)) ? send(200, { ok: true, linked: true }) : send(403, { error: "refused" });
    }
    send(200, { ok: true, state, linked: Boolean(token) });
  })
  .listen(PORT, () => console.log(`Listening on port ${PORT}`));

async function api(method, route, body) {
  const res = await fetch(`${API_URL}${route}`, {
    method,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  // The dashboard no longer knows this link code: ask for a new one.
  if (res.status === 401) token = "";
  if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}`);
  return res.json();
}

async function reportStatus(next, extra = {}) {
  state = next;
  try {
    await api("POST", "/status", { state: next, qr: null, phone: null, ...extra });
  } catch (e) {
    console.error("Could not report status:", e.message);
  }
}

// The free host forgets its files on every restart, so the WhatsApp login is kept in the dashboard.
async function restoreSession() {
  fs.mkdirSync(AUTH_DIR, { recursive: true });
  const { files } = await api("GET", "/session");
  const names = Object.keys(files || {});
  for (const name of names) {
    fs.writeFileSync(path.join(AUTH_DIR, path.basename(name)), files[name]);
  }
  console.log(names.length ? `Restored saved login (${names.length} files)` : "No saved login yet: a QR code will be shown");
}

let lastSnapshot = "";
async function backupSession() {
  try {
    const files = {};
    for (const name of fs.readdirSync(AUTH_DIR)) {
      files[name] = fs.readFileSync(path.join(AUTH_DIR, name), "utf8");
    }
    const snapshot = JSON.stringify(files);
    if (snapshot === lastSnapshot) return;
    await api("PUT", "/session", { files });
    lastSnapshot = snapshot;
  } catch (e) {
    console.error("Could not save login:", e.message);
  }
}

async function clearSession() {
  fs.rmSync(AUTH_DIR, { recursive: true, force: true });
  lastSnapshot = "";
  try {
    await api("PUT", "/session", { files: {} });
  } catch (e) {
    console.error("Could not clear saved login:", e.message);
  }
}

function textOf(message) {
  const m = message?.ephemeralMessage?.message || message;
  return m?.conversation || m?.extendedTextMessage?.text || "";
}

// One conversation is answered at a time per sender, in the order messages arrived.
const queues = new Map();
function enqueue(jid, task) {
  const next = (queues.get(jid) || Promise.resolve()).then(task).catch((e) => console.error("Reply failed:", e.message));
  queues.set(jid, next);
  next.finally(() => {
    if (queues.get(jid) === next) queues.delete(jid);
  });
}

async function answer(sock, msg) {
  const jid = msg.key.remoteJid;
  const text = textOf(msg.message).trim();
  if (!text) return;

  const { reply, delayMs } = await api("POST", "/lookup", { text, phone: jid });
  if (!reply) return;

  // Human-like pacing: read, pause, show "typing…", then send. Never more than 15 seconds in total.
  const wait = Math.min(Math.max(Number(delayMs) || 2000, 1000), MAX_DELAY_MS);
  await sleep(wait * 0.35);
  await sock.readMessages([msg.key]);
  await sock.sendPresenceUpdate("composing", jid);
  await sleep(wait * 0.65);
  await sock.sendPresenceUpdate("paused", jid);

  if (reply.imageUrl) {
    const res = await fetch(reply.imageUrl);
    if (!res.ok) throw new Error(`certificate image -> ${res.status}`);
    const image = Buffer.from(await res.arrayBuffer());
    await sock.sendMessage(jid, { image, caption: reply.text });
  } else {
    await sock.sendMessage(jid, { text: reply.text });
  }
}

async function connect() {
  const { state: auth, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion();
  const sock = makeWASocket({
    version,
    auth,
    logger: pino({ level: "silent" }),
    markOnlineOnConnect: false,
    syncFullHistory: false,
  });

  sock.ev.on("creds.update", async () => {
    await saveCreds();
    await backupSession();
  });

  sock.ev.on("connection.update", async ({ connection, lastDisconnect, qr }) => {
    if (qr) {
      console.log("QR code ready: open the dashboard (Bot page) and scan it from WhatsApp > Linked devices");
      await reportStatus("qr", { qr });
    }
    if (connection === "open") {
      console.log("Connected to WhatsApp");
      phone = sock.user?.id?.split(":")[0]?.split("@")[0] || null;
      await reportStatus("online", { phone });
      await backupSession();
    }
    if (connection === "close") {
      const code = lastDisconnect?.error?.output?.statusCode;
      console.log("Connection closed, code:", code);
      if (code === DisconnectReason.loggedOut) {
        await clearSession();
        await reportStatus("offline");
      } else {
        await reportStatus("connecting");
      }
      await sleep(5000);
      connect().catch((e) => console.error("Reconnect failed:", e.message));
    }
  });

  sock.ev.on("messages.upsert", ({ messages, type }) => {
    if (type !== "notify") return;
    for (const msg of messages) {
      const jid = msg.key.remoteJid || "";
      const personal = jid.endsWith("@s.whatsapp.net") || jid.endsWith("@lid");
      if (msg.key.fromMe || !personal || !msg.message) continue;
      enqueue(jid, () => answer(sock, msg));
    }
  });
}

// Ask the dashboard for the link code. It sends one only to the address saved in it.
let lastNote = "";
function note(text) {
  if (text !== lastNote) console.log(text);
  lastNote = text;
}
async function hello() {
  if (!SELF_URL) return note("This host did not tell the bot its own address. Add PUBLIC_URL with the service address.");
  try {
    const res = await fetch(`${API_URL}/hello`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: SELF_URL }),
    });
    if (res.ok || res.status === 429) return;
    const reason = (await res.json().catch(() => ({}))).error;
    if (reason === "not_linked") {
      note(`Not linked yet. Open the dashboard (Bot page), paste this address and press link: ${SELF_URL}`);
    } else if (res.status === 404) {
      note("The dashboard is not published yet. Press Publish in Lovable; the bot keeps waiting.");
    } else {
      note(`The dashboard answered ${res.status}; trying again.`);
    }
  } catch (e) {
    note(`Could not reach the dashboard (${e.message}); trying again.`);
  }
}

// Wait for the link instead of stopping: the bot starts by itself once it is linked.
for (;;) {
  if (!token) await hello();
  if (token) {
    try {
      await restoreSession();
      break;
    } catch (e) {
      console.error("Could not load the saved login:", e.message);
    }
  }
  await sleep(15_000);
}
await connect();

// Chat keys change as messages arrive; save them regularly so a restart never needs a new QR scan.
setInterval(backupSession, 60_000);
// Heartbeat, so the dashboard knows the bot is still alive.
setInterval(() => {
  if (state === "online") api("POST", "/status", { state: "online", qr: null, phone }).catch(() => {});
}, 60_000);
// After a new link code is issued, or a restart of the dashboard link, ask again.
setInterval(() => {
  if (!token) hello();
}, 15_000);
// Keeps the free host awake between visits.
if (SELF_URL) setInterval(() => fetch(SELF_URL).catch(() => {}), 10 * 60_000);
