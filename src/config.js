'use strict';

const int = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === '' ? d : String(v) !== '0');
const list = (v, d) => (v ? String(v).split('|').map(s => s.trim()).filter(Boolean) : d);

module.exports = {
  token: process.env.BOT_TOKEN,
  owner: String(process.env.OWNER_ID || ''),
  dataDir: process.env.DATA_DIR || '/data',

  waName: process.env.WA_NAME || 'Venice',

  methodOrder: (process.env.METHOD_ORDER || 'sms,voice,wa_old')
    .split(',').map(s => s.trim()).filter(Boolean),

  proxyEnabled: bool(process.env.PROXY_ENABLED, true),
  proxyMaxFails: int(process.env.PROXY_MAX_FAILS, 3),
  proxyCooldownMs: int(process.env.PROXY_COOLDOWN_MS, 5 * 60 * 1000),
  proxyPreflightMs: int(process.env.PROXY_PREFLIGHT_MS, 6000),
  proxyTries: int(process.env.PROXY_TRIES, 3),

  bulkDelayMs: int(process.env.BULK_DELAY_MS, 4000),
  bulkJitterMs: int(process.env.BULK_JITTER_MS, 2500),
  bulkMax: int(process.env.BULK_MAX, 200),

  otpWindowMs: int(process.env.OTP_WINDOW_MS, 10 * 60 * 1000),

  profileNames: list(process.env.PROFILE_NAMES, [
    'Arif Hossain', 'Sadia Islam', 'Rakib Hasan', 'Nusrat Jahan',
    'Tanvir Ahmed', 'Mehedi Hasan', 'Fariha Akter', 'Sumaiya Rahman',
    'Imran Chowdhury', 'Shakib Khan'
  ]),
  profileAbouts: list(process.env.PROFILE_ABOUTS, [
    'Available', 'Busy most of the day', 'Text me anytime',
    'Working hours 9-6', 'Hi there, using WhatsApp'
  ]),
  profilePrivacy: bool(process.env.PROFILE_PRIVACY, true),
  profileAboutOn: bool(process.env.PROFILE_ABOUT_ON, true)
};
