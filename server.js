"use strict";
const express = require("express");
const crypto = require("crypto");
const { Telegraf } = require("telegraf");
const { Redis } = require("@upstash/redis");
const { registerActivation } = require("./activation");

const required = ["BOT_TOKEN", "BOT_USERNAME", "JV_LUNA_SILENT_TOKEN", "KURONAI_TG_ID", "REQUIRED_CHANNEL", "JOIN_CHANNEL_URL", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"];
for (const key of required) if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME.replace(/^@/, "");
const LUNA_SILENT_TOKEN = process.env.JV_LUNA_SILENT_TOKEN;
const KURONAI_TG_ID = String(process.env.KURONAI_TG_ID);
const REQUIRED_CHANNEL = process.env.REQUIRED_CHANNEL;
const JOIN_CHANNEL_URL = process.env.JOIN_CHANNEL_URL;
const DEFAULT_PLAN = "free";
const ADMIN_IDS = new Set(String(process.env.ADMIN_IDS || "").split(/[ ,;]+/).map(v => v.trim()).filter(v => /^\d+$/.test(v)));
if (!ADMIN_IDS.size) throw new Error("Missing ADMIN_IDS (comma-separated Telegram numeric UIDs for owner/admins)");
const SALES_TELEGRAM_USERNAME = String(process.env.SALES_TELEGRAM_USERNAME || "jv_admin1").replace(/^@/, "");
const ACCOUNT_SESSION_TTL = 60 * 60 * 24 * 90;
const accountKey = id => `jv:account:${id}`;
const sessionKey = token => `jv:account-session:${token}`;
// Jarvis upload limit for Premium, in MB. Sent to the extension with the plan.
const PREMIUM_JARVIS_MB = Number(process.env.PREMIUM_JARVIS_LIMIT_MB) > 0 ? Number(process.env.PREMIUM_JARVIS_LIMIT_MB) : 300;
const normalizePlan = plan => ["premium", "pro"].includes(String(plan || "").toLowerCase()) ? String(plan).toLowerCase() : "free";
async function getAccountPlan(telegramId) {
  const raw = await redis.get(accountKey(telegramId));
  const account = typeof raw === "string" ? JSON.parse(raw) : raw;
  const free = { plan: DEFAULT_PLAN, expires_at: null, active: true };
  if (!account) return free;
  // Expired records are removed by the Redis TTL; never report them as paid.
  if ((account.status && account.status !== "active") || (account.expires_at && Date.now() >= Number(account.expires_at))) {
    return { ...free, active: false };
  }
  return { plan: normalizePlan(account.plan), expires_at: account.expires_at || null, active: true };
}
function isAdmin(ctx) { return ADMIN_IDS.has(String(ctx.from?.id || "")); }

// Every Redis call gets a deadline so one slow request cannot stall Telegram update processing.
const REDIS_TIMEOUT_MS = Number(process.env.REDIS_TIMEOUT_MS) || 8000;
const rawRedis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
function withTimeout(promise) {
  let timer;
  const deadline = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Upstash Redis request timed out")), REDIS_TIMEOUT_MS); });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}
const redis = Object.fromEntries(["get", "set", "del", "getdel", "ping"].map(name => [name, (...args) => withTimeout(rawRedis[name](...args))]));
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.set("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
const bot = new Telegraf(BOT_TOKEN);
bot.use(async (ctx, next) => {
  if (ctx.message?.text?.startsWith("/")) {
    console.log(`[TELEGRAM] Command received: ${ctx.message.text.split(/\s+/)[0]} from UID ${ctx.from?.id || "unknown"}`);
  }
  return next();
});
const TTL_SECONDS = 300;
const key = challenge => `jv:telegram-login:${challenge}`;
const randomChallenge = () => crypto.randomBytes(24).toString("hex");
const safeDevice = value => String(value || "Browser extension").replace(/[\r\n\0]/g, " ").slice(0, 120) || "Browser extension";

let redisReady = false;
let botReady = false;

app.get("/", (_req, res) => res.json({ service: "kuronai-telegram-login", status: "running", health: "/health" }));
app.get("/health", (_req, res) => {
  // Always 200 while the web server is up. A 503 here makes Render cancel the deploy,
  // and Telegram polling can be briefly blocked by the previous instance during a deploy.
  res.json({
    status: redisReady && botReady ? "ok" : "degraded",
    service: "kuronai-telegram-login",
    redis: redisReady ? "connected" : "connecting",
    telegram_bot: botReady ? "running" : "starting"
  });
});
app.get("/v1/config", (_req, res) => res.json({ bot_username: BOT_USERNAME, sales_telegram_username: SALES_TELEGRAM_USERNAME }));
app.get("/v1/account/plan", async (req, res, next) => {
  try {
    const token = String(req.get("Authorization") || "").replace(/^Bearer\s+/i, "").trim();
    if (!/^[a-f0-9]{64}$/.test(token)) return res.status(401).json({ status: "error", error: "Unauthorized" });
    const telegramId = await redis.get(sessionKey(token));
    if (!telegramId) return res.status(401).json({ status: "error", error: "Session expired" });
    const plan = await getAccountPlan(String(telegramId));
    res.set("Cache-Control", "no-store").json({ status: "ok", telegram_id: String(telegramId), ...plan, premium_jarvis_mb: PREMIUM_JARVIS_MB });
  } catch (err) { next(err); }
});
app.post("/v1/login/start", async (req, res, next) => {
  try {
    const challenge = randomChallenge();
    const ticket = { created_at: Date.now(), device_name: safeDevice(req.body?.device_name), result: null };
    await redis.set(key(challenge), JSON.stringify(ticket), { ex: TTL_SECONDS, nx: true });
    res.set("Cache-Control", "no-store").json({ status: "ok", challenge, expires_in: TTL_SECONDS, bot_url: `https://t.me/${BOT_USERNAME}?start=login_${challenge}` });
  } catch (err) { next(err); }
});
app.get("/v1/login/poll/:challenge", async (req, res, next) => {
  try {
    const challenge = String(req.params.challenge || "");
    if (!/^[a-f0-9]{48}$/.test(challenge)) return res.status(410).json({ status: "expired" });
    const raw = await redis.get(key(challenge));
    if (!raw) return res.status(410).json({ status: "expired" });
    const ticket = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!ticket.result) return res.set("Cache-Control", "no-store").json({ status: "pending" });
    await redis.del(key(challenge));
    res.set("Cache-Control", "no-store").json({ status: "success", ...ticket.result });
  } catch (err) { next(err); }
});
async function readTicket(challenge) {
  const raw = await redis.get(key(challenge));
  if (!raw) return null;
  return typeof raw === "string" ? JSON.parse(raw) : raw;
}
async function checkChannelMembership(telegramId) {
  try {
    const member = await bot.telegram.getChatMember(REQUIRED_CHANNEL, Number(telegramId));
    return ["creator", "administrator", "member"].includes(member.status) || (member.status === "restricted" && member.is_member === true);
  } catch (err) { console.error("Channel membership check failed:", err.message); return false; }
}
async function profilePhoto(ctx) {
  try {
    const photos = await ctx.telegram.getUserProfilePhotos(ctx.from.id, 0, 1);
    const photo = photos.photos?.[0]?.at(-1);
    if (!photo) return null;
    const file = await ctx.telegram.getFile(photo.file_id);
    return file.file_path ? `/v1/telegram-photo/${encodeURIComponent(file.file_path)}` : null;
  } catch (err) { console.error("Profile photo lookup failed:", err.message); return null; }
}
async function completeLogin(ctx, challenge) {
  const ticket = await readTicket(challenge);
  if (!ticket || ticket.result) return ctx.reply("This login request has expired or has already been used. Return to the extension and try again.");
  const telegramId = String(ctx.from.id);
  const isMember = await checkChannelMembership(telegramId);
  if (!isMember) {
    return ctx.reply("Join the required Kuronai channel, then tap Verify Membership.", { reply_markup: { inline_keyboard: [
      [{ text: "Join channel", url: JOIN_CHANNEL_URL }],
      [{ text: "Verify membership", callback_data: `verify_${challenge}` }]
    ] } });
  }
  const photoUrl = await profilePhoto(ctx);
  const accountPlan = await getAccountPlan(telegramId);
  const accountToken = crypto.randomBytes(32).toString("hex");
  await redis.set(sessionKey(accountToken), telegramId, { ex: ACCOUNT_SESSION_TTL });
  ticket.result = {
    telegram_id: telegramId,
    profile_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || "Telegram user",
    username: ctx.from.username || null,
    photo_url: photoUrl,
    plan: accountPlan.plan,
    expires_at: accountPlan.expires_at,
    premium_jarvis_mb: PREMIUM_JARVIS_MB,
    account_token: accountToken,
    device_name: ticket.device_name || "Browser extension",
    luna_silent_token: LUNA_SILENT_TOKEN,
    kuronai_tg_id: KURONAI_TG_ID
  };
  const remaining = Math.max(1, TTL_SECONDS - Math.floor((Date.now() - ticket.created_at) / 1000));
  await redis.set(key(challenge), JSON.stringify(ticket), { ex: remaining });
  await ctx.reply("Telegram verification successful. Your extension is now signed in.");
}
bot.start(async ctx => {
  const payload = String(ctx.startPayload || "");
  if (!payload.startsWith("login_")) return ctx.reply("Kuronai secure login. Open the JV Studio extension and press Login with Telegram first.");
  const challenge = payload.slice(6);
  if (!/^[a-f0-9]{48}$/.test(challenge)) return ctx.reply("This login request is invalid. Return to the extension and try again.");
  await completeLogin(ctx, challenge);
});
bot.action(/^verify_([a-f0-9]{48})$/, async ctx => {
  await ctx.answerCbQuery("Checking channel membership…");
  await completeLogin(ctx, ctx.match[1]);
});
bot.command("myid", async ctx => {
  return ctx.reply(`Your Telegram numeric UID is: ${ctx.from.id}`);
});
registerActivation(bot, { redis, isAdmin });
app.get("/v1/telegram-photo/*", async (req, res) => {
  const filePath = req.params[0];
  if (!filePath || filePath.includes("..")) return res.sendStatus(400);
  try {
    const response = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${filePath}`);
    if (!response.ok) return res.sendStatus(404);
    res.set("Cache-Control", "private, max-age=300");
    res.set("Content-Type", response.headers.get("content-type") || "image/jpeg");
    res.send(Buffer.from(await response.arrayBuffer()));
  } catch { res.sendStatus(502); }
});
app.use((err, _req, res, _next) => { console.error("[Kuronai login]", err); res.status(500).json({ status: "error", error: "Login service error." }); });
bot.catch(err => console.error("Telegram bot error:", err));
const port = Number(process.env.PORT || 10000);

// Bind the HTTP port immediately so Render can detect the web service
// while Redis and Telegram initialize in the background.
const httpServer = app.listen(port, "0.0.0.0", () => {
  console.log(`Kuronai Telegram login HTTP server listening on 0.0.0.0:${port}`);
  initializeDependencies();
});

function initializeDependencies() {
  startPolling();
  checkRedis();
}

// bot.launch() resolves only when polling STOPS, so never await it before doing other work.
function startPolling(delayMs = 5000) {
  bot.launch({ dropPendingUpdates: false }, () => {
    botReady = true;
    console.log("Telegram bot polling started.");
  }).catch(err => {
    botReady = false;
    console.error("Telegram polling failed:", err.message);
    if (/409/.test(err.message)) console.error("409 Conflict: another process is using this BOT_TOKEN.");
    console.error(`Retrying in ${delayMs / 1000}s.`);
    setTimeout(() => startPolling(Math.min(delayMs * 2, 60000)), delayMs);
  });
}

async function checkRedis() {
  try {
    await redis.ping();
    redisReady = true;
    console.log("Upstash Redis connection successful.");
  } catch (err) {
    redisReady = false;
    console.error("Upstash Redis check failed:", err.message);
    setTimeout(checkRedis, 30000).unref();
  }
}

function shutdown(signal) {
  console.log(`Received ${signal}; shutting down.`);
  try { bot.stop(signal); } catch {}
  httpServer.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 10000).unref();
}
process.once("SIGINT", () => shutdown("SIGINT"));
process.once("SIGTERM", () => shutdown("SIGTERM"));
