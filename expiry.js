"use strict";
// Sends one Telegram message when a paid plan runs out.
const QUEUE = "jv:expiry-queue";
const accountKey = id => `jv:account:${id}`;
const parse = raw => (typeof raw === "string" ? JSON.parse(raw) : raw);
const schedule = (redis, id, expiresAt) => redis.zadd(QUEUE, { score: Number(expiresAt), member: String(id) });

// Queues plans that were activated before this feature existed.
async function backfill(redis) {
  let cursor = "0";
  do {
    const [next, keys] = await redis.scan(cursor, { match: "jv:account:*", count: 100 });
    for (const k of keys) {
      const a = parse(await redis.get(k));
      if (a && Number(a.expires_at) > Date.now()) await schedule(redis, k.slice("jv:account:".length), a.expires_at);
    }
    cursor = String(next);
  } while (cursor !== "0");
}

async function notifyExpired({ redis, telegram, sales, log = console }) {
  const due = await redis.zrange(QUEUE, 0, Date.now(), { byScore: true });
  for (const member of due) {
    const id = String(member);
    const account = parse(await redis.get(accountKey(id)));
    // Renewed since it was queued: move it to the new date.
    if (account && Number(account.expires_at) > Date.now()) { await schedule(redis, id, account.expires_at); continue; }
    // Claim first, so two running instances cannot both send.
    if (!(await redis.zrem(QUEUE, id))) continue;
    try {
      await telegram.sendMessage(id, "⌛ Your plan has expired.\n\nContact me to activate it again or choose a new plan, or continue for free.", {
        reply_markup: { inline_keyboard: [
          [{ text: "💬 Contact / choose a plan", url: `https://t.me/${sales}` }],
          [{ text: "Continue for free", callback_data: "continue_free" }]
        ] }
      });
    } catch (err) {
      log.error(`[EXPIRY] message to ${id} failed: ${err.message}`);
      // 400/403 mean the chat is unreachable or the bot is blocked. Retry anything else.
      if (![400, 403].includes(err.response?.error_code)) await schedule(redis, id, Date.now() + 300000);
    }
  }
}

function startExpiryNotices(options) {
  let running = false, filled = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      if (!filled) { await backfill(options.redis); filled = true; }
      await notifyExpired(options);
    } catch (err) { console.error("[EXPIRY]", err.message); }
    finally { running = false; }
  };
  tick();
  setInterval(tick, 60000).unref();
}

module.exports = { schedule, backfill, notifyExpired, startExpiryNotices };
