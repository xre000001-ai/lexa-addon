'use strict';

const http = require('node:http');
const { resolveMetaFast } = require('./tmdb');
const cnoPool = require('./cno-pool');
const vegaPool = require('./vega-pool');
const fliPool = require('./fli-pool');
const { getCnoStreams, handleCnoPlay, handleCnoSub } = require('./cno-source');
const { getVegaStreams, handleVegaPlay } = require('./vega-source');
const { getFliStreams, handleFliPlay, handleFliSub, getUpstreamState } = require('./fli-source');
const hg = require('./huangguo-source');
const hm = require('./hentaimama-source');
const jg = require('./javguru-source');
const bk = require('./bikiniflix-source');
const mh = require('./movieshunt-source');
const md = require('./moviesdrive-source');

const PORT = parseInt(process.env.PORT || '7025', 10);
const ADDON_VERSION = require('./package.json').version || '1.0.0';

function buildManifest(cfg) {
  const cats = hg.getCategories();
  const hmGenres = hm.getGenres();
  const jgGenres = jg.getGenres();
  const showHg = !cfg || cfg.huangguo !== false;
  const showHm = !cfg || cfg.hentaimama !== false;
  const showJg = !cfg || cfg.javguru !== false;
  const catalogs = [];
  if (showHg) {
    catalogs.push({
      type: 'series',
      id: 'huangguo',
      name: 'Huangguo Drama',
      extra: [
        { name: 'genre', isRequired: false, options: cats.map((c) => c.name) },
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
    });
  }
  if (showHm) {
    catalogs.push({
      type: 'series',
      id: 'hentaimama',
      name: 'HentaiMama (18+)',
      extra: [
        { name: 'genre', isRequired: false, options: hmGenres.map((g) => g.name) },
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
    });
  }
  if (showJg) {
    catalogs.push({
      type: 'movie',
      id: 'javguru',
      name: 'JAV.guru (18+)',
      extra: [
        { name: 'genre', isRequired: false, options: jgGenres.map((g) => g.name) },
        { name: 'search', isRequired: false },
        { name: 'skip', isRequired: false },
      ],
    });
  }
  const metaPrefixes = [];
  if (showHg) metaPrefixes.push('hg');
  if (showHm) metaPrefixes.push('hm');
  if (showJg) metaPrefixes.push('jg');
  const resources = [];
  if (catalogs.length) resources.push('catalog');
  if (metaPrefixes.length) resources.push({ name: 'meta', types: ['movie', 'series'], idPrefixes: metaPrefixes });
  resources.push({ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'tmdb', ...metaPrefixes] });
  if (showHg) resources.push({ name: 'subtitles', types: ['series'], idPrefixes: ['hg'] });
  return {
    id: 'com.lexa.stremio',
    version: ADDON_VERSION,
    name: 'Lexa',
    description: 'Independent Movies & Series Stremio addon powered by Cno, VegaMovies, Fli, BikiniFlix, MoviesHunt, MoviesDrive, HuangguoAI, HentaiMama & JAV.guru',
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb', ...metaPrefixes],
    resources,
    catalogs,
    behaviorHints: {
      configurable: true,
      configurationRequired: false,
    },
  };
}

const BASE_MANIFEST = buildManifest(null);

function manifestFor(cfg) {
  return buildManifest(cfg);
}

function getPublicBaseUrl(req) {
  const envUrl = process.env.PUBLIC_URL || process.env.ADDON_URL;
  if (envUrl) return envUrl.replace(/\/+$/, '');
  const rawProto = String((req.headers['x-forwarded-proto'] || 'http')).split(',')[0].trim().toLowerCase();
  let proto = rawProto === 'https' ? 'https' : 'http';
  let host = String((req.headers['x-forwarded-host'] || req.headers.host || `127.0.0.1:${PORT}`)).split(',')[0].trim().replace(/[^a-z0-9.\-:]/gi, '');
  if (!host) host = `127.0.0.1:${PORT}`;
  if (/^[a-f0-9]{12}-[a-z0-9-]+$/i.test(host)) {
    host = `${host}.baby-beamup.club`;
    proto = 'https';
  } else if (/\.baby-beamup\.club$/i.test(host)) {
    proto = 'https';
  }
  return `${proto}://${host}`;
}

function escapeHtml(s) {
  return String(s || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': '*',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseCfg(rawCfg) {
  const cfg = { cno: true, vega: true, fli: true, bikiniflix: true, movieshunt: true, moviesdrive: true, huangguo: true, hentaimama: true, javguru: true };
  if (!rawCfg) return cfg;
  try {
    const b64 = String(rawCfg).replace(/-/g, '+').replace(/_/g, '/');
    const obj = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
    if (obj && typeof obj === 'object') {
      if (obj.cn === 0 || obj.cn === false || obj.cno === 0 || obj.cno === false) cfg.cno = false;
      if (obj.vg === 0 || obj.vg === false || obj.vega === 0 || obj.vega === false) cfg.vega = false;
      if (obj.fl === 0 || obj.fl === false || obj.fli === 0 || obj.fli === false) cfg.fli = false;
      if (obj.bk === 0 || obj.bk === false || obj.bikiniflix === 0 || obj.bikiniflix === false) cfg.bikiniflix = false;
      if (obj.mh === 0 || obj.mh === false || obj.movieshunt === 0 || obj.movieshunt === false) cfg.movieshunt = false;
      if (obj.md === 0 || obj.md === false || obj.moviesdrive === 0 || obj.moviesdrive === false) cfg.moviesdrive = false;
      if (obj.hg === 0 || obj.hg === false || obj.huangguo === 0 || obj.huangguo === false) cfg.huangguo = false;
      if (obj.hm === 0 || obj.hm === false || obj.hentaimama === 0 || obj.hentaimama === false) cfg.hentaimama = false;
      if (obj.jg === 0 || obj.jg === false || obj.javguru === 0 || obj.javguru === false) cfg.javguru = false;
    }
  } catch { /* ignore invalid cfg */ }
  return cfg;
}

function renderConfigureHtml(baseUrl) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Lexa — Stremio Addon</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; background: #0b0f17; color: #e6edf3; margin: 0; padding: 32px 16px; }
  .wrap { max-width: 560px; margin: 0 auto; background: #131a26; border: 1px solid #243045; border-radius: 16px; padding: 28px; box-shadow: 0 18px 50px rgba(0,0,0,.45); }
  h1 { margin: 0 0 6px; font-size: 26px; letter-spacing: -.3px; }
  .sub { color: #94a3b8; font-size: 14px; margin-bottom: 22px; }
  .card { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 14px 16px; border: 1px solid #243045; border-radius: 12px; margin-bottom: 12px; background: #0f1520; }
  .card strong { display: block; font-size: 15px; }
  .card span { display: block; font-size: 12.5px; color: #94a3b8; margin-top: 2px; }
  input[type=checkbox] { width: 20px; height: 20px; accent-color: #38bdf8; cursor: pointer; }
  .actions { display: flex; gap: 10px; margin-top: 20px; flex-wrap: wrap; }
  .btn { padding: 11px 18px; border-radius: 10px; font-weight: 700; font-size: 14px; text-decoration: none; cursor: pointer; border: 1px solid #2b3b55; background: #1a2436; color: #e6edf3; }
  .btn.primary { background: #0284c7; border-color: #38bdf8; color: #fff; }
  .url { margin-top: 16px; padding: 10px 12px; background: #080c13; border: 1px solid #202b3d; border-radius: 8px; font-family: ui-monospace, monospace; font-size: 12px; word-break: break-all; color: #7dd3fc; }
</style>
</head>
<body>
<div class="wrap">
  <h1>Lexa Addon <small style="font-size:13px;color:#38bdf8">v${ADDON_VERSION}</small></h1>
  <div class="sub">Always-proxy multi-node streams via Cno, VegaMovies &amp; Fli.</div>
  <label class="card">
    <div><strong>Cno</strong><span>4K / 1080p / 720p / 480p HLS + OpenSubtitles via dedicated cno-pool</span></div>
    <input id="cn" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>VegaMovies</strong><span>2160p / 1080p / 720p / 480p Multi-Audio MKV (FSLv2, PixelDrain, G-Direct) via vega-pool</span></div>
    <input id="vg" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>Fli</strong><span>4K / 1080p / 720p HLS + Subtitles via fli.cx &amp; fli-pool</span></div>
    <input id="fl" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>BikiniFlix</strong><span>4K / 1080p Multi-Audio HLS + Subtitles via bikiniflix.xyz</span></div>
    <input id="bk" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>MoviesHunt</strong><span>4K / 1080p / 720p FSLv2, PixelDrain &amp; Workers (no 10Gbps)</span></div>
    <input id="mh" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>MoviesDrive</strong><span>4K / 1080p / 720p FSL, PixelDrain &amp; Workers (no 10Gbps)</span></div>
    <input id="md" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>Huangguo Drama</strong><span>Short Dramas (Chinese, Japanese, Harem, Western, DramaBox, ReelShort…) + 12-lang VTT</span></div>
    <input id="hg" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>HentaiMama (18+)</strong><span>Adult Anime catalog, genres &amp; search (IMDb meta + 1080p / 720p HLS &amp; MP4)</span></div>
    <input id="hm" type="checkbox" checked>
  </label>
  <label class="card">
    <div><strong>JAV.guru (18+)</strong><span>Adult JAV catalog, 4K/1080p tags &amp; multi-server HLS/MP4</span></div>
    <input id="jg" type="checkbox" checked>
  </label>
  <div class="actions">
    <a id="install" class="btn primary" href="#">Install in Stremio</a>
    <button id="copy" class="btn" type="button">Copy Manifest URL</button>
  </div>
  <div id="url" class="url">${escapeHtml(baseUrl)}/manifest.json</div>
</div>
<script>
const base = ${JSON.stringify(baseUrl)};
function buildUrl() {
  const cn = document.getElementById('cn').checked;
  const vg = document.getElementById('vg').checked;
  const fl = document.getElementById('fl').checked;
  const bk = document.getElementById('bk').checked;
  const mh = document.getElementById('mh').checked;
  const md = document.getElementById('md').checked;
  const hg = document.getElementById('hg').checked;
  const hm = document.getElementById('hm').checked;
  const jg = document.getElementById('jg').checked;
  if (cn && vg && fl && bk && mh && md && hg && hm && jg) return base + '/manifest.json';
  const cfg = btoa(JSON.stringify({ cn: cn ? 1 : 0, vg: vg ? 1 : 0, fl: fl ? 1 : 0, bk: bk ? 1 : 0, mh: mh ? 1 : 0, md: md ? 1 : 0, hg: hg ? 1 : 0, hm: hm ? 1 : 0, jg: jg ? 1 : 0 })).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'');
  return base + '/cfg/' + cfg + '/manifest.json';
}
function sync() {
  const u = buildUrl();
  document.getElementById('url').textContent = u;
  document.getElementById('install').href = 'stremio://' + u.replace(/^https?:\\/\\//, '');
}
document.getElementById('cn').onchange = sync;
document.getElementById('vg').onchange = sync;
document.getElementById('fl').onchange = sync;
document.getElementById('bk').onchange = sync;
document.getElementById('mh').onchange = sync;
document.getElementById('md').onchange = sync;
document.getElementById('hg').onchange = sync;
document.getElementById('hm').onchange = sync;
document.getElementById('jg').onchange = sync;
document.getElementById('copy').onclick = () => navigator.clipboard && navigator.clipboard.writeText(buildUrl());
sync();
</script>
</body>
</html>`;
}

const INFLIGHT = new Map();
let _lastLagCheck = Date.now();
let _lagMs = 0;
let _maxLagMs = 0;
setInterval(() => {
  const now = Date.now();
  _lagMs = Math.max(0, now - _lastLagCheck - 500);
  if (_lagMs > _maxLagMs) _maxLagMs = _lagMs;
  _lastLagCheck = now;
}, 500).unref();

async function runSourceWithRetry(label, fn, srcDeadline) {
  try {
    return (await fn()) || [];
  } catch (e) {
    console.error(`[${label} err]`, e && (e.stack || e));
    if (srcDeadline - Date.now() >= 2500) {
      try {
        return (await fn()) || [];
      } catch (e2) {
        console.error(`[${label} retry err]`, e2 && (e2.stack || e2));
      }
    }
    return [];
  }
}

async function handleStream(req, res, type, rawId, cfg, tmoMs = 0) {
  const publicBaseUrl = getPublicBaseUrl(req);
  const effectiveTmo = Math.min(9500, tmoMs >= 2000 ? tmoMs : 9400);
  const key = `${publicBaseUrl}|${type}|${rawId}|${cfg.cno ? 1 : 0}|${cfg.vega ? 1 : 0}|${cfg.fli ? 1 : 0}|${cfg.bikiniflix ? 1 : 0}|${cfg.movieshunt ? 1 : 0}|${cfg.moviesdrive ? 1 : 0}|${effectiveTmo}`;

  let work = INFLIGHT.get(key);
  if (!work) {
    const deadline = Date.now() + effectiveTmo;
    work = (async () => {
      const t0 = Date.now();
      const metaP = resolveMetaFast(type, rawId);
      const metaBudget = Math.min(2400, Math.max(1200, effectiveTmo - 3200));
      const meta = await Promise.race([metaP, new Promise((r) => setTimeout(() => r(null), metaBudget))]);
      console.log(`[stream] ${type}/${rawId} meta=${meta ? meta.title : 'null'} @${Date.now() - t0}ms`);
      if (!meta) return { streams: [] };

      const srcDeadline = deadline - 200;
      let cnStreams = [];
      let vgStreams = [];
      let flStreams = [];
      let bkStreams = [];
      let mhStreams = [];
      let mdStreams = [];
      const tasks = [];

      if (cfg.cno) tasks.push(runSourceWithRetry('cno', () => getCnoStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { cnStreams = r; }));
      if (cfg.vega) tasks.push(runSourceWithRetry('vega', () => getVegaStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { vgStreams = r; }));
      if (cfg.fli) tasks.push(runSourceWithRetry('fli', () => getFliStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { flStreams = r; }));
      if (cfg.bikiniflix) tasks.push(runSourceWithRetry('bk', () => bk.getBikiniFlixStreams(meta, publicBaseUrl, srcDeadline), srcDeadline).then((r) => { bkStreams = r; }));
      if (cfg.movieshunt) tasks.push(runSourceWithRetry('mh', () => mh.getMoviesHuntStreams(meta, srcDeadline), srcDeadline).then((r) => { mhStreams = r; }));
      if (cfg.moviesdrive) tasks.push(runSourceWithRetry('md', () => md.getMoviesDriveStreams(meta, srcDeadline), srcDeadline).then((r) => { mdStreams = r; }));

      const outerWait = Math.max(300, deadline - Date.now() - 80);
      await Promise.race([Promise.all(tasks), new Promise((r) => setTimeout(r, outerWait))]);

      if (meta.isSeries && !meta.epTitle && meta._enrichP) {
        const remE = Math.min(200, Math.max(0, deadline - Date.now() - 100));
        if (remE > 30) await Promise.race([meta._enrichP, new Promise((r) => setTimeout(r, remE))]);
      }

      const all = [...cnStreams, ...vgStreams, ...flStreams, ...bkStreams, ...mhStreams, ...mdStreams];
      console.log(`[stream] ${type}/${rawId} done @${Date.now() - t0}ms cn=${cnStreams.length} vg=${vgStreams.length} fl=${flStreams.length} bk=${bkStreams.length} mh=${mhStreams.length} md=${mdStreams.length}`);
      if (meta.isSeries && meta.epTitle) {
        const tag = ` \u23e3 S${meta.season}E${meta.episode}\n`;
        const fullTag = ` \u23e3 S${meta.season}E${meta.episode} \u2022 ${meta.epTitle}\n`;
        for (const s of all) {
          if (s && s.title && s.title.includes(tag)) {
            s.title = s.title.replace(tag, fullTag);
            s.description = s.title;
          }
        }
      }
      return { streams: all };
    })().finally(() => {
      if (INFLIGHT.get(key) === work) INFLIGHT.delete(key);
    });
    INFLIGHT.set(key, work);
  }

  const payload = await work;
  return sendJson(res, 200, payload);
}

function createServer() {
  // Stagger background pool refreshes; keep daemons active and warm quickly when pools are thin
  const scheduleRefresh = (pool, warmDelayMs, coldDelayMs) => {
    pool.startDaemon();
    const delay = pool.poolStatus().goodCount >= 32 ? warmDelayMs : coldDelayMs;
    const t = setTimeout(() => pool.refreshPool(false).catch(() => {}), delay);
    if (t.unref) t.unref();
  };
  scheduleRefresh(cnoPool, 15000, 150);
  scheduleRefresh(vegaPool, 30000, 900);
  scheduleRefresh(fliPool, 45000, 1700);

  return http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': '*',
        });
        return res.end();
      }

      let urlObj;
      try {
        urlObj = new URL(req.url || '/', 'http://localhost');
      } catch {
        return sendJson(res, 400, { err: 'invalid url' });
      }
      const path = urlObj.pathname;
      if (path !== '/_health') console.log(`[req] ${req.method} ${path}`);

    if (path === '/_health') {
      const mu = process.memoryUsage();
      return sendJson(res, 200, {
        ok: 1,
        name: 'lexa',
        version: BASE_MANIFEST.version,
        alwaysProxy: true,
        uptimeSec: Math.round(process.uptime()),
        rssMB: Math.round(mu.rss / 1e6),
        heapMB: Math.round(mu.heapUsed / 1e6),
        lagMs: _lagMs,
        maxLagMs: _maxLagMs,
        inflight: INFLIGHT.size,
        pools: {
          cno: cnoPool.poolStatus(),
          vega: vegaPool.poolStatus(),
          fli: fliPool.poolStatus(),
        },
        fliUpstream: getUpstreamState(),
      });
    }

    if (path === '/_diag') {
      await Promise.allSettled([
        cnoPool.refreshPool(true),
        vegaPool.refreshPool(true),
        fliPool.refreshPool(true),
      ]);
      return sendJson(res, 200, {
        ok: 1,
        name: 'lexa',
        version: BASE_MANIFEST.version,
        alwaysProxy: true,
        pools: {
          cno: cnoPool.poolStatus(),
          vega: vegaPool.poolStatus(),
          fli: fliPool.poolStatus(),
        },
        fliUpstream: getUpstreamState(),
      });
    }

    if (path === '/' || path === '/configure' || /^\/cfg\/[^/]+\/configure$/.test(path)) {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
      return res.end(renderConfigureHtml(getPublicBaseUrl(req)));
    }

    if (path === '/manifest.json') {
      await Promise.allSettled([hg.discoverCategories(false), hm.discoverGenres(false), jg.discoverGenres(false)]);
      return sendJson(res, 200, manifestFor(null));
    }
    const cfgManM = /^\/cfg\/([^/]+)\/manifest\.json$/.exec(path);
    if (cfgManM) {
      await Promise.allSettled([hg.discoverCategories(false), hm.discoverGenres(false), jg.discoverGenres(false)]);
      return sendJson(res, 200, manifestFor(parseCfg(cfgManM[1])));
    }


    if (path === '/jg-play' || /^\/jg-play\/[^/]+\.(?:m3u8|ts)$/i.test(path)) {
      const t = urlObj.searchParams.get('t');
      const data = jg.verifyJgToken(t);
      if (!data || !data.u) {
        res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('invalid token');
      }
      const hdrs = {
        'User-Agent': jg.UA,
        ...(data.r ? { Referer: data.r } : {}),
        ...(data.o ? { Origin: data.o } : {}),
      };
      if (data.k === 'pl') {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
          return res.end();
        }
        try {
          const up = await fetch(data.u, { headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(7000) });
          const txt = up.ok ? await up.text() : '';
          if (!up.ok || !txt.includes('#EXTM3U')) {
            res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('jg playlist error');
          }
          const rw = jg.rewriteJgM3u8(txt, up.url || data.u, getPublicBaseUrl(req), data.r || '', data.o || '');
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
          return res.end(rw);
        } catch (e) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end(e.message || 'jg proxy error');
        }
      }
      try {
        if (req.headers.range) hdrs.Range = req.headers.range;
        const up = await fetch(data.u, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(12000) });
        const outH = {
          'Content-Type': up.headers.get('content-type') || 'video/mp2t',
          'Access-Control-Allow-Origin': '*',
          'Accept-Ranges': up.headers.get('accept-ranges') || 'bytes',
        };
        if (up.headers.get('content-range')) outH['Content-Range'] = up.headers.get('content-range');
        if (up.headers.get('content-length')) outH['Content-Length'] = up.headers.get('content-length');
        res.writeHead(up.status, outH);
        if (req.method === 'HEAD' || !up.body) return res.end();
        const { Readable } = require('node:stream');
        const st = Readable.fromWeb(up.body);
        res.once('close', () => { try { st.destroy(); } catch {} });
        st.on('error', () => { if (!res.writableEnded) res.end(); });
        return st.pipe(res);
      } catch (e) {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end(e.message || 'jg seg error');
      }
    }

    let hgm = /^\/hg\/img\/([A-Za-z0-9_-]+)(?:\.[a-z0-9]+)?$/i.exec(path);
    if (hgm) {
      return hg.handleImageProxy(req, res, hgm[1]);
    }
    const hmm = /^\/hm\/img\/([A-Za-z0-9_-]+)(?:\.[a-z0-9]+)?$/i.exec(path);
    if (hmm) {
      return hm.handleImageProxy(req, res, hmm[1]);
    }
    hgm = /^\/hg\/m3u8\/([A-Za-z0-9_-]+)(?:\.m3u8)?$/i.exec(path);
    if (hgm) {
      return hg.handleM3u8Proxy(req, res, hgm[1], getPublicBaseUrl(req));
    }

    if (path === '/cn-play' || /^\/cn-play\/[^/]+\.(?:m3u8|mp4|ts|webp)$/i.test(path)) {
      return handleCnoPlay(req, res, urlObj, getPublicBaseUrl(req));
    }

    if (path === '/cn-sub') {
      return handleCnoSub(req, res, urlObj);
    }

    if (path === '/vg-play' || /^\/vg-play\/[^/]+\.(?:mkv|mp4|webm|avi)$/i.test(path)) {
      return handleVegaPlay(req, res, urlObj);
    }

    if (path === '/fl-play' || /^\/fl-play\/[^/]+\.(?:m3u8|mp4|ts)$/i.test(path)) {
      return handleFliPlay(req, res, urlObj, getPublicBaseUrl(req));
    }

    if (path === '/fl-sub') {
      return handleFliSub(req, res, urlObj);
    }

    if (path === '/bk-play' || /^\/bk-play\/[^/]+\.(?:m3u8|ts|mp4)$/i.test(path)) {
      const data = bk.verifyBkToken(urlObj.searchParams.get('t'));
      if (!data || !data.u) {
        res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('invalid bk token');
      }
      const hdrs = { 'User-Agent': bk.UA, Origin: bk.ORIGIN, Referer: bk.REF };
      if (data.k === 'pl') {
        if (req.method === 'HEAD') {
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
          return res.end();
        }
        try {
          const up = await fetch(data.u, { headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(7000) });
          if (!up.ok) {
            res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('bk playlist error');
          }
          const ab = await up.arrayBuffer();
          const buf = data.e === 'png-xor-a5' ? bk.decodePngXorA5(new Uint8Array(ab)) : Buffer.from(ab);
          const txt = buf.toString('utf8');
          if (!txt.includes('#EXTM3U')) {
            res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
            return res.end('bk bad m3u8');
          }
          const rw = bk.rewriteBkM3u8(txt, up.url || data.u, getPublicBaseUrl(req), data.e || 'none');
          res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
          return res.end(rw);
        } catch (e) {
          res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end(e.message || 'bk pl err');
        }
      }
      try {
        const up = await fetch(data.u, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(12000) });
        if (!up.ok) {
          res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end('bk seg error');
        }
        if (req.method === 'HEAD') {
          const ctHead = bk.detectSegmentContentType(null, data.u);
          res.writeHead(200, { 'Content-Type': ctHead, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*' });
          return res.end();
        }
        const ab = await up.arrayBuffer();
        const outBuf = data.e === 'png-xor-a5' ? bk.decodePngXorA5(new Uint8Array(ab)) : Buffer.from(ab);
        const ct = bk.detectSegmentContentType(outBuf, data.u);
        const rangeHdr = String(req.headers.range || '');
        const rm = /^bytes=(\d*)-(\d*)$/i.exec(rangeHdr);
        if (rm && outBuf.length > 0) {
          const total = outBuf.length;
          let start = rm[1] ? Number(rm[1]) : 0;
          let end = rm[2] ? Number(rm[2]) : (total - 1);
          if (!rm[1] && rm[2]) { start = Math.max(0, total - Number(rm[2])); end = total - 1; }
          start = Math.max(0, Math.min(start, total - 1));
          end = Math.max(start, Math.min(end, total - 1));
          const slice = outBuf.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': ct,
            'Content-Range': `bytes ${start}-${end}/${total}`,
            'Content-Length': slice.length,
            'Accept-Ranges': 'bytes',
            'Access-Control-Allow-Origin': '*',
            'Cache-Control': 'no-store',
          });
          return res.end(slice);
        }
        res.writeHead(200, { 'Content-Type': ct, 'Content-Length': outBuf.length, 'Accept-Ranges': 'bytes', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' });
        return res.end(outBuf);
      } catch (e) {
        if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end(e.message || 'bk seg err');
      }
    }

    if (path === '/bk-sub') {
      const data = bk.verifyBkToken(urlObj.searchParams.get('t'));
      if (!data || !data.u) {
        res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('invalid bk sub token');
      }
      try {
        const up = await fetch(data.u, { headers: { 'User-Agent': bk.UA, Origin: bk.ORIGIN, Referer: bk.REF }, signal: AbortSignal.timeout(6000) });
        if (!up.ok) {
          res.writeHead(up.status || 502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
          return res.end('bk sub err');
        }
        const ab = await up.arrayBuffer();
        const raw = (data.e === 'png-xor-a5' ? bk.decodePngXorA5(new Uint8Array(ab)) : Buffer.from(ab)).toString('utf8');
        const vtt = bk.normalizeBkSubToVtt(raw);
        res.writeHead(200, { 'Content-Type': 'text/vtt; charset=utf-8', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=3600' });
        return res.end(vtt);
      } catch (e) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end(e.message || 'bk sub err');
      }
    }

    const tmoParam = parseInt(urlObj.searchParams.get('tmo') || '0', 10);
    const tmoMs = Number.isFinite(tmoParam) ? Math.min(15000, Math.max(0, tmoParam)) : 0;

    let decodedPath = path;
    try { decodedPath = decodeURIComponent(path); } catch { decodedPath = path; }

    let m = /^(?:\/cfg\/([^/]+))?\/catalog\/series\/huangguo(?:\/(.*))?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.huangguo) return sendJson(res, 200, { metas: [] });
      const ex = {};
      if (m[2]) m[2].split('&').forEach((kv) => { const idx = kv.indexOf('='); if (idx > 0) ex[kv.slice(0, idx)] = decodeURIComponent(kv.slice(idx + 1)); });
      for (const [qk, qv] of urlObj.searchParams) if (!ex[qk]) ex[qk] = qv;
      const metas = await hg.getCatalog(ex.genre || '', ex.search || '', Number(ex.skip || 0) || 0, tmoMs || 10000, getPublicBaseUrl(req)).catch(() => []);
      return sendJson(res, 200, { metas });
    }

    m = /^(?:\/cfg\/([^/]+))?\/meta\/series\/hg:(\d+)(?:[:/]\d+[:/]\d+)?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.huangguo) return sendJson(res, 200, { meta: null });
      const meta = await hg.getMeta(m[2], tmoMs || 10000, getPublicBaseUrl(req)).catch(() => null);
      return sendJson(res, 200, { meta });
    }

    m = /^(?:\/cfg\/([^/]+))?\/subtitles\/series\/hg:(\d+)(?:[:/](\d+)[:/](\d+))?(?:\/[^/]+)?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.huangguo) return sendJson(res, 200, { subtitles: [] });
      const subtitles = await hg.getSubtitles(m[2], Number(m[3] || 1), Number(m[4] || 1), tmoMs || 10000).catch(() => []);
      return sendJson(res, 200, { subtitles });
    }

    m = /^(?:\/cfg\/([^/]+))?\/stream\/series\/hg:(\d+)(?:[:/](\d+)[:/](\d+))?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.huangguo) return sendJson(res, 200, { streams: [] });
      const streams = await hg.getStreams(m[2], Number(m[3] || 1), Number(m[4] || 1), tmoMs || 10000, getPublicBaseUrl(req)).catch(() => []);
      return sendJson(res, 200, { streams });
    }


    m = /^(?:\/cfg\/([^/]+))?\/catalog\/movie\/javguru(?:\/(.*))?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.javguru) return sendJson(res, 200, { metas: [] });
      const ex = {};
      if (m[2]) m[2].split('&').forEach((kv) => { const idx = kv.indexOf('='); if (idx > 0) ex[kv.slice(0, idx)] = decodeURIComponent(kv.slice(idx + 1)); });
      for (const [qk, qv] of urlObj.searchParams) if (!ex[qk]) ex[qk] = qv;
      const metas = await jg.getCatalog(ex.genre || '', ex.search || '', Number(ex.skip || 0) || 0, tmoMs || 10400).catch(() => []);
      return sendJson(res, 200, { metas });
    }

    m = /^(?:\/cfg\/([^/]+))?\/meta\/movie\/jg:([a-z0-9_-]+)\.json$/i.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.javguru) return sendJson(res, 200, { meta: null });
      const meta = await jg.getMeta(m[2], tmoMs || 10400).catch(() => null);
      return sendJson(res, 200, { meta });
    }

    m = /^(?:\/cfg\/([^/]+))?\/stream\/movie\/jg:([a-z0-9_-]+)\.json$/i.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.javguru) return sendJson(res, 200, { streams: [] });
      const streams = await jg.getStreams(m[2], getPublicBaseUrl(req), tmoMs || 10400).catch(() => []);
      return sendJson(res, 200, { streams });
    }

    m = /^(?:\/cfg\/([^/]+))?\/catalog\/series\/hentaimama(?:\/(.*))?\.json$/.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.hentaimama) return sendJson(res, 200, { metas: [] });
      const ex = {};
      if (m[2]) m[2].split('&').forEach((kv) => { const idx = kv.indexOf('='); if (idx > 0) ex[kv.slice(0, idx)] = decodeURIComponent(kv.slice(idx + 1)); });
      for (const [qk, qv] of urlObj.searchParams) if (!ex[qk]) ex[qk] = qv;
      const metas = await hm.getCatalog(ex.genre || '', ex.search || '', Number(ex.skip || 0) || 0, tmoMs || 10000, getPublicBaseUrl(req)).catch(() => []);
      return sendJson(res, 200, { metas });
    }

    m = /^(?:\/cfg\/([^/]+))?\/meta\/series\/hm:([a-z0-9_-]+)(?:[:/]\d+[:/]\d+)?\.json$/i.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.hentaimama) return sendJson(res, 200, { meta: null });
      const meta = await hm.getMeta(m[2], tmoMs || 10000, getPublicBaseUrl(req)).catch(() => null);
      return sendJson(res, 200, { meta });
    }

    m = /^(?:\/cfg\/([^/]+))?\/stream\/series\/hm:([a-z0-9_-]+)(?:[:/](\d+)[:/](\d+))?\.json$/i.exec(decodedPath);
    if (m) {
      const reqCfg = parseCfg(m[1] || null);
      if (!reqCfg.hentaimama) return sendJson(res, 200, { streams: [] });
      const streams = await hm.getStreams(m[2], Number(m[3] || 1), Number(m[4] || 1), tmoMs || 10000).catch(() => []);
      return sendJson(res, 200, { streams });
    }

    m = /^\/stream\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (m) {
      return handleStream(req, res, m[1], m[2], parseCfg(null), tmoMs);
    }

    m = /^\/cfg\/([^/]+)\/stream\/([^/]+)\/([^/]+)\.json$/.exec(path);
    if (m) {
      return handleStream(req, res, m[2], m[3], parseCfg(m[1]), tmoMs);
    }

      res.writeHead(404, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      res.end(JSON.stringify({ err: 'not found' }));
    } catch (e) {
      console.error('[http err]', e && (e.stack || e));
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
      }
      if (!res.writableEnded) res.end(JSON.stringify({ err: 'internal error' }));
    }
  });
}

if (require.main === module) {
  process.on('uncaughtException', (e) => console.error('[uncaught]', e && e.stack || e));
  process.on('unhandledRejection', (e) => console.error('[unhandled]', e && e.stack || e));
  const srv = createServer();
  srv.keepAliveTimeout = 61000;
  srv.headersTimeout = 65000;
  srv.listen(PORT, '0.0.0.0', () => {
    console.log(`Lexa addon listening on 0.0.0.0:${PORT}`);
    cnoPool.startDaemon();
    vegaPool.startDaemon();
    fliPool.startDaemon();
    setTimeout(() => {
      hg.discoverCategories(true).catch(() => {});
      hm.discoverGenres(true).catch(() => {});
      jg.discoverGenres(true).catch(() => {});
    }, 300).unref();
    setInterval(() => {
      hg.discoverCategories(true).catch(() => {});
      hm.discoverGenres(true).catch(() => {});
    }, 30 * 60 * 1000).unref();
  });
}

module.exports = { createServer, BASE_MANIFEST, getPublicBaseUrl };
