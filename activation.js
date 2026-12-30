"use strict";
// Admin-only manual subscription activation. Session state lives in Redis so it survives restarts.
const crypto = require("crypto");

const { schedule } = require("./expiry");
const SESSION_TTL = 600;
const PLANS = { premium: "Premium", pro: "Pro" };
const flowKey = id => `jv:admin-activation:${id}`;
const accountKey = id => `jv:account:${id}`;
const parse = raw => (typeof raw === "string" ? JSON.parse(raw) : raw);

// Calendar months in UTC. 31 Jan + 1 month = last day of February.
function addMonthsUTC(ms, months) {
  const d = new Date(ms);
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, lastDay));
  return d.getTime();
}

function registerActivation(bot, { redis, isAdmin, log = console }) {
  const say = msg => log.log(`[ADMIN] ${msg}`);
  const fail = (what, err) => log.error(`[ADMIN] ${what}: ${err.message || err}`);
  const REDIS_DOWN = "⚠️ Upstash Redis is not responding. Nothing was confirmed. Try again, and check Render logs.";
  const buttons = rows => ({ reply_markup: { inline_keyboard: rows } });

  // Returns true only for an authorized admin in a private chat.
  async function allowed(ctx, what) {
    const ok = isAdmin(ctx) && ctx.chat?.type === "private";
    say(`${what}: UID ${ctx.from?.id} ${ok ? "authorized" : "DENIED"}`);
    if (ok) return true;
    if (ctx.callbackQuery) await ctx.answerCbQuery("Not authorized", { show_alert: true });
    else await ctx.reply("⛔ This command is restricted to authorized administrators (private chat only).");
    return false;
  }
  const save = (adminId, flow) => redis.set(flowKey(adminId), JSON.stringify(flow), { ex: SESSION_TTL });

  // Loads the session a button belongs to; rejects old, cancelled or out-of-order buttons.
  async function session(ctx, sid, step) {
    const flow = parse(await redis.get(flowKey(ctx.from.id)));
    if (flow && flow.sid === sid && flow.step === step) return flow;
    await ctx.reply("This button has expired or was already used. Send /activate to start again.");
    return null;
  }
  function action(pattern, step, handler) {
    bot.action(pattern, async ctx => {
      if (!(await allowed(ctx, `callback ${step}`))) return;
      try {
        await ctx.answerCbQuery();
        const flow = await session(ctx, ctx.match[1], step);
        if (flow) await handler(ctx, flow, ctx.match[2]);
      } catch (err) {
        fail(`callback ${step} failed`, err);
        await ctx.reply(REDIS_DOWN);
      }
    });
  }

  bot.command("activate", async ctx => {
    if (!(await allowed(ctx, "/activate"))) return;
    // Reply before touching Redis so the admin is never left waiting.
    await ctx.reply("Activation panel opened. Send the customer's Telegram UID.");
    try {
      await save(ctx.from.id, { sid: crypto.randomBytes(6).toString("hex"), step: "uid" });
      say(`activation session created for admin ${ctx.from.id}`);
    } catch (err) {
      fail("session creation failed", err);
      await ctx.reply(REDIS_DOWN);
    }
  });

  bot.command("cancel", async ctx => {
    if (!(await allowed(ctx, "/cancel"))) return;
    try {
      await redis.del(flowKey(ctx.from.id));
      await ctx.reply("Activation cancelled.");
    } catch (err) {
      fail("cancel failed", err);
      await ctx.reply(REDIS_DOWN);
    }
  });

  // Users see their own plan. Admins can also use /plan TELEGRAM_UID.
  bot.command("plan", async ctx => {
    if (ctx.chat?.type !== "private") return ctx.reply("Send /plan to me in a private chat.");
    const arg = String(ctx.message.text || "").trim().split(/\s+/)[1] || "";
    const lookup = arg && isAdmin(ctx);
    if (lookup && !/^\d{5,20}$/.test(arg)) return ctx.reply("Usage: /plan TELEGRAM_UID");
    const target = lookup ? arg : String(ctx.from.id);
    try {
      const a = parse(await redis.get(accountKey(target)));
      const end = Number(a?.expires_at);
      const head = lookup ? `UID: ${target}\n` : "";
      if (!(end > Date.now()) || (a.status && a.status !== "active")) return await ctx.reply(`${head}Plan: FREE\nNo active paid plan.`);
      const min = Math.ceil((end - Date.now()) / 60000);
      const date = ms => `${new Date(Number(ms)).toISOString().slice(0, 16).replace("T", " ")} UTC`;
      await ctx.reply(`${head}Plan: ${String(a.plan).toUpperCase()}\nActivated: ${a.activated_at ? date(a.activated_at) : "-"}\nExpires: ${date(end)}\nTime left: ${Math.floor(min / 1440)}d ${Math.floor(min % 1440 / 60)}h ${min % 60}m`);
    } catch (err) {
      fail("plan lookup failed", err);
      await ctx.reply(REDIS_DOWN);
    }
  });

  bot.on("text", async (ctx, next) => {
    const input = String(ctx.message.text || "").trim();
    if (input.startsWith("/") || !isAdmin(ctx) || ctx.chat?.type !== "private") return next();
    try {
      const flow = parse(await redis.get(flowKey(ctx.from.id)));
      if (!flow || flow.step !== "uid") return;
      if (!/^\d{5,20}$/.test(input)) {
        say(`invalid UID from admin ${ctx.from.id}`);
        return await ctx.reply("Invalid Telegram UID. Send only the numeric UID, or /cancel.");
      }
      Object.assign(flow, { telegram_id: input, step: "plan" });
      await save(ctx.from.id, flow);
      say(`UID ${input} accepted`);
      await ctx.reply(`Customer UID: ${input}\nChoose the plan:`, buttons([[
        { text: "⭐ Premium", callback_data: `jva:plan:${flow.sid}:premium` },
        { text: "🚀 Pro", callback_data: `jva:plan:${flow.sid}:pro` }
      ]]));
    } catch (err) {
      fail("UID step failed", err);
      await ctx.reply(REDIS_DOWN);
    }
  });

  action(/^jva:plan:([a-f0-9]{12}):(premium|pro)$/, "plan", async (ctx, flow, plan) => {
    Object.assign(flow, { plan, step: "duration" });
    await save(ctx.from.id, flow);
    say(`plan ${plan} selected for UID ${flow.telegram_id}`);
    await ctx.editMessageText(`UID: ${flow.telegram_id}\nPlan: ${PLANS[plan]}\nChoose duration:`, buttons([[
      { text: "1 Month", callback_data: `jva:months:${flow.sid}:1` },
      { text: "3 Months", callback_data: `jva:months:${flow.sid}:3` }
    ]]));
  });

  action(/^jva:months:([a-f0-9]{12}):(1|3)$/, "duration", async (ctx, flow, months) => {
    Object.assign(flow, { months: Number(months), step: "confirm" });
    const current = parse(await redis.get(accountKey(flow.telegram_id)));
    await save(ctx.from.id, flow);
    say(`duration ${months} month(s) selected for UID ${flow.telegram_id}`);
    const warning = current && Number(current.expires_at) > Date.now()
      ? `\n\n⚠️ This replaces the active ${String(current.plan).toUpperCase()} plan (expires ${new Date(Number(current.expires_at)).toISOString()}). Remaining time is not added.`
      : "";
    await ctx.editMessageText(`Confirm activation\nUID: ${flow.telegram_id}\nPlan: ${PLANS[flow.plan]}\nDuration: ${months} month(s)${warning}`, buttons([[
      { text: "✅ Confirm", callback_data: `jva:confirm:${flow.sid}` },
      { text: "✖ Cancel", callback_data: `jva:abort:${flow.sid}` }
    ]]));
  });

  action(/^jva:abort:([a-f0-9]{12})$/, "confirm", async ctx => {
    await redis.del(flowKey(ctx.from.id));
    await ctx.editMessageText("Activation cancelled.");
  });

  action(/^jva:confirm:([a-f0-9]{12})$/, "confirm", async (ctx, flow) => {
    // GETDEL consumes the session atomically, so a double tap activates only once.
    const taken = parse(await redis.getdel(flowKey(ctx.from.id)));
    if (!taken || taken.sid !== flow.sid) return;
    const now = Date.now();
    const expiresAt = addMonthsUTC(now, taken.months);
    const record = {
      telegram_id: taken.telegram_id, plan: taken.plan, status: "active",
      activated_at: now, expires_at: expiresAt, duration_months: taken.months,
      activated_by: String(ctx.from.id)
    };
    try {
      const result = await redis.set(accountKey(taken.telegram_id), JSON.stringify(record), { ex: Math.ceil((expiresAt - now) / 1000) });
      if (result !== "OK") throw new Error("write not acknowledged");
    } catch (err) {
      fail(`Redis write FAILED for UID ${taken.telegram_id}`, err);
      return ctx.editMessageText(`❌ Activation NOT confirmed for UID ${taken.telegram_id}.\nCheck with /plan ${taken.telegram_id} before trying again.`);
    }
    // The plan is already saved; a queue error must not report activation as failed.
    try { await schedule(redis, taken.telegram_id, expiresAt); } catch (err) { fail("expiry notice not queued", err); }
    say(`Redis write OK; activation complete: UID ${taken.telegram_id}, ${taken.plan}, ${taken.months} month(s), by ${ctx.from.id}`);
    await ctx.editMessageText(`✅ Plan activated\nUID: ${taken.telegram_id}\nPlan: ${PLANS[taken.plan]}\nDuration: ${taken.months} month(s)\nExpires: ${new Date(expiresAt).toISOString()}`);
  });

  // Buttons from older bot versions must never activate anything.
  bot.action(/^jv(choose|activate):/, ctx => ctx.answerCbQuery("Expired button. Send /activate again.", { show_alert: true }));
}

module.exports = { registerActivation, addMonthsUTC };
