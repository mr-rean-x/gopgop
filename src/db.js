'use strict';
const fs = require('fs');
const path = require('path');

const DIR = process.env.DATA_DIR || '/data';
const FILE = path.join(DIR, 'db.json');

let state = { numbers: {}, used: {}, proxies: {}, settings: {} };
try { Object.assign(state, JSON.parse(fs.readFileSync(FILE, 'utf8'))); } catch {}
for (const k of ['numbers', 'used', 'proxies', 'settings']) if (!state[k]) state[k] = {};

let timer = null;
function flush() {
  timer = null;
  try {
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(state, null, 2));
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) { console.error('[db] flush', e.message); }
}
function save() { if (!timer) timer = setTimeout(flush, 400); }

module.exports = {
  get: (phone) => state.numbers[phone] || null,
  all: () => Object.values(state.numbers),
  set(phone, patch) {
    state.numbers[phone] = { ...(state.numbers[phone] || { phone, addedAt: Date.now() }), ...patch };
    save();
    return state.numbers[phone];
  },
  remove(phone) { delete state.numbers[phone]; save(); },
  count(status) { return Object.values(state.numbers).filter(n => n.status === status).length; },

  isUsed: (phone) => !!state.used[phone],
  markUsed(phone, extra = {}) {
    state.used[phone] = { phone, at: Date.now(), ...extra };
    save();
    return state.used[phone];
  },
  usedAll: () => Object.values(state.used).sort((a, b) => b.at - a.at),
  usedCount: () => Object.keys(state.used).length,
  clearUsed() { state.used = {}; save(); },

  proxyRec: (key) => state.proxies[key] || null,
  proxiesAll: () => state.proxies,
  setProxy(key, patch) {
    state.proxies[key] = { ...(state.proxies[key] || {}), ...patch };
    save();
    return state.proxies[key];
  },
  dropProxy(key) { delete state.proxies[key]; save(); },

  setting: (k, d = null) => (k in state.settings ? state.settings[k] : d),
  setSetting(k, v) { state.settings[k] = v; save(); }
};
