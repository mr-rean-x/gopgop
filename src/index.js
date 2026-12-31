'use strict';
process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.message ? e.message : e));

const fs = require('fs');
const path = require('path');
const { Telegraf, Markup } = require('telegraf');
const cfg = require('./config');
const db = require('./db');
const proxy = require('./proxy');
const wa = require('./wa');

if (!cfg.token || !cfg.owner) { console.error('BOT_TOKEN / OWNER_ID missing'); process.exit(1); }

const bot = new Telegraf(cfg.token);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

const armed = new Map();
const giveState = new Map();
const AVATAR = path.join(cfg.dataDir, 'avatar.jpg');
let lastArmed = null;
let bulkJob = null;

const HOOKS = {
  onConnected: (phone) => bot.telegram.sendMessage(cfg.owner,
    `🟢 <b>+${phone}</b> is logged in and sitting in the inbox.`, { parse_mode: 'HTML' }).catch(() => {}),
  onBan: (phone, reason) => bot.telegram.sendMessage(cfg.owner,
    `🚫 <b>+${phone}</b> got banned\n<i>${esc(String(reason || '').slice(0, 150))}</i>\n\nSession logged out and archived. Send a fresh number:\n<code>/give 8801XXXXXXXXX</code>`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🆕 New number', 'm:give')], [Markup.button.callback('📋 List', 'm:list')]]) }).catch(() => {}),
  onRestriction: (phone, r) => bot.telegram.sendMessage(cfg.owner,
    `⚠️ +${phone} reach-out restriction: ${r.remaining || '?'} — ${r.reason || ''}`).catch(() => {})
};

bot.use((ctx, next) => {
  if (String(ctx.from && ctx.from.id) !== cfg.owner) return ctx.reply('⛔ Owner only.');
  return next();
});

const STATUS_ICON = { active: '🟢', offline: '🟡', pending: '⏳', verifying: '🔄', banned: '🚫', dead: '🔴', logged_out: '⚪️' };
const icon = (s) => STATUS_ICON[s] || '❔';

function menu() {
  return Markup.inlineKeyboard([
    [Markup.button.callback('📨 Send OTP', 'm:try'), Markup.button.callback('📚 Bulk OTP', 'm:tryx')],
    [Markup.button.callback('👤 Give + setup', 'm:give'), Markup.button.callback('📋 Numbers', 'm:list')],
    [Markup.button.callback('🗂 Used', 'm:used'), Markup.button.callback('🌐 Proxies', 'm:proxy')],
    [Markup.button.callback('📊 Stats', 'm:stats'), Markup.button.callback('⚙️ Settings', 'm:settings')],
    [Markup.button.callback('❓ Help', 'm:help')]
  ]);
}

const HOME = `🤖 <b>WA OTP Bot</b>

Register numbers and keep the sessions alive, all from Telegram.

<b>Quick start</b>
/give <code>8801XXXXXXXXX</code> — full setup: name, OTP, profile, inbox
/try <code>8801XXXXXXXXX</code> — just send an OTP
/tryx — send to a whole list at once
/otp <code>123456</code> — submit the code you received

Every request exits through a rotating SOCKS5 proxy, and a number that already logged in is locked out of a second run.`;

bot.start((ctx) => ctx.reply(HOME, { parse_mode: 'HTML', ...menu() }));
bot.command('menu', (ctx) => ctx.reply(HOME, { parse_mode: 'HTML', ...menu() }));

bot.command('help', (ctx) => ctx.reply(
`<b>Commands</b>

/give <code>number</code> [Name] — name, OTP, profile setup, straight to inbox
/try <code>number</code> — OTP for one number, then pick SMS or voice
/tryx — bulk OTP, reply with numbers or upload a .txt
/otp <code>code</code> — submit the code
/avatar — reply to a photo to use it on every /give account
/names — manage the random-name pool
/list — every tracked number
/used — numbers already consumed
/check <code>number</code> — status of one number
/logout <code>number</code> — log out and archive the session
/proxy — proxy pool, add / test / reset
/stats — counters
/settings — method order, pacing, profile toggles

<b>Notes</b>
· Method chain is ${esc(cfg.methodOrder.join(' → '))}.
· A successful login moves the number to <b>Used</b>. Force it with 🔁 if you really want it again.
· <code>wa_old</code> only works when the number still has official WhatsApp running.`,
  { parse_mode: 'HTML', ...menu() }));

// ---------------- single try ----------------
function methodKeyboard(phone, force) {
  const f = force ? 1 : 0;
  return Markup.inlineKeyboard([
    [Markup.button.callback('📩 SMS', `c:${phone}:sms:${f}`), Markup.button.callback('📞 Voice call', `c:${phone}:voice:${f}`)],
    [Markup.button.callback('💬 WhatsApp (old)', `c:${phone}:wa_old:${f}`)],
    [Markup.button.callback('« Menu', 'm:home')]
  ]);
}

async function openTry(ctx, raw, force) {
  const phone = wa.normalizePhone(raw);
  if (!phone) return ctx.reply('❌ Invalid number. Example: <code>/try 8801XXXXXXXXX</code>', { parse_mode: 'HTML' });

  if (db.isUsed(phone) && !force) {
    return ctx.reply(
      `🗂 <b>+${phone}</b> is already in the used list.\n\nSend anyway?`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🔁 Force resend', `c:${phone}:sms:1`)],
        [Markup.button.callback('« Menu', 'm:home')]
      ]) });
  }

  db.set(phone, { status: 'pending' });
  await ctx.reply(`📱 <b>+${phone}</b>\nPick the delivery method:`, { parse_mode: 'HTML', ...methodKeyboard(phone, force) });
}

bot.command(['try', 'add'], (ctx) => openTry(ctx, (ctx.message.text.split(/\s+/)[1] || ''), false));

// ---------------- give + profile setup ----------------
function pickName() {
  const pool = db.setting('names') || cfg.profileNames;
  return pool[Math.floor(Math.random() * pool.length)];
}
function pickAbout() {
  const pool = db.setting('abouts') || cfg.profileAbouts;
  return pool[Math.floor(Math.random() * pool.length)];
}

async function profileSetup(phone, st) {
  const c = wa.clientOf(phone);
  if (!c) return [];
  const done = [];
  const step = async (label, fn) => {
    try { await fn(); done.push(label); }
    catch (e) { console.error('[profile]', label, phone, e.message); }
  };

  if (st.name) await step(`name → ${st.name}`, () => c.changeName(st.name));
  if (cfg.profileAboutOn) {
    const about = st.about || pickAbout();
    await step(`about → ${about}`, () => c.changeAbout(about));
  }
  if (fs.existsSync(AVATAR)) await step('avatar', () => c.changeProfilePicture(fs.readFileSync(AVATAR)));
  if (cfg.profilePrivacy) {
    await step('privacy', async () => {
      for (const [k, v] of [['last_seen', 'contacts'], ['profile_picture', 'contacts'], ['status', 'contacts']]) {
        try { await c.changePrivacySetting(k, v); } catch {}
      }
    });
  }
  return done;
}

bot.command('give', async (ctx) => {
  const parts = ctx.message.text.split(/\s+/).slice(1);
  const phone = wa.normalizePhone(parts[0] || '');
  const inlineName = parts.slice(1).join(' ').trim() || null;
  if (!phone) return ctx.reply('❌ Invalid number. Example: <code>/give 8801XXXXXXXXX</code>\n\nWith a name: <code>/give 8801XXXXXXXXX Rahim</code>', { parse_mode: 'HTML' });

  if (db.isUsed(phone)) {
    return ctx.reply(`🗂 <b>+${phone}</b> is already in the used list.\n\nLog in again anyway?`,
      { parse_mode: 'HTML', ...Markup.inlineKeyboard([
        [Markup.button.callback('🔁 Force', `g:keep:${phone}`)],
        [Markup.button.callback('« Menu', 'm:home')]
      ]) });
  }

  const suggested = inlineName || pickName();
  giveState.set(phone, { name: suggested, about: null, stage: 'name' });
  db.set(phone, { status: 'pending', profileName: suggested });

  if (inlineName) return showGiveMethods(ctx, phone);

  await ctx.reply(
    `👤 <b>+${phone}</b>\n\nProfile name I'll register it with:\n<b>${esc(suggested)}</b>\n\nKeep it, or give me your own.`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('✅ Keep this name', `g:keep:${phone}`)],
      [Markup.button.callback('✏️ Type my own', `g:own:${phone}`)],
      [Markup.button.callback('⏭ No name', `g:skip:${phone}`)],
      [Markup.button.callback('« Menu', 'm:home')]
    ]) });
});

function showGiveMethods(ctx, phone) {
  return ctx.reply(
    `📱 <b>+${phone}</b>\nProfile ready. Pick the delivery method:`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('📩 SMS', `g:m:${phone}:sms`), Markup.button.callback('📞 Voice call', `g:m:${phone}:voice`)],
      [Markup.button.callback('💬 WhatsApp (old)', `g:m:${phone}:wa_old`)],
      [Markup.button.callback('« Menu', 'm:home')]
    ]) });
}

bot.action(/^g:keep:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const phone = ctx.match[1];
  if (!giveState.has(phone)) giveState.set(phone, { name: pickName(), about: null, stage: 'name' });
  await showGiveMethods(ctx, phone);
});

bot.action(/^g:skip:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  const phone = ctx.match[1];
  giveState.set(phone, { name: null, about: null, stage: 'name' });
  db.set(phone, { profileName: null });
  await showGiveMethods(ctx, phone);
});

bot.action(/^g:own:(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  giveState.set(ctx.match[1], { name: null, about: null, stage: 'awaitName' });
  await ctx.reply(`✏️ Send the display name for +${ctx.match[1]} (max 25 chars).`);
});

bot.action(/^g:m:(\d+):(\w+)$/, (ctx) => sendCode(ctx, ctx.match[1], ctx.match[2], 1, true));

// ---------------- send code ----------------
bot.action(/^c:(\d+):(\w+):(\d)$/, (ctx) => sendCode(ctx, ctx.match[1], ctx.match[2], ctx.match[3], false));

async function sendCode(ctx, phone, method, forceFlag, isGive) {
  const st = giveState.get(phone) || null;
  const nameOpt = isGive && st ? st.name : null;

  await ctx.answerCbQuery('Requesting...').catch(() => {});
  await ctx.editMessageText(`📱 <b>+${phone}</b>\n⏳ Requesting OTP via ${esc(method.toUpperCase())}...`, { parse_mode: 'HTML' }).catch(() => {});

  let used = method;
  let err = null;
  try {
    const r = await wa.requestCodeWithFallback(phone, method, async (failed, kind) => {
      await ctx.reply(`↪️ ${esc(failed)} failed (${kind}), trying the next method...`).catch(() => {});
    }, nameOpt ? { name: nameOpt } : {});
    used = r.method;
  } catch (e) { err = e; }

  if (err) {
    const kind = wa.classify(err);
    const wait = wa.retryAfter(err);
    db.set(phone, { status: 'pending', reason: kind });
    const msg = {
      too_many: '🚫 Hourly limit reached on this number. Wait about an hour.',
      too_recent: `⏱️ A code just went out. Retry in ${wait || 60}s.`,
      bad_token: '🔑 Device token rejected. Run /try again so a new key is built.',
      no_routes: '📵 No route works (SMS, voice and wa_old all failed). Change the number.',
      blocked: '🚫 Number looks blocked. Use a fresh one.',
      network: '🌐 Network/proxy failure. Check /proxy, then retry.',
      not_registered: '💬 wa_old needs the number to still have official WhatsApp installed.',
      unknown: `❌ Failed: ${esc(String(err.message || err).slice(0, 200))}`
    }[kind] || `❌ Failed: ${esc(String(err.message || err).slice(0, 200))}`;

    return ctx.reply(`${msg}\n\n<code>/try ${phone}</code>`, {
      parse_mode: 'HTML',
      ...Markup.inlineKeyboard([
        [Markup.button.callback('🔁 Retry', `c:${phone}:${method}:1`)],
        [Markup.button.callback('🆕 New number', 'm:give')]
      ])
    });
  }

  db.set(phone, { status: 'pending', method: used, codeSentAt: Date.now() });
  armed.set(phone, { at: Date.now(), method: used });
  lastArmed = phone;

  const tail = isGive ? '\n\nAfter the code I set the profile up and drop it straight into the inbox.' : '';
  await ctx.reply(
    `📨 OTP sent to <b>+${phone}</b> via ${esc(used)}.\n\nNow send the code:\n<code>/otp 123456</code>${tail}`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('📞 Voice call instead', `c:${phone}:voice:1`)],
      [Markup.button.callback('🔁 Resend SMS', `c:${phone}:sms:1`)]
    ]) });

  const rec = wa.pendingOf(phone);
  if (rec && rec.push) {
    rec.push.then((code) => {
      if (code) ctx.reply(`⚡ Code caught from the silent push: <code>${esc(code)}</code>\nSubmit it with <code>/otp ${esc(code)}</code>`, { parse_mode: 'HTML' }).catch(() => {});
    }).catch(() => {});
  }
}

// ---------------- otp ----------------
bot.command('otp', async (ctx) => {
  const parts = ctx.message.text.split(/\s+/).slice(1);
  let phone = null;
  let code = null;

  for (const p of parts) {
    const digits = p.replace(/\D/g, '');
    if (!code && digits.length >= 4 && digits.length <= 8) { code = digits; continue; }
    const n = wa.normalizePhone(p);
    if (n && !phone) phone = n;
  }
  if (!phone) phone = lastArmed;
  if (!phone) return ctx.reply('❌ No number is waiting for a code. Start with /give.');
  if (!code) return ctx.reply(`Usage: <code>/otp 123456</code> (armed number: +${phone})`, { parse_mode: 'HTML' });

  const a = armed.get(phone);
  if (a && Date.now() - a.at > cfg.otpWindowMs) {
    armed.delete(phone);
    return ctx.reply('⌛ That code window expired. Send /try again.');
  }

  await finishVerify(ctx, phone, code);
});

async function finishVerify(ctx, phone, code) {
  if (code.length < 4) return ctx.reply('❌ Code looks wrong. Send the digits only.');
  await ctx.reply('⏳ Verifying...');

  const st = giveState.get(phone) || null;
  let canonical;
  try {
    canonical = await wa.submitCode(phone, code, {
      name: st && st.name ? st.name : undefined,
      solveCaptcha: async ({ image, audio }) => {
        if (image) await ctx.replyWithPhoto({ source: image }, { caption: '🔒 CAPTCHA — send the text you see.' });
        else if (audio) await ctx.replyWithVoice({ source: audio }, { caption: '🔒 CAPTCHA — send what you hear.' });
        await ctx.reply('Waiting for the CAPTCHA answer (3 min)...');
        const answer = await waitNext(180000);
        return answer || null;
      },
      twoFactorPin: async () => {
        await ctx.reply('🔐 This number has a 2FA PIN. Send it:');
        const answer = await waitNext(180000);
        return answer ? answer.replace(/\D/g, '') : null;
      }
    });
  } catch (e) {
    const kind = wa.classify(e);
    return ctx.reply(`❌ Verification failed (${kind}): ${esc(String(e.message || e).slice(0, 200))}\n\n<code>/try ${phone}</code>`, { parse_mode: 'HTML' });
  }

  armed.delete(phone);
  db.set(canonical, { status: 'verifying', profileName: st ? st.name : null });
  await ctx.reply(`✅ +${canonical} registered. Logging in...`);

  try { await wa.connect(canonical, HOOKS); }
  catch (e) {
    giveState.delete(phone);
    return ctx.reply(`⚠️ Registered, but login failed: ${esc(String(e.message || e).slice(0, 200))}`);
  }

  db.set(canonical, { status: 'active', name: (st && st.name) || cfg.waName });
  db.markUsed(canonical, { method: (db.get(canonical) || {}).method || null, profile: st ? st.name : null });
  giveState.delete(phone);

  if (st) {
    await ctx.reply('⚙️ Setting the profile up...');
    const done = await profileSetup(canonical, st);
    return ctx.reply(
      `🟢 <b>+${canonical}</b> is live in the inbox.\n\n${done.length ? 'Applied: ' + esc(done.join(', ')) : 'Profile left at defaults.'}\n🗂 Locked into the used list.`,
      { parse_mode: 'HTML', ...menu() });
  }

  await ctx.reply(`🟢 +${canonical} is live. Moved to the used list.`);
}

const waiters = [];
function waitNext(ms = 300000) {
  return new Promise((resolve) => {
    const w = { resolve: (v) => { clearTimeout(t); const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); resolve(v); } };
    const t = setTimeout(() => { const i = waiters.indexOf(w); if (i >= 0) waiters.splice(i, 1); resolve(null); }, ms);
    waiters.push(w);
  });
}

// ---------------- bulk ----------------
async function parseNumbers(text) {
  const out = [];
  const seen = new Set();
  for (const tok of String(text || '').split(/[\s,;]+/)) {
    const n = wa.normalizePhone(tok);
    if (!n || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

bot.command('tryx', async (ctx) => {
  const inline = ctx.message.text.split(/\s+/).slice(1).join(' ');
  if (inline.trim()) return startBulk(ctx, await parseNumbers(inline));
  bulkJob = { stage: 'numbers' };
  await ctx.reply(
    `📚 <b>Bulk OTP</b>\n\nSend the numbers, one per line or comma separated (max ${cfg.bulkMax}), or upload a .txt.\n\nUsed, pending and active numbers are skipped automatically.`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('« Cancel', 'm:home')]]) });
});

async function startBulk(ctx, numbers) {
  if (!numbers.length) return ctx.reply('❌ No valid numbers found.');
  if (numbers.length > cfg.bulkMax) numbers = numbers.slice(0, cfg.bulkMax);

  const skipUsed = numbers.filter(n => db.isUsed(n));
  const todo = numbers.filter(n => !db.isUsed(n));

  bulkJob = { stage: 'run', numbers: todo, method: cfg.methodOrder[0], ok: [], fail: [] };

  await ctx.reply(
    `📚 <b>${todo.length}</b> number(s) queued${skipUsed.length ? `, ${skipUsed.length} skipped as used` : ''}.\nDelivery method:`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('📩 SMS', 'b:sms'), Markup.button.callback('📞 Voice call', 'b:voice')],
      [Markup.button.callback('💬 WhatsApp (old)', 'b:wa_old')],
      [Markup.button.callback('« Cancel', 'm:home')]
    ]) });
}

bot.action(/^b:(\w+)$/, async (ctx) => {
  if (!bulkJob || bulkJob.stage !== 'run') return ctx.answerCbQuery('No job queued.').catch(() => {});
  await ctx.answerCbQuery().catch(() => {});
  bulkJob.method = ctx.match[1];
  bulkJob.stage = 'working';
  await ctx.editMessageText(`⚙️ Running ${bulkJob.numbers.length} number(s) via ${esc(bulkJob.method)}...`).catch(() => {});
  runBulk(ctx).catch((e) => console.error('[bulk]', e.message));
});

async function runBulk(ctx) {
  const job = bulkJob;
  for (let i = 0; i < job.numbers.length; i++) {
    if (bulkJob !== job) return;
    const phone = job.numbers[i];
    let used = job.method;
    let err = null;

    db.set(phone, { status: 'pending' });
    try {
      const r = await wa.requestCodeWithFallback(phone, job.method, null);
      used = r.method;
    } catch (e) { err = e; }

    if (err) {
      const kind = wa.classify(err);
      job.fail.push({ phone, kind });
      db.set(phone, { status: 'pending', reason: kind });
    } else {
      job.ok.push({ phone, method: used });
      db.set(phone, { status: 'pending', method: used, codeSentAt: Date.now() });
      armed.set(phone, { at: Date.now(), method: used });
      lastArmed = phone;
      await ctx.reply(
        `✅ <b>+${phone}</b> OTP sent (${esc(used)})  ·  ${job.ok.length}/${job.numbers.length}`,
        { parse_mode: 'HTML', ...Markup.inlineKeyboard([
          [Markup.button.callback('📞 Voice', `c:${phone}:voice:1`)],
          [Markup.button.callback('🔁 SMS', `c:${phone}:sms:1`)]
        ]) }).catch(() => {});
    }

    if (i < job.numbers.length - 1) await sleep(cfg.bulkDelayMs + Math.floor(Math.random() * cfg.bulkJitterMs));
  }

  bulkJob = null;
  const okLines = job.ok.map((r, i) => `${i + 1}. ✅ +${r.phone} · ${r.method}`);
  const failLines = job.fail.map((r) => `· +${r.phone} — ${r.kind}`);

  let out = `🏁 <b>Bulk finished</b>\n\n✅ delivered: ${job.ok.length}\n❌ failed: ${job.fail.length}`;
  if (okLines.length) out += `\n\n<b>Sent</b>\n${okLines.join('\n')}`;
  if (failLines.length) out += `\n\n<b>Failed</b>\n${failLines.join('\n')}`;

  await ctx.reply(out, { parse_mode: 'HTML', ...menu() }).catch(() => {});
}

// ---------------- lists ----------------
bot.command('list', (ctx) => showList(ctx));
bot.action('m:list', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); showList(ctx); });

async function showList(ctx) {
  const all = db.all();
  if (!all.length) return ctx.reply('📭 Empty. Start with /give.', menu());
  const order = ['active', 'offline', 'pending', 'verifying', 'dead', 'banned', 'logged_out'];
  const lines = all
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status))
    .slice(0, 80)
    .map((n, i) => `${i + 1}. ${icon(n.status)} +${n.phone} — ${n.status}${n.reason ? ' · ' + esc(String(n.reason).slice(0, 40)) : ''}`);
  await ctx.reply(`📋 <b>${all.length} number(s)</b>\n\n${lines.join('\n')}`, { parse_mode: 'HTML', ...menu() });
}

bot.command('used', (ctx) => showUsed(ctx));
bot.action('m:used', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); showUsed(ctx); });

async function showUsed(ctx) {
  const all = db.usedAll();
  if (!all.length) return ctx.reply('🗂 No numbers consumed yet.', menu());
  const lines = all.slice(0, 100).map((r, i) => `${i + 1}. 🔒 +${r.phone} · ${new Date(r.at).toISOString().slice(0, 16).replace('T', ' ')}`);
  await ctx.reply(`🗂 <b>${all.length} used number(s)</b> — locked out of re-login\n\n${lines.join('\n')}`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('🔓 Clear used list', 'u:clear')],
      [Markup.button.callback('« Menu', 'm:home')]
    ]) });
}

bot.action('u:clear', async (ctx) => {
  await ctx.answerCbQuery('Cleared').catch(() => {});
  db.clearUsed();
  await ctx.reply('🔓 Used list cleared. Every number can be tried again.');
});

bot.command('check', async (ctx) => {
  const phone = wa.normalizePhone(ctx.message.text.split(/\s+/)[1] || '');
  if (!phone) return ctx.reply('Usage: /check 8801XXXXXXXXX');
  const rec = db.get(phone);
  if (!rec) return ctx.reply(`❔ +${phone} is not tracked.`);
  await ctx.reply(
    `${icon(rec.status)} +${phone} → ${rec.status}${wa.isOnline(phone) ? ' (client online)' : ''}${db.isUsed(phone) ? '\n🗂 in used list' : ''}${rec.reason ? '\nreason: ' + esc(rec.reason) : ''}`,
    { parse_mode: 'HTML' });
});

bot.command('logout', async (ctx) => {
  const phone = wa.normalizePhone(ctx.message.text.split(/\s+/)[1] || '');
  if (!phone) return ctx.reply('Usage: /logout 8801XXXXXXXXX');
  await wa.logout(phone);
  await ctx.reply(`⚪️ +${phone} logged out and archived.`);
});

bot.command('stats', (ctx) => showStats(ctx));
bot.action('m:stats', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); showStats(ctx); });

function showStats(ctx) {
  const s = proxy.stats();
  return ctx.reply(
    `📊 <b>Stats</b>

🟢 active: ${db.count('active')}
🟡 offline: ${db.count('offline')}
⏳ pending: ${db.count('pending')}
🚫 banned: ${db.count('banned')}
⚪️ logged out: ${db.count('logged_out')}
🗂 used: ${db.usedCount()}

🌐 proxies: ${s.healthy}/${s.total} healthy, ${s.cooling} cooling
🔌 live clients: ${wa.onlineCount()}`,
    { parse_mode: 'HTML', ...menu() });
}

// ---------------- proxies ----------------
bot.command(['proxy', 'proxies'], (ctx) => showProxy(ctx));
bot.action('m:proxy', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); showProxy(ctx); });

async function showProxy(ctx) {
  const s = proxy.stats();
  const recs = Object.entries(db.proxiesAll()).slice(0, 40);
  const now = Date.now();
  const lines = recs.map(([key, r]) => {
    const state = (r.cooldownUntil || 0) > now ? `🧊 ${Math.ceil(((r.cooldownUntil || 0) - now) / 1000)}s`
      : (r.fails || 0) >= cfg.proxyMaxFails ? '🔴 dead' : '🟢 ok';
    return `${state} ${key}${r.fails ? ` · fails ${r.fails}` : ''}`;
  });

  await ctx.reply(
    `🌐 <b>Proxy pool</b> — ${s.healthy}/${s.total} healthy${cfg.proxyEnabled ? '' : ' · <b>DISABLED</b>'}

${lines.join('\n') || '(empty)'}

Send <code>/proxy add</code> then paste <code>host:port:user:pass</code> lines, or upload a .txt.`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('➕ Add', 'p:add'), Markup.button.callback('🧪 Test all', 'p:test')],
      [Markup.button.callback('♻️ Reset health', 'p:reset'), Markup.button.callback(cfg.proxyEnabled ? '⏸ Disable' : '▶️ Enable', 'p:toggle')],
      [Markup.button.callback('« Menu', 'm:home')]
    ]) });
}

bot.action('p:add', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  bulkJob = { stage: 'proxy' };
  await ctx.reply('➕ Paste the proxy lines (<code>host:port:user:pass</code>) or upload a .txt.', { parse_mode: 'HTML' });
});

bot.action('p:test', async (ctx) => {
  await ctx.answerCbQuery('Testing...').catch(() => {});
  const net = require('net');
  const results = [];
  for (const key of Object.keys(db.proxiesAll())) {
    const r = db.proxyRec(key);
    const ok = await new Promise((resolve) => {
      const s = net.connect({ host: r.host, port: r.port });
      let done = false;
      const finish = (v) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(v); };
      s.setTimeout(6000);
      s.once('connect', () => finish(true));
      s.once('timeout', () => finish(false));
      s.once('error', () => finish(false));
    });
    db.setProxy(key, ok ? { fails: 0, okAt: Date.now(), cooldownUntil: 0 } : { fails: cfg.proxyMaxFails, cooldownUntil: Date.now() + cfg.proxyCooldownMs });
    results.push(`${ok ? '🟢' : '🔴'} ${key}`);
  }
  await ctx.reply(`🧪 Test result\n\n${results.join('\n') || '(empty)'}`);
});

bot.action('p:reset', async (ctx) => {
  await ctx.answerCbQuery('Reset').catch(() => {});
  proxy.resetHealth();
  await ctx.reply('♻️ Proxy health reset.');
});

bot.action('p:toggle', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  cfg.proxyEnabled = !cfg.proxyEnabled;
  await ctx.reply(cfg.proxyEnabled ? '▶️ Proxy routing enabled.' : '⏸ Proxy routing disabled — traffic goes out direct.');
});

// ---------------- settings ----------------
bot.command('settings', (ctx) => showSettings(ctx));
bot.action('m:settings', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); showSettings(ctx); });

function showSettings(ctx) {
  return ctx.reply(
    `⚙️ <b>Settings</b>

Method chain: <code>${esc(cfg.methodOrder.join(' → '))}</code>
Bulk gap: ${cfg.bulkDelayMs}–${cfg.bulkDelayMs + cfg.bulkJitterMs} ms
Proxy: ${cfg.proxyEnabled ? 'on' : 'off'} · max fails ${cfg.proxyMaxFails}
Display name: <code>${esc(cfg.waName)}</code>
About on give: ${cfg.profileAboutOn ? 'on' : 'off'} · privacy: ${cfg.profilePrivacy ? 'on' : 'off'}
OTP window: ${Math.round(cfg.otpWindowMs / 60000)} min`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('🔀 Method order', 's:order'), Markup.button.callback('🐢 Bulk gap', 's:gap')],
      [Markup.button.callback(`About ${cfg.profileAboutOn ? 'off' : 'on'}`, 's:about'), Markup.button.callback(`Privacy ${cfg.profilePrivacy ? 'off' : 'on'}`, 's:privacy')],
      [Markup.button.callback('« Menu', 'm:home')]
    ]) });
}

bot.action('s:order', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  bulkJob = { stage: 'order' };
  await ctx.reply(`Send the order, comma separated. Allowed: sms, voice, wa_old\n\nCurrent: <code>${esc(cfg.methodOrder.join(','))}</code>`, { parse_mode: 'HTML' });
});

bot.action('s:gap', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  bulkJob = { stage: 'gap' };
  await ctx.reply(`Send the base gap in milliseconds (0–60000).\n\nCurrent: ${cfg.bulkDelayMs}`);
});

bot.action('s:about', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  cfg.profileAboutOn = !cfg.profileAboutOn;
  await ctx.reply(`About text on /give: ${cfg.profileAboutOn ? 'on' : 'off'}`);
});

bot.action('s:privacy', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  cfg.profilePrivacy = !cfg.profilePrivacy;
  await ctx.reply(`Privacy hardening on /give: ${cfg.profilePrivacy ? 'on' : 'off'}`);
});

bot.action('m:home', async (ctx) => {
  await ctx.answerCbQuery().catch(() => {});
  bulkJob = null;
  await ctx.editMessageText(HOME, { parse_mode: 'HTML', ...menu() }).catch(() => ctx.reply(HOME, { parse_mode: 'HTML', ...menu() }));
});
bot.action('m:try', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Send the number:\n<code>/try 8801XXXXXXXXX</code>', { parse_mode: 'HTML' }); });
bot.action('m:tryx', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Use /tryx and reply with the list.'); });
bot.action('m:give', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('Send the number:\n<code>/give 8801XXXXXXXXX</code>', { parse_mode: 'HTML' }); });
bot.action('m:help', async (ctx) => { await ctx.answerCbQuery().catch(() => {}); await ctx.reply('/give, /try, /tryx, /otp, /list, /used, /proxy, /stats, /settings'); });

// ---------------- avatar + names ----------------
bot.command('avatar', async (ctx) => {
  const msg = ctx.message.reply_to_message;
  if (!msg) return ctx.reply('🖼 Reply to a photo with /avatar to use it on every /give account.');
  const fileId = msg.photo ? msg.photo[msg.photo.length - 1].file_id : (msg.document && msg.document.file_id);
  if (!fileId) return ctx.reply('❌ Reply to a photo or an image file.');
  const link = await ctx.telegram.getFileLink(fileId);
  const buf = Buffer.from(await (await fetch(link.href)).arrayBuffer());
  fs.writeFileSync(AVATAR, buf);
  await ctx.reply(`✅ Avatar saved (${Math.round(buf.length / 1024)} KB). Applied on every /give login.`);
});

bot.command('names', async (ctx) => {
  const arg = ctx.message.text.split(/\s+/).slice(1).join(' ').trim();
  if (!arg) {
    const pool = db.setting('names') || cfg.profileNames;
    return ctx.reply(`👤 <b>Name pool</b>\n\n${pool.map((n, i) => `${i + 1}. ${esc(n)}`).join('\n')}\n\nReplace with:\n<code>/names Name One | Name Two</code>\n\nReset with <code>/names reset</code>`, { parse_mode: 'HTML' });
  }
  if (arg === 'reset') { db.setSetting('names', null); return ctx.reply('♻️ Name pool reset to default.'); }
  const pool = arg.split('|').map(s => s.trim()).filter(Boolean).slice(0, 40);
  if (!pool.length) return ctx.reply('❌ Give at least one name.');
  db.setSetting('names', pool);
  await ctx.reply(`✅ Name pool set (${pool.length} names).`);
});

// ---------------- incoming ----------------
bot.on('document', async (ctx) => {
  const doc = ctx.message.document;
  if (!doc) return;
  try {
    const link = await ctx.telegram.getFileLink(doc.file_id);
    const text = await (await fetch(link.href)).text();

    if (bulkJob && bulkJob.stage === 'proxy') {
      const n = proxy.addMany(text);
      bulkJob = null;
      return ctx.reply(`✅ ${n} proxy line(s) added. Pool now ${proxy.stats().total}.`);
    }
    if (bulkJob && bulkJob.stage === 'numbers') {
      const nums = await parseNumbers(text);
      bulkJob = null;
      return startBulk(ctx, nums);
    }
    const nums = await parseNumbers(text);
    if (nums.length > 1) return startBulk(ctx, nums);
    return ctx.reply('File read, but nothing usable was found.');
  } catch (e) {
    return ctx.reply(`❌ Could not read the file: ${esc(String(e.message || e).slice(0, 150))}`);
  }
});

bot.on('text', async (ctx) => {
  const text = ctx.message.text.trim();
  if (text.startsWith('/')) return;

  for (const [phone, st] of giveState) {
    if (st.stage !== 'awaitName') continue;
    const name = text.replace(/\s+/g, ' ').slice(0, 25).trim();
    if (name.length < 2) return ctx.reply('❌ Name is too short.');
    st.name = name;
    st.stage = 'name';
    db.set(phone, { profileName: name });
    return showGiveMethods(ctx, phone);
  }

  if (bulkJob && bulkJob.stage === 'proxy') {
    const n = proxy.addMany(text);
    bulkJob = null;
    return ctx.reply(`✅ ${n} proxy line(s) added. Pool now ${proxy.stats().total}.`);
  }
  if (bulkJob && bulkJob.stage === 'numbers') {
    const nums = await parseNumbers(text);
    bulkJob = null;
    return startBulk(ctx, nums);
  }
  if (bulkJob && bulkJob.stage === 'order') {
    const order = text.split(',').map(s => s.trim()).filter(m => ['sms', 'voice', 'wa_old'].includes(m));
    if (!order.length) return ctx.reply('❌ Send at least one of: sms, voice, wa_old');
    cfg.methodOrder = order;
    bulkJob = null;
    return ctx.reply(`✅ Method chain: ${esc(order.join(' → '))}`, { parse_mode: 'HTML' });
  }
  if (bulkJob && bulkJob.stage === 'gap') {
    const ms = Number(text.replace(/\D/g, ''));
    if (!Number.isFinite(ms) || ms > 60000) return ctx.reply('❌ Send a number between 0 and 60000.');
    cfg.bulkDelayMs = ms;
    bulkJob = null;
    return ctx.reply(`✅ Bulk gap: ${ms} ms`);
  }

  const w = waiters[0];
  if (w) return w.resolve(text);

  const maybe = wa.normalizePhone(text);
  if (maybe) return openTry(ctx, maybe, false);
  await ctx.reply('ℹ️ Unknown input. /menu for the commands.');
});

bot.catch((err, ctx) => {
  console.error('[bot]', err.message);
  ctx.reply(`❌ Error: ${esc(String(err.message || err).slice(0, 200))}`).catch(() => {});
});

(async () => {
  proxy.loadFromDisk();

  await bot.telegram.setMyCommands([
    { command: 'start', description: 'Main menu' },
    { command: 'give', description: 'Full onboarding for one number' },
    { command: 'try', description: 'Send an OTP only' },
    { command: 'tryx', description: 'Bulk OTP to a list' },
    { command: 'otp', description: 'Submit a received code' },
    { command: 'list', description: 'Tracked numbers' },
    { command: 'used', description: 'Numbers already consumed' },
    { command: 'check', description: 'Status of one number' },
    { command: 'logout', description: 'Log out and archive' },
    { command: 'proxy', description: 'Proxy pool' },
    { command: 'stats', description: 'Counters' },
    { command: 'settings', description: 'Bot settings' }
  ]).catch(() => {});

  await bot.telegram.sendMessage(cfg.owner, '🚀 Bot up. Restoring sessions...').catch(() => {});
  bot.launch().catch((e) => console.error('[launch]', e.message));
  await wa.restore(HOOKS);
  await bot.telegram.sendMessage(cfg.owner, '✅ Restore done. /menu to start.').catch(() => {});
})();
