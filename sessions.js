"use strict";
// Tracks which devices are signed in to each Telegram account.
const sessionKey = token => `jv:account-session:${token}`;
const deviceKey = token => `jv:session-device:${token}`;
const listKey = id => `jv:devices:${id}`;

async function addSession(redis, id, token, device, ttl) {
  await redis.set(sessionKey(token), String(id), { ex: ttl });
  await redis.set(deviceKey(token), String(device), { ex: ttl });
  await redis.zadd(listKey(id), { score: Date.now(), member: token });
}

async function listSessions(redis, id) {
  const out = [];
  for (const token of await redis.zrange(listKey(id), 0, -1)) {
    if (!(await redis.get(sessionKey(token)))) { await redis.zrem(listKey(id), token); continue; }
    out.push({ token, device: String((await redis.get(deviceKey(token))) || "Unknown device") });
  }
  return out;
}

async function logoutAll(redis, id) {
  const sessions = await listSessions(redis, id);
  for (const { token } of sessions) { await redis.del(sessionKey(token)); await redis.del(deviceKey(token)); }
  await redis.del(listKey(id));
  return sessions.length;
}

// Adds sign-ins made before this feature existed, so Logout reaches them too.
async function backfillSessions(redis) {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, { match: "jv:account-session:*", count: 100 });
    for (const k of keys) {
      const id = await redis.get(k);
      if (id) await redis.zadd(listKey(String(id)), { score: 0, member: k.slice("jv:account-session:".length) });
    }
    cursor = String(next);
  } while (cursor !== "0");
}

function registerLogins(bot, { redis }) {
  const DOWN = "⚠️ Something went wrong. Please try again.";
  bot.command("logins", async ctx => {
    if (ctx.chat?.type !== "private") return ctx.reply("Send /logins to me in a private chat.");
    try {
      const sessions = await listSessions(redis, ctx.from.id);
      if (!sessions.length) return await ctx.reply("No devices are logged in.");
      const lines = sessions.slice(0, 30).map((s, i) => `${i + 1}. "${s.device}"`);
      if (sessions.length > 30) lines.push(`…and ${sessions.length - 30} more`);
      await ctx.reply(`Logged-in devices:\n\n${lines.join("\n")}`, { reply_markup: { inline_keyboard: [[{ text: "🚪 Logout all devices", callback_data: "logout_all" }]] } });
    } catch (err) { console.error("[LOGINS]", err.message); await ctx.reply(DOWN); }
  });
  bot.action("logout_all", async ctx => {
    try {
      await ctx.answerCbQuery();
      const count = await logoutAll(redis, ctx.from.id);
      await ctx.editMessageText(`✅ Logged out ${count} device(s). Open extensions disconnect within about a minute.`);
    } catch (err) { console.error("[LOGINS]", err.message); await ctx.reply(DOWN); }
  });
}

module.exports = { addSession, listSessions, logoutAll, backfillSessions, registerLogins };
