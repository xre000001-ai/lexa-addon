'use strict';

const path = require('node:path');
const { createPool } = require('./lexa-pool');

const CACHE_FILE = process.env.FLI_POOL_FILE || path.join(__dirname, 'fli_px_verified.json');

const SEED_FILES = [
  path.join(__dirname, 'fli_px_verified.json'),
  path.join(__dirname, 'vega_px_verified.json'),
  path.join(__dirname, 'cno_px_verified.json'),
];

async function probeFliProxy(px, { fetchFollowPooled }) {
  const t0 = Date.now();
  try {
    const r = await fetchFollowPooled(px, 'https://fli.cx/api/play?id=tt1375666', {
      headers: { Referer: 'https://fli.cx/movie/tt1375666', Origin: 'https://fli.cx', Accept: 'application/json' },
      timeoutMs: 2800,
    }, 2);
    const body = r && r.body ? r.body.toString('utf8') : '';
    if (!r || r.status !== 200 || !body.includes('"sources"')) {
      return { ok: false, reason: `fli=${r ? r.status : 'err'}`, cooldownMs: r && r.status === 403 ? 10 * 60 * 1000 : 0 };
    }
    const ms = Date.now() - t0;
    if (ms > 3000) return { ok: false, reason: 'slow' };
    return { ok: true, ms };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

module.exports = createPool({
  name: 'fli-pool',
  cacheFile: CACHE_FILE,
  probeFn: probeFliProxy,
  seedFiles: SEED_FILES,
  alwaysProxy: true,
  maxGood: 120,
  targetGood: 48,
  maxLatencyMs: 3000,
  keepMs: 24 * 60 * 60 * 1000,
  defaultReferer: 'https://fli.cx/',
  defaultOrigin: 'https://fli.cx',
});
