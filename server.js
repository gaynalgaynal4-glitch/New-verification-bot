"use strict";
const express = require("express");
const crypto = require("crypto");
const { Telegraf } = require("telegraf");
const { Redis } = require("@upstash/redis");

const required = ["BOT_TOKEN", "BOT_USERNAME", "JV_LUNA_SILENT_TOKEN", "KURONAI_TG_ID", "REQUIRED_CHANNEL", "JOIN_CHANNEL_URL", "UPSTASH_REDIS_REST_URL", "UPSTASH_REDIS_REST_TOKEN"];
for (const key of required) if (!process.env[key]) throw new Error(`Missing environment variable: ${key}`);
const BOT_TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME.replace(/^@/, "");
const LUNA_SILENT_TOKEN = process.env.JV_LUNA_SILENT_TOKEN;
const KURONAI_TG_ID = String(process.env.KURONAI_TG_ID);
const REQUIRED_CHANNEL = process.env.REQUIRED_CHANNEL;
const JOIN_CHANNEL_URL = process.env.JOIN_CHANNEL_URL;
const DEFAULT_PLAN = process.env.DEFAULT_PLAN || "free";
const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "32kb" }));
app.use((req, res, next) => {
  res.set("Access-Control-Allow-Origin", "*");
  res.set("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.set("Access-Control-Allow-Headers", "Content-Type");
  res.set("Access-Control-Max-Age", "86400");
  if (req.method === "OPTIONS") return res.sendStatus(204);
  next();
});
const bot = new Telegraf(BOT_TOKEN);
const TTL_SECONDS = 300;
const key = challenge => `jv:telegram-login:${challenge}`;
const randomChallenge = () => crypto.randomBytes(24).toString("hex");
const safeDevice = value => String(value || "Browser extension").replace(/[\r\n\0]/g, " ").slice(0, 120) || "Browser extension";

let redisReady = false;
let botReady = false;

app.get("/", (_req, res) => res.json({ service: "kuronai-telegram-login", status: "running", health: "/health" }));
app.get("/health", (_req, res) => {
  const ready = redisReady && botReady;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ok" : "starting",
    service: "kuronai-telegram-login",
    redis: redisReady ? "connected" : "connecting",
    telegram_bot: botReady ? "running" : "starting"
  });
});
app.get("/v1/config", (_req, res) => res.json({ bot_username: BOT_USERNAME }));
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
  ticket.result = {
    telegram_id: telegramId,
    profile_name: [ctx.from.first_name, ctx.from.last_name].filter(Boolean).join(" ") || "Telegram user",
    username: ctx.from.username || null,
    photo_url: photoUrl,
    plan: DEFAULT_PLAN,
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

async function initializeDependencies() {
  try {
    await redis.ping();
    redisReady = true;
    console.log("Upstash Redis connection successful.");
  } catch (err) {
    redisReady = false;
    console.error("Upstash Redis startup check failed:", err.message);
    return;
  }

  try {
    await bot.launch({ dropPendingUpdates: true });
    botReady = true;
    console.log("Telegram bot polling started successfully.");
  } catch (err) {
    botReady = false;
    console.error("Telegram bot startup failed:", err.message);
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
