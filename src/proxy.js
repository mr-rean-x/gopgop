'use strict';
const fs = require('fs');
const net = require('net');
const path = require('path');
const cfg = require('./config');
const db = require('./db');

const FILE = path.join(cfg.dataDir, 'proxies.txt');
const OK_TTL = 60 * 1000;

// whalibmob reads SOCKS_PROXY from process.env, which is global, so
// proxy-switched network calls must not overlap.
let chain = Promise.resolve();
function lock(fn) {
  const p = chain.then(fn, fn);
  chain = p.then(() => {}, () => {});
  return p;
}

function build(host, port, user, pass) {
  if (!host || !Number.isFinite(port) || port < 1 || port > 65535) return null;
  const auth = user ? `${encodeURIComponent(user)}:${encodeURIComponent(pass)}@` : '';
  return { key: `${host}:${port}`, host, port, url: `socks5://${auth}${host}:${port}` };
}

function parseLine(line) {
  let s = String(line || '').trim();
  if (!s || s.startsWith('#')) return null;
  if (/^socks/i.test(s)) {
    try {
      const u = new URL(s);
      return build(u.hostname, Number(u.port) || 1080, decodeURIComponent(u.username || ''), decodeURIComponent(u.password || ''));
    } catch { return null; }
  }
  const p = s.split(':').map(x => x.trim());
  if (p.length === 2) return build(p[0], Number(p[1]), '', '');
  if (p.length >= 4) return build(p[0], Number(p[1]), p[2], p.slice(3).join(':'));
  return null;
}

function parseMany(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const p = parseLine(line);
    if (p) out.push(p);
  }
  return out;
}

function addMany(text) {
  const list = parseMany(text);
  let added = 0;
  for (const p of list) {
    if (db.proxyRec(p.key)) continue;
    db.setProxy(p.key, { url: p.url, host: p.host, port: p.port, fails: 0, okAt: 0, cooldownUntil: 0, lastUsed: 0, addedAt: Date.now() });
    added++;
  }
  persist();
  return added;
}

function persist() {
  const lines = Object.values(db.proxiesAll()).map(r => {
    const u = new URL(r.url);
    return `${u.hostname}:${u.port}:${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`;
  });
  try {
    fs.mkdirSync(cfg.dataDir, { recursive: true });
    fs.writeFileSync(FILE, lines.join('\n') + (lines.length ? '\n' : ''));
  } catch (e) { console.error('[proxy] persist', e.message); }
}

function loadFromDisk() {
  try {
    const list = parseMany(fs.readFileSync(FILE, 'utf8'));
    for (const p of list) {
      if (db.proxyRec(p.key)) continue;
      db.setProxy(p.key, { url: p.url, host: p.host, port: p.port, fails: 0, okAt: 0, cooldownUntil: 0, lastUsed: 0, addedAt: Date.now() });
    }
    return list.length;
  } catch { return 0; }
}

const healthy = (key) => {
  const r = db.proxyRec(key);
  if (!r) return false;
  if ((r.cooldownUntil || 0) > Date.now()) return false;
  return (r.fails || 0) < cfg.proxyMaxFails;
};

const pool = () => Object.keys(db.proxiesAll()).filter(healthy);

function pick(phone) {
  const live = pool();
  if (!live.length) return null;
  const rec = phone ? db.get(phone) : null;
  const sticky = rec && rec.proxyKey;
  if (sticky && live.includes(sticky)) {
    db.setProxy(sticky, { lastUsed: Date.now() });
    const r = db.proxyRec(sticky);
    return { key: sticky, url: r.url, host: r.host, port: r.port };
  }
  live.sort((a, b) => (db.proxyRec(a).lastUsed || 0) - (db.proxyRec(b).lastUsed || 0));
  const key = live[0];
  const r = db.proxyRec(key);
  db.setProxy(key, { lastUsed: Date.now() });
  if (phone) db.set(phone, { proxyKey: key });
  return { key, url: r.url, host: r.host, port: r.port };
}

function alive(p) {
  const r = db.proxyRec(p.key);
  if (r && r.okAt && Date.now() - r.okAt < OK_TTL) return Promise.resolve(true);
  return new Promise((resolve) => {
    const s = net.connect({ host: p.host, port: p.port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { s.destroy(); } catch {} resolve(v); };
    s.setTimeout(cfg.proxyPreflightMs);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error', () => finish(false));
  });
}

const markOk = (p) => db.setProxy(p.key, { fails: 0, okAt: Date.now(), cooldownUntil: 0, lastErr: null });

function markFail(p, why) {
  const r = db.proxyRec(p.key) || {};
  const fails = (r.fails || 0) + 1;
  db.setProxy(p.key, {
    fails,
    okAt: 0,
    lastErr: String(why || 'fail').slice(0, 120),
    cooldownUntil: fails >= cfg.proxyMaxFails ? Date.now() + cfg.proxyCooldownMs : (r.cooldownUntil || 0)
  });
}

const NETWORK = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|socket hang up|SOCKS|proxy|timed out|timeout/i;

function withProxy(phone, fn) {
  if (!cfg.proxyEnabled || !Object.keys(db.proxiesAll()).length) {
    return lock(async () => {
      delete process.env.SOCKS_PROXY;
      return fn(null);
    });
  }

  return (async () => {
    let lastErr = null;
    for (let i = 0; i < cfg.proxyTries; i++) {
      const res = await lock(async () => {
        const p = pick(phone);
        if (!p) { delete process.env.SOCKS_PROXY; return { value: await fn(null) }; }
        if (!(await alive(p))) { markFail(p, 'preflight'); return { dead: true }; }
        process.env.SOCKS_PROXY = p.url;
        delete process.env.TOR_PROXY;
        try {
          const value = await fn(p);
          markOk(p);
          return { value };
        } catch (e) {
          if (NETWORK.test(String(e && e.message))) { markFail(p, e.message); return { err: e }; }
          markOk(p);
          throw e;
        }
      });
      if (res.dead) continue;
      if (res.err) { lastErr = res.err; continue; }
      return res.value;
    }
    delete process.env.SOCKS_PROXY;
    throw lastErr || new Error('proxy_exhausted');
  })();
}

function stats() {
  const all = Object.values(db.proxiesAll());
  const now = Date.now();
  return {
    total: all.length,
    healthy: all.filter(r => (r.cooldownUntil || 0) < now && (r.fails || 0) < cfg.proxyMaxFails).length,
    cooling: all.filter(r => (r.cooldownUntil || 0) > now).length
  };
}

function resetHealth() {
  for (const key of Object.keys(db.proxiesAll())) db.setProxy(key, { fails: 0, okAt: 0, cooldownUntil: 0, lastErr: null });
}

function remove(key) { db.dropProxy(key); persist(); }

module.exports = { parseMany, addMany, loadFromDisk, persist, pool, stats, resetHealth, remove, withProxy };
