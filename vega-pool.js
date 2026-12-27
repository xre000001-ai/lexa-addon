'use strict';

const path = require('node:path');
const { createPool } = require('./lexa-pool');

const CACHE_FILE = process.env.VEGA_POOL_FILE || path.join(__dirname, 'vega_px_verified.json');

const SEED_FILES = [
  path.join(__dirname, 'vega_px_verified.json'),
  path.join(__dirname, 'cno_px_verified.json'),
  path.join(__dirname, 'fli_px_verified.json'),
];

const VEGA_BASE = (process.env.VEGA_BASE || 'https://hicine.one').replace(/\/+$/, '');

async function probeVegaProxy(px, { fetchFollowPooled }) {
  const t0 = Date.now();
  try {
    const r = await fetchFollowPooled(px, `${VEGA_BASE}/hapi/search?q=Inception&page=1`, {
      headers: { Referer: `${VEGA_BASE}/`, Origin: VEGA_BASE, Accept: 'application/json, text/plain, */*' },
      timeoutMs: 2600,
    }, 2);
    const body = r && r.body ? r.body.toString('utf8') : '';
    if (!r || r.status !== 200 || !body.includes('"items"')) {
      return { ok: false, reason: `hicine=${r ? r.status : 'err'}`, cooldownMs: r && r.status === 403 ? 10 * 60 * 1000 : 0 };
    }
    const ms = Date.now() - t0;
    if (ms > 2800) return { ok: false, reason: 'slow' };
    return { ok: true, ms };
  } catch (e) {
    return { ok: false, reason: e.message };
  }
}

module.exports = createPool({
  name: 'vega-pool',
  cacheFile: CACHE_FILE,
  probeFn: probeVegaProxy,
  seedFiles: SEED_FILES,
  alwaysProxy: true,
  maxGood: 120,
  targetGood: 48,
  maxLatencyMs: 3000,
  keepMs: 24 * 60 * 60 * 1000,
  defaultReferer: `${VEGA_BASE}/`,
  defaultOrigin: VEGA_BASE,
});
