'use strict';

const crypto = require('node:crypto');
const vegaPool = require('./vega-pool');

const API_BASE = (process.env.VEGA_BASE || 'https://hicine.one').replace(/\/+$/, '');
const TOKEN_SECRET = process.env.LEXA_TOKEN_SECRET || crypto.createHash('sha256').update('lexa-vega-play-secret-v1').digest();

const _streamCache = new Map();
const STREAM_CACHE_TTL = 20 * 60 * 1000;

function trimMap(map, max = 100) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

function signVegaToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyVegaToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  if (sig.length !== expected.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

async function hiFetchDirect(path, timeoutMs = 2400) {
  const res = await fetch(`${API_BASE}${path}`, {
    headers: {
      'User-Agent': vegaPool.DEFAULT_UA || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36',
      Referer: `${API_BASE}/`,
      Origin: API_BASE,
      Accept: 'application/json, text/plain, */*',
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(1000, timeoutMs)),
  });
  if (!res.ok) throw new Error(`hi-http-${res.status}`);
  const txt = (await res.text()).trimStart();
  if (!txt.startsWith('{') && !txt.startsWith('[')) throw new Error('hi-non-json');
  return { data: JSON.parse(txt), px: 'direct' };
}

async function hiFetchJson(path, { timeoutMs = 2400, preferPx = null, hedges = 3, maxRetries = 12 } = {}) {
  const poolHasNodes = (vegaPool.poolStatus && vegaPool.poolStatus().goodCount > 0);
  if (preferPx === 'direct' || !poolHasNodes) {
    try {
      return await hiFetchDirect(path, timeoutMs);
    } catch {
      if (!poolHasNodes) return null;
    }
  }
  const runPool = () => vegaPool.fetchViaPool(`${API_BASE}${path}`, {
    headers: {
      Referer: `${API_BASE}/`,
      Origin: API_BASE,
      Accept: 'application/json, text/plain, */*',
    },
    timeoutMs,
  }, {
    hedges,
    maxRetries,
    preferPx: preferPx && preferPx !== 'direct' ? preferPx : null,
    validate: (r) => {
      if (!r || r.status !== 200 || !r.body) return false;
      const txt = r.body.toString('utf8').trimStart();
      return txt.startsWith('{') || txt.startsWith('[');
    },
  }).then((res) => ({ data: JSON.parse(res.body.toString('utf8')), px: res.px }));

  if (preferPx && preferPx !== 'direct') {
    return runPool().catch(() => hiFetchDirect(path, timeoutMs).catch(() => null));
  }

  // Hedge: start direct immediately, launch pool after 900ms (or immediately if direct fails)
  return new Promise((resolve) => {
    let settled = false;
    let poolStarted = false;
    let directDone = false;
    let poolDone = false;
    let timer = null;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(val);
    };
    const startPool = () => {
      if (settled || poolStarted) return;
      poolStarted = true;
      if (timer) { clearTimeout(timer); timer = null; }
      runPool().then((res) => {
        poolDone = true;
        if (res && res.data) finish(res);
        else if (directDone) finish(null);
      }).catch(() => {
        poolDone = true;
        if (directDone) finish(null);
      });
    };
    timer = setTimeout(startPool, Math.min(1300, Math.floor(timeoutMs * 0.55)));
    hiFetchDirect(path, timeoutMs).then((res) => {
      if (res && res.data) return finish(res);
      directDone = true;
      if (poolDone) finish(null);
      else startPool();
    }).catch(() => {
      directDone = true;
      if (poolDone) finish(null);
      else startPool();
    });
  });
}

function hiNorm(s) {
  return String(s || '')
    .replace(/\[(?:18\+|adult)\]/gi, ' ')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, '');
}

function hiQuality(text) {
  const m = String(text || '').match(/\b(2160p|1440p|1080p|720p|480p|360p)\b/i) || String(text || '').match(/\b4k\b/i);
  if (!m) return 0;
  const raw = (m[1] || m[0]).toLowerCase();
  if (raw === '4k' || raw === '2160p') return 2160;
  return parseInt(raw, 10) || 0;
}

function hiSizeStr(text) {
  const m = String(text || '').match(/(\d+(?:\.\d+)?)\s*(GB|MB)/i);
  return m ? `${m[1]}${m[2].toUpperCase()}` : '';
}

function hiSizeMb(sizeStr) {
  const m = /(\d+(?:\.\d+)?)\s*(GB|MB)/i.exec(String(sizeStr || ''));
  if (!m) return 0;
  const n = parseFloat(m[1]) || 0;
  return /gb/i.test(m[2]) ? n * 1024 : n;
}

const LANG_DEFS = [
  ['Hindi', /\bhindi|\bhin\b/i],
  ['English', /\benglish|\beng\b/i],
  ['Tamil', /\btamil|\btam\b/i],
  ['Telugu', /\btelugu|\btel\b/i],
  ['Malayalam', /\bmalayalam|\bmal\b/i],
  ['Kannada', /\bkannada|\bkan\b/i],
  ['Bengali', /\bbengali|\bbangla|\bben\b/i],
  ['Marathi', /\bmarathi|\bmar\b/i],
  ['Punjabi', /\bpunjabi|\bpun\b/i],
  ['Urdu', /\burdu\b/i],
  ['Korean', /\bkorean|\bkor\b/i],
  ['Japanese', /\bjapanese|\bjap|\bjpn\b/i],
  ['Chinese', /\bchinese|\bmandarin|\bchi\b/i],
  ['Spanish', /\bspanish|\bspa\b/i],
  ['Arabic', /\barabic|\bara\b/i],
];

function extractLangs(text, fallbackLang = 'English') {
  const s = String(text || '');
  const found = [];
  for (const [label, re] of LANG_DEFS) {
    if (re.test(s) && !found.includes(label)) found.push(label);
  }
  if (!found.length && /multi[\s-]*audio/i.test(s)) return ['Multi Audio'];
  if (!found.length && /dual[\s-]*audio/i.test(s)) return ['Hindi', 'English'];
  return found.length ? found : [fallbackLang || 'English'];
}

function audioOf(t) {
  let audio = 'AAC';
  const am = String(t || '').match(/(TrueHD\s*7\.1|DDP\s*7\.1|DDP\s*5\.1|DD\s*5\.1|5\.1|AAC)/i);
  if (am) {
    audio = am[1].toUpperCase().replace(/\s+/g, '');
    if (audio === '5.1') audio = 'DDP5.1';
    if (audio.includes('TRUEHD')) audio = 'TrueHD 7.1';
  } else if (/dolby\s*digital|\bdd\b/i.test(t)) {
    audio = 'Dolby Digital';
  }
  if (/atmos/i.test(t)) audio += ' \u2022 Atmos';
  return audio;
}

function hiLangTier(langs) {
  const joined = langs.join(' ').toLowerCase();
  if (joined.includes('hindi')) return 0;
  if (joined.includes('bengali') || joined.includes('punjabi') || joined.includes('urdu')) return 1;
  if (joined.includes('tamil') || joined.includes('telugu') || joined.includes('malayalam') || joined.includes('kannada')) return 2;
  if (joined.includes('english')) return 4;
  return 3;
}

function hiOptionRank(id) {
  const idx = ['fsl2', 'pixel', 'fsl', 'gdirect', 'server1'].indexOf(id);
  return idx < 0 ? 9 : idx;
}

function hiHostRank(id) {
  const idx = ['vcloud', 'gdirect', 'vdrive'].indexOf(id);
  return idx < 0 ? 5 : idx;
}

function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      out[idx] = await fn(items[idx], idx).catch(() => null);
    }
  });
  return Promise.all(workers).then(() => out);
}

async function hiFindDetail(meta, deadlineMs) {
  const wantSeries = Boolean(meta.isSeries);
  const queries = [];
  for (const q of [meta.title, meta.originalTitle, String(meta.title || '').replace(/[:\-\u2013\u2014]+/g, ' ')]) {
    const clean = String(q || '').replace(/\s+/g, ' ').trim();
    if (!clean) continue;
    // hicine.biz only indexes Latin/ASCII titles — skip pure CJK/non-ASCII originalTitle queries if we already have an ASCII title
    if (queries.length > 0 && /^[^\x00-\x7F]+$/.test(clean.replace(/[\s\d\W]+/g, ''))) continue;
    if (!queries.includes(clean)) queries.push(clean);
  }
  if (!queries.length) return null;

  const searchRes = await Promise.all(
    queries.slice(0, 2).map((q) =>
      hiFetchJson(`/hapi/search?q=${encodeURIComponent(q)}&page=1`, {
        timeoutMs: Math.min(2400, Math.max(1000, deadlineMs - Date.now() - 200)),
        hedges: 3,
        maxRetries: 12,
      }).catch((e) => { console.error('[vg search err]', e && e.message); return null; })
    )
  );

  let stickyPx = null;
  const seen = new Set();
  const candidates = [];
  const normNames = [meta.title, meta.originalTitle, ...(meta.names || [])].map(hiNorm).filter(Boolean);
  const year = parseInt(meta.year, 10) || null;

  for (const sr of searchRes) {
    if (!sr || !sr.data) continue;
    if (!stickyPx && sr.px) stickyPx = sr.px;
    const items = Array.isArray(sr.data.items) ? sr.data.items : [];
    for (const card of items) {
      if (!card || !card.id || !card.title || seen.has(card.id)) continue;
      seen.add(card.id);
      if ((card.kind === 'series') !== wantSeries) continue;
      const t = hiNorm(card.title);
      if (!t) continue;
      const exact = normNames.includes(t);
      let partial = false;
      if (!exact) {
        for (const n of normNames) {
          if (n.length >= 3 && t.length >= 3 && (t.includes(n) || n.includes(t))) {
            partial = true;
            break;
          }
        }
      }
      if (!exact && !partial) continue;
      const diff = (year && card.year) ? Math.abs(Number(card.year) - year) : 0;
      if (diff > 1 && !(wantSeries && exact)) continue;
      candidates.push({ id: card.id, score: (exact ? 0 : 10) + diff });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => a.score - b.score);

  const topCands = candidates.slice(0, 2);
  let fastImdbHit = null;
  const details = await new Promise((resolve) => {
    const out = new Array(topCands.length).fill(null);
    let done = 0;
    let settled = false;
    topCands.forEach((c, idx) => {
      hiFetchJson(`/hapi/t?c=${encodeURIComponent(c.id)}`, {
        timeoutMs: Math.min(2800, Math.max(1200, deadlineMs - Date.now() - 200)),
        hedges: 3,
        maxRetries: 8,
      }).catch(() => null).then((res) => {
        if (settled) return;
        out[idx] = res;
        done += 1;
        const d = res && res.data;
        if (d && d.title && Array.isArray(d.groups) && d.groups.length > 0 && meta.imdbId && String(d.imdb) === String(meta.imdbId)) {
          fastImdbHit = { detail: d, px: res.px };
          settled = true;
          return resolve(out);
        }
        if (done >= topCands.length) {
          settled = true;
          resolve(out);
        }
      });
    });
  });
  if (fastImdbHit) return fastImdbHit;

  const validAll = details.map((d) => d && d.data && d.data.title ? { detail: d.data, px: d.px } : null).filter(Boolean);
  if (!validAll.length) return null;
  const withGroups = validAll.filter((v) => Array.isArray(v.detail.groups) && v.detail.groups.length > 0);
  const valid = withGroups.length ? withGroups : validAll;
  if (meta.imdbId) {
    const imdbHit = valid.find((v) => v.detail.imdb && String(v.detail.imdb) === String(meta.imdbId));
    if (imdbHit) return imdbHit;
  }
  if (wantSeries && meta.season != null) {
    const seasonHit = valid.find((v) =>
      Array.isArray(v.detail.groups) && v.detail.groups.some((g) => Number(g.season) === Number(meta.season))
    );
    if (seasonHit) return seasonHit;
  }
  return valid[0];
}

function toDirectHostUrl(optionId, rawUrl) {
  if (!rawUrl || !/^https?:\/\//i.test(rawUrl)) return null;
  if (/transfer\.it|bzzhr\.co|buzzheavier|vikingfile|gofile\.io/i.test(rawUrl)) return null;
  if (optionId === 'pixel' || /pixeldrain\.(?:dev|com)\/u\//i.test(rawUrl)) {
    const id = rawUrl.split('?')[0].split('#')[0].replace(/\/+$/, '').split('/').pop();
    if (!id || id.length < 5 || id.length > 18 || id.toLowerCase() === 'negn6f') return null;
    return `https://pixeldrain.dev/api/file/${id}`;
  }
  return rawUrl;
}

function isDirectPlayableMediaUrl(u) {
  try {
    const host = new URL(u).hostname.toLowerCase();
    if (/hicine\.(?:biz|one|gd|bar)$/i.test(host)) return false;
    return (
      /\.r2\.cloudflarestorage\.com$/i.test(host) ||
      /\.r2\.dev$/i.test(host) ||
      /(?:^|\.)pixeldrain\.(?:dev|com)$/i.test(host) ||
      /googleusercontent\.com$/i.test(host) ||
      /(?:^|\.)(?:hubcdn|vcloud|fastdl|gdflix|fsl)/i.test(host)
    );
  } catch {
    return false;
  }
}

async function probeRangeViaPool(url, preferPx, timeoutMs = 1800) {
  if (preferPx === 'direct') {
    try {
      const r = await fetch(url, {
        method: 'GET',
        headers: {
          'User-Agent': vegaPool.DEFAULT_UA || 'Mozilla/5.0',
          Range: 'bytes=0-511',
          Referer: `${API_BASE}/`,
        },
        redirect: 'follow',
        signal: AbortSignal.timeout(Math.max(900, timeoutMs)),
      });
      const ct = String(r.headers.get('content-type') || '').toLowerCase();
      if ((r.status !== 200 && r.status !== 206) || /text\/html|application\/json/i.test(ct)) {
        try { if (r.body) await r.body.cancel(); } catch {}
        return { ok: false, px: 'direct' };
      }
      const reader = r.body && r.body.getReader ? r.body.getReader() : null;
      const chunk = reader ? await reader.read() : null;
      try { if (reader) await reader.cancel(); } catch {}
      const head = chunk && chunk.value ? Buffer.from(chunk.value.slice(0, 64)).toString('utf8') : '';
      if (/^\s*<!doctype|^\s*<html/i.test(head)) return { ok: false, px: 'direct' };
      return { ok: Boolean(chunk && chunk.value && chunk.value.length > 0), px: 'direct' };
    } catch {
      return { ok: false, px: 'direct' };
    }
  }
  const px = preferPx || vegaPool.getFastNodes(1)[0];
  if (!px) return { ok: false, px: preferPx };
  try {
    const res = await vegaPool.fetchFollowPooled(px, url, {
      method: 'GET',
      maxBytes: 2048,
      headers: { Range: 'bytes=0-511', Referer: `${API_BASE}/` },
      timeoutMs,
    }, 2);
    if (!res || (res.status !== 200 && res.status !== 206)) return { ok: false, px };
    const ct = String(res.headers['content-type'] || '').toLowerCase();
    if (/text\/html|application\/json/i.test(ct)) return { ok: false, px };
    const head = res.body ? res.body.slice(0, 64).toString('utf8') : '';
    if (/^\s*<!doctype|^\s*<html/i.test(head)) return { ok: false, px };
    return { ok: Boolean(res.body && res.body.length > 0), px };
  } catch {
    return { ok: false, px };
  }
}

const SKIP_OPT_IDS = new Set(['ten', '10gbps', 'transferit', 'buzzheavier', 'vikingfile', 'gofile']);
const SERVER_LABELS = {
  fsl2: 'FSLv2',
  fsl: 'FSL',
  pixel: 'PixelDrain',
  gdirect: 'G-Direct',
  server1: 'Server 1',
};

async function getVegaStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta || !meta.title) return [];
  const cacheKey = `${publicBaseUrl}|${meta.isSeries ? 'tv' : 'mv'}|${meta.tmdbId || meta.imdbId || meta.title}|${meta.season || 0}|${meta.episode || 0}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREAM_CACHE_TTL) {
    return cached.streams;
  }

  const found = await hiFindDetail(meta, deadlineMs);
  if (!found || !found.detail) return [];

  const { detail, px: stickyPx } = found;
  const allGroups = (detail.groups || []).filter((g) => g && g.k);
  let groups;
  if (meta.isSeries) {
    groups = allGroups.filter((g) => Number(g.season) === Number(meta.season));
    if (!groups.length && !allGroups.some((g) => g.season != null)) groups = allGroups;
  } else {
    groups = allGroups.filter((g) => g.season == null);
    if (!groups.length) groups = allGroups;
  }
  if (!groups.length) return [];

  // Keep ALL qualities (2160p, 1080p, 720p, 480p) — never drop 720p/480p like Eclipsia did!
  // Sort highest quality groups first and pipeline g -> dl -> go concurrently per group!
  groups.sort((a, b) => hiQuality(`${b.quality || ''} ${b.head || ''}`) - hiQuality(`${a.quality || ''} ${a.head || ''}`));

  const rem = () => Math.max(600, deadlineMs - Date.now() - 250);
  const raceDeadline = (p, ms) => Promise.race([p, new Promise((r) => setTimeout(r, Math.max(200, ms)))]);

  const resolvedEntries = [];
  const seenUrls = new Set();
  const seenHostSize = new Set();

  await raceDeadline(mapLimit(groups.slice(0, 6), 4, async (group) => {
    if (Date.now() > deadlineMs - 900) return;
    const gRes = await hiFetchJson(`/hapi/g?k=${encodeURIComponent(group.k)}`, {
      timeoutMs: Math.min(2400, rem()),
      hedges: 2,
      maxRetries: 8,
    }).catch(() => null);
    if (!gRes || !gRes.data) return;

    const items = Array.isArray(gRes.data.items) ? gRes.data.items : [];
    let picked;
    if (meta.isSeries) {
      const exact = items.filter((i) => Number(i.ep) === Number(meta.episode));
      picked = exact.length ? exact[0] : items.find((i) => i.ep == null);
    } else {
      picked = items.find((i) => i.ep == null) || items[0];
    }
    if (!picked || !Array.isArray(picked.hosts)) return;

    const seenHosts = new Set();
    const hosts = [...picked.hosts]
      .filter((h) => h && h.k && !seenHosts.has(h.id) && (seenHosts.add(h.id), true))
      .sort((a, b) => hiHostRank(a.id) - hiHostRank(b.id));

    await mapLimit(hosts.slice(0, 2), 2, async (host) => {
      if (Date.now() > deadlineMs - 550) return;
      const dlRes = await hiFetchJson(`/hapi/dl?k=${encodeURIComponent(host.k)}`, {
        timeoutMs: Math.min(2400, rem()),
        hedges: 2,
        maxRetries: 8,
      }).catch(() => null);
      if (!dlRes || !dlRes.data || !dlRes.px) return;

      // hicine.biz binds /hapi/go tokens to the exact IP that fetched /hapi/dl
      const pinnedPx = dlRes.px;
      const opts = (Array.isArray(dlRes.data.options) ? dlRes.data.options : [])
        .filter((o) => {
          if (!o || (!o.ks && !o.k)) return false;
          const oid = String(o.id || '').trim().toLowerCase();
          const oname = String(o.name || '').trim().toLowerCase();
          if (SKIP_OPT_IDS.has(oid) || /10\s*gbps/i.test(oname)) return false;
          return true;
        })
        .sort((a, b) => hiOptionRank(a.id) - hiOptionRank(b.id));
      if (!opts.length) return;

      await mapLimit(opts.slice(0, 3), 2, async (option) => {
        if (Date.now() > deadlineMs - 350) return;
        let rawUrl = null;
        for (const k of [option.ks, option.k].filter(Boolean)) {
          try {
            if (pinnedPx === 'direct') {
              const rDirect = await hiFetchDirect(`/hapi/go?k=${encodeURIComponent(k)}&m=u`, Math.min(3200, rem()));
              const j = rDirect && rDirect.data;
              if (j && typeof j.url === 'string' && /^https?:\/\//i.test(j.url)) {
                rawUrl = j.url;
                break;
              }
            } else {
              const goR = await vegaPool.fetchFollowPooled(pinnedPx, `${API_BASE}/hapi/go?k=${encodeURIComponent(k)}&m=u`, {
                headers: { Referer: `${API_BASE}/`, Origin: API_BASE, Accept: 'application/json' },
                timeoutMs: Math.min(3200, rem()),
              }, 2);
              if (goR && goR.status === 200 && goR.body) {
                const j = JSON.parse(goR.body.toString('utf8'));
                if (j && typeof j.url === 'string' && /^https?:\/\//i.test(j.url)) {
                  rawUrl = j.url;
                  break;
                }
              }
            }
          } catch { /* try fallback key */ }
        }
        if (!rawUrl) return;

        const finalUrl = toDirectHostUrl(option.id, rawUrl);
        if (!finalUrl || seenUrls.has(finalUrl)) return;

        let streamPx = pinnedPx;
        if (/video-downloads\.googleusercontent\.com/i.test(finalUrl)) {
          if (Date.now() > deadlineMs - 1600) return;
          const probe = await probeRangeViaPool(finalUrl, pinnedPx, Math.min(1600, rem()));
          if (!probe.ok) return;
          streamPx = probe.px || pinnedPx;
        }

        seenUrls.add(finalUrl);
        const q = hiQuality(`${group.quality || ''} ${group.head || ''}`);
        const sizeStr = hiSizeStr(`${group.size || ''} ${group.head || ''}`);
        const hostLabel = SERVER_LABELS[option.id] || option.name || option.id || 'Server';
        const fullText = `${group.head || ''} ${q ? `${q}p` : ''} ${sizeStr ? `[${sizeStr}]` : ''}`;
        const langs = extractLangs(fullText, (meta && meta.originalLanguage) || 'English');
        const dedupKey = `${hostLabel}|${q}|${sizeStr}|${langs.join(',')}`;
        if (sizeStr && seenHostSize.has(dedupKey)) return;
        if (sizeStr) seenHostSize.add(dedupKey);

        const srcType = /bluray|blu-?ray|bdrip/i.test(fullText) ? 'Blu-ray' : /hdrip|webrip/i.test(fullText) ? 'WEBRip' : 'WEB-DL';
        const imax = /imax/i.test(fullText) ? 'IMAX' : '';
        const hdr = /dolby\s*vision|dovi/i.test(fullText)
          ? 'Dolby Vision'
          : /hdr10\+/i.test(fullText)
            ? 'HDR10+'
            : /hdr10/i.test(fullText)
              ? 'HDR10'
              : /hdr/i.test(fullText)
                ? 'HDR'
                : /10\s*-?bit/i.test(fullText)
                  ? '10-Bit'
                  : '';
        const codec = /hevc|x265|h\.?265/i.test(fullText) ? 'H.265' : /av1/i.test(fullText) ? 'AV1' : 'H.264';
        const audio = audioOf(fullText);
        const audioDisp = langs.length === 1 ? langs[0] : langs.length === 2 ? 'Dual Audio' : langs.length >= 3 ? 'Multi Audio' : 'English';
        const headLine = `\u29c9 ${meta.title}${meta.year ? ` | ${meta.year} |` : ' |'}`;
        const epLine = meta.isSeries
          ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
          : '';
        const metaBits = [audioDisp, sizeStr, srcType, audio, hdr, imax, codec].filter(Boolean);
        const srcLine = ` \u2318 VegaMovies \u2317 ${metaBits.join(' \u00b7 ')} \u2022 ${hostLabel}`;
        const desc = [headLine, epLine, srcLine].filter(Boolean).join('\n');

        const useDirect = isDirectPlayableMediaUrl(finalUrl);
        const tok = useDirect ? '' : signVegaToken({ u: finalUrl, px: streamPx, ref: API_BASE });
        const playUrl = useDirect ? finalUrl : `${publicBaseUrl}/vg-play/vega-${q || 'auto'}.mkv?t=${encodeURIComponent(tok)}`;
        const bingeBase = `vg|${String(meta.tmdbId || meta.imdbId || meta.title).toLowerCase()}::${meta.isSeries ? `S${meta.season}E${meta.episode}` : 'm'}`;

        resolvedEntries.push({
          q,
          mb: hiSizeMb(sizeStr),
          optRank: hiOptionRank(option.id),
          langTier: hiLangTier(langs),
          stream: {
            _src: 'VegaMovies',
            _lxSrc: 'vg',
            _srv: hostLabel,
            _lang: langs.join(', '),
            name: `\u25a5 ${q || 'Auto'} \u25a5`,
            quality: q ? String(q) : '',
            title: desc,
            description: desc,
            url: playUrl,
            behaviorHints: {
              notWebReady: false,
              isBingeable: true,
              bingeGroup: bingeBase,
              ...(useDirect ? { proxyHeaders: { request: { 'User-Agent': vegaPool.DEFAULT_UA || 'Mozilla/5.0' } } } : {}),
            },
          },
        });
      });
    });
  }), Math.max(500, deadlineMs - Date.now() - 450));

  const vgStreamable = (e) => {
    if (!e || !e.mb) return 1;
    if (e.q >= 2160) return e.mb <= 38000 ? 2 : (e.mb <= 50000 ? 1 : 0);
    if (e.q >= 1080) return e.mb <= 24000 ? 2 : 1;
    return 2;
  };
  resolvedEntries.sort((a, b) => {
    if (b.q !== a.q) return b.q - a.q;
    if (a.langTier !== b.langTier) return a.langTier - b.langTier;
    const stDiff = vgStreamable(b) - vgStreamable(a);
    if (stDiff !== 0) return stDiff;
    if (a.optRank !== b.optRank) return a.optRank - b.optRank;
    return b.mb - a.mb;
  });

  const streams = resolvedEntries.map((e) => e.stream);
  if (streams.length) {
    trimMap(_streamCache, 80);
    _streamCache.set(cacheKey, { at: Date.now(), streams });
  }
  return streams;
}

async function handleVegaPlay(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyVegaToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  let candidates = vegaPool.getFastNodesForHost(data.u, 20, data.px);
  if (!candidates.length) {
    await vegaPool.waitForGood(2500);
    candidates = vegaPool.getFastNodesForHost(data.u, 16, data.px);
  }

  const pipeHdrs = { ...req.headers, _method: req.method };
  try {
    await vegaPool.racePipeFollow(candidates, data.u, pipeHdrs, res, 5, {
      referer: `${data.ref || API_BASE}/`,
      origin: data.ref || API_BASE,
      preferDirectFirst: true,
      directTimeoutMs: 1800,
      waveSize: 4,
      connectTimeoutMs: 2400,
      headerTimeoutMs: 2800,
    });
    return;
  } catch (e) {
    console.error('[vg play err]', e && e.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    }
    if (!res.writableEnded) res.end((e && e.message) || 'vega stream error');
  }
}

module.exports = {
  getVegaStreams,
  handleVegaPlay,
  hiQuality,
  extractLangs,
  toDirectHostUrl,
};
