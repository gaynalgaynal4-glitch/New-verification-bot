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
const DEFAULT_PLAN = "free";
const ADMIN_IDS = new Set(String(process.env.ADMIN_IDS || "").split(/[ ,;]+/).map(v => v.trim()).filter(v => /^\d+$/.test(v)));
if (!ADMIN_IDS.size) throw new Error("Missing ADMIN_IDS (comma-separated Telegram numeric UIDs for owner/admins)");
const SALES_TELEGRAM_USERNAME = String(process.env.SALES_TELEGRAM_USERNAME || "jv_admin1").replace(/^@/, "");
const ACCOUNT_SESSION_TTL = 60 * 60 * 24 * 90;
const accountKey = id => `jv:account:${id}`;
const sessionKey = token => `jv:account-session:${token}`;
const adminFlowKey = id => `jv:admin-activation:${id}`;
const normalizePlan = plan => ["premium", "pro"].includes(String(plan || "").toLowerCase()) ? String(plan).toLowerCase() : "free";
async function getAccountPlan(telegramId) {
  const raw = await redis.get(accountKey(telegramId));
  const account = typeof raw === "string" ? JSON.parse(raw) : raw;
  if (!account) return { plan: DEFAULT_PLAN, expires_at: null, active: true };
  if (account.expires_at && Date.now() >= Number(account.expires_at)) {
    await redis.del(accountKey(telegramId));
    return { plan: "free", expires_at: null, active: false };
  }
  return { plan: normalizePlan(account.plan), expires_at: account.expires_at || null, active: true };
}
function isAdmin(ctx) { return ADMIN_IDS.has(String(ctx.from?.id || "")); }
function adminOnly(ctx) { if (isAdmin(ctx)) return true; ctx.reply("⛔ This command is restricted to authorized administrators."); return false; }

const redis = new Redis({ url: process.env.UPSTASH_REDIS_REST_URL, token: process.env.UPSTASH_REDIS_REST_TOKEN });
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
    console.log(`[TELEGRAM] Command received: ${ctx.message.text.split(/\\s+/)[0]} from UID ${ctx.from?.id || "unknown"}`);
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
  const ready = redisReady && botReady;
  res.status(ready ? 200 : 503).json({
    status: ready ? "ok" : "starting",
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
    res.set("Cache-Control", "no-store").json({ status: "ok", telegram_id: String(telegramId), ...plan });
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
// Admin-only manual subscription activation. State is stored in Redis so it survives restarts.
bot.command("myid", async ctx => {
  return ctx.reply(`Your Telegram numeric UID is: ${ctx.from.id}`);
});
bot.command("activate", async ctx => {
  const adminId = String(ctx.from?.id || "");
  console.log(`[ADMIN] /activate received from Telegram UID ${adminId || "unknown"}`);

  if (!isAdmin(ctx)) {
    console.warn(`[ADMIN] /activate denied for UID ${adminId || "unknown"}`);
    return ctx.reply(`⛔ Not authorized. Your Telegram UID is ${adminId || "unavailable"}. Ask the bot owner to add this UID to ADMIN_IDS.`);
  }

  // Acknowledge first: never leave the admin waiting on an Upstash request.
  let acknowledgement;
  try {
    acknowledgement = await ctx.reply("⏳ Opening the plan activation menu…");
  } catch (replyErr) {
    console.error("[ADMIN] Could not send /activate acknowledgement:", replyErr.message);
    throw replyErr;
  }

  try {
    await Promise.race([
      redis.set(adminFlowKey(adminId), JSON.stringify({ step: "uid" }), { ex: 600 }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("Upstash Redis request timed out after 8 seconds")), 8000))
    ]);
    return ctx.telegram.editMessageText(
      ctx.chat.id,
      acknowledgement.message_id,
      undefined,
      "Send the customer's numeric Telegram UID. Usernames are not accepted because they can change. Send /cancel to stop."
    );
  } catch (err) {
    console.error("[ADMIN] /activate could not create admin flow:", err.message || err);
    try {
      return ctx.telegram.editMessageText(
        ctx.chat.id,
        acknowledgement.message_id,
        undefined,
        "⚠️ I received /activate, but could not save the activation session in Upstash Redis. Check UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN in Render, then try again."
      );
    } catch (editErr) {
      console.error("[ADMIN] Could not update /activate acknowledgement:", editErr.message);
      return ctx.reply("⚠️ Activation session could not be saved. Check the Upstash Redis environment variables and Render logs.");
    }
  }
});
bot.command("cancel", async ctx => {
  if (!adminOnly(ctx)) return;
  await redis.del(adminFlowKey(ctx.from.id));
  return ctx.reply("Activation cancelled.");
});
bot.command("plan", async ctx => {
  if (!adminOnly(ctx)) return;
  const target = String(ctx.message.text || "").split(/\s+/)[1] || "";
  if (!/^\d+$/.test(target)) return ctx.reply("Usage: /plan TELEGRAM_UID");
  const plan = await getAccountPlan(target);
  return ctx.reply(`UID: ${target}\nPlan: ${plan.plan.toUpperCase()}\nExpiry: ${plan.expires_at ? new Date(Number(plan.expires_at)).toISOString() : "No expiry / Free"}`);
});
bot.action(/^jvactivate:(premium|pro):(1|3):(\d+)$/, async ctx => {
  if (!adminOnly(ctx)) return ctx.answerCbQuery("Not authorized", { show_alert: true });
  const [, plan, months, target] = ctx.match;
  const durationMs = Number(months) * 30 * 24 * 60 * 60 * 1000;
  const expiresAt = Date.now() + durationMs;
  const record = { plan, activated_at: Date.now(), expires_at: expiresAt, activated_by: String(ctx.from.id), duration_months: Number(months) };
  await redis.set(accountKey(target), JSON.stringify(record), { ex: Math.ceil(durationMs / 1000) });
  await redis.del(adminFlowKey(ctx.from.id));
  await ctx.editMessageText(`✅ Plan activated\nUID: ${target}\nPlan: ${plan.toUpperCase()}\nDuration: ${months} month(s)\nExpires: ${new Date(expiresAt).toISOString()}`);
  await ctx.answerCbQuery("Plan activated");
});
bot.on("text", async ctx => {
  if (!isAdmin(ctx) || String(ctx.message.text || "").startsWith("/")) return;
  const raw = await redis.get(adminFlowKey(ctx.from.id));
  if (!raw) return;
  const flow = typeof raw === "string" ? JSON.parse(raw) : raw;
  const input = String(ctx.message.text || "").trim();
  if (flow.step === "uid") {
    if (!/^\d{5,20}$/.test(input)) return ctx.reply("Invalid Telegram UID. Send only the numeric UID, or /cancel.");
    flow.telegram_id = input; flow.step = "plan";
    await redis.set(adminFlowKey(ctx.from.id), JSON.stringify(flow), { ex: 600 });
    return ctx.reply(`Customer UID: ${input}\nChoose the plan:`, { reply_markup: { inline_keyboard: [[
      { text: "⭐ Premium", callback_data: `jvchoose:premium:${input}` },
      { text: "🚀 Pro", callback_data: `jvchoose:pro:${input}` }
    ]] } });
  }
});
// Plan selection is followed by duration selection.
bot.action(/^jvchoose:(premium|pro):(\d+)$/, async ctx => {
  if (!adminOnly(ctx)) return ctx.answerCbQuery("Not authorized", { show_alert: true });
  const [, plan, target] = ctx.match;
  await ctx.editMessageText(`UID: ${target}\nPlan: ${plan.toUpperCase()}\nChoose duration:`, { reply_markup: { inline_keyboard: [[
    { text: "1 Month", callback_data: `jvactivate:${plan}:1:${target}` },
    { text: "3 Months", callback_data: `jvactivate:${plan}:3:${target}` }
  ]] } });
  await ctx.answerCbQuery();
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
  // Start Telegram polling independently from Redis. A temporary Redis outage
  // must not prevent the bot from replying to /activate or explaining the issue.
  try {
    await bot.launch({ dropPendingUpdates: false });
    botReady = true;
    console.log("Telegram bot polling started successfully.");
  } catch (err) {
    botReady = false;
    console.error("Telegram bot startup failed:", err.message);
    console.error("Check BOT_TOKEN and ensure only one Render instance/process is polling this bot token.");
  }

  try {
    await redis.ping();
    redisReady = true;
    console.log("Upstash Redis connection successful.");
  } catch (err) {
    redisReady = false;
    console.error("Upstash Redis startup check failed:", err.message);
    console.error("Telegram polling remains active; Redis-dependent commands will return an error until Redis is available.");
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
