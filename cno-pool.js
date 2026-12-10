'use strict';

const path = require('node:path');
const { createPool } = require('./lexa-pool');

const CACHE_FILE = process.env.CNO_POOL_FILE || path.join(__dirname, 'cno_px_verified.json');

const SEED_FILES = [
  path.join(__dirname, 'cno_px_verified.json'),
  path.join(__dirname, 'vega_px_verified.json'),
  path.join(__dirname, 'fli_px_verified.json'),
];

async function probeCnoProxy(px, { fetchFollow }) {
  const t0 = Date.now();
  try {
    const r = await fetchFollow(px, `https://dexter.pw/api/s/21/pass.txt?c=__p&_=${Date.now().toString(36)}`, {
      headers: { Referer: 'https://dexter.pw/', Origin: 'https://dexter.pw', Accept: '*/*' },
      timeoutMs: 2600,
    }, 2);
    const body = r && r.body ? r.body.toString('utf8') : '';
    if (!r || r.status !== 200 || !body.includes('String.fromCharCode') || !body.includes('window')) {
      return { ok: false, reason: `pass=${r ? r.status : 'err'}`, cooldownMs: r && r.status === 403 ? 10 * 60 * 1000 : 0 };
    }
    const ms = Date.now() - t0;
    if (ms > 2800) return { ok: false, reason: 'slow' };
    return { ok: true, ms };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

module.exports = createPool({
  name: 'cno-pool',
  cacheFile: CACHE_FILE,
  probeFn: probeCnoProxy,
  seedFiles: SEED_FILES,
  alwaysProxy: true,
  maxGood: 120,
  targetGood: 48,
  maxLatencyMs: 3000,
  keepMs: 24 * 60 * 60 * 1000,
  defaultReferer: 'https://dexter.pw/',
  defaultOrigin: 'https://dexter.pw',
});
