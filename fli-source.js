'use strict';

const crypto = require('node:crypto');
const fliPool = require('./fli-pool');
const cnoPool = require('./cno-pool');
const { parseMasterVariants, buildSingleVariantMaster } = require('./cno-source');

const BASE_URL = 'https://fli.cx';
const TOKEN_SECRET = process.env.LEXA_TOKEN_SECRET || crypto.createHash('sha256').update('lexa-fli-play-secret-v1').digest();

const SERVER_LABELS = {
  flicx: 'Fli.cx',
  vega: 'Vega',
  sirius: 'Sirius',
  aldebaran: 'Aldebaran',
  rigel: 'Rigel',
  altair: 'Altair',
  spica: 'Spica',
  arcturus: 'Arcturus',
  antares: 'Antares',
  polaris: 'Polaris',
  deneb: 'Deneb',
  capella: 'Capella',
  beta: 'Beta',
};
const SERVER_PRIORITY = ['flicx', 'vega', 'altair', 'rigel', 'spica', 'arcturus', 'antares', 'polaris', 'deneb', 'capella', 'aldebaran', 'sirius', 'beta'];

const _streamCache = new Map();
const STREAM_CACHE_TTL = 15 * 60 * 1000;
const _m3u8Cache = new Map();
const M3U8_CACHE_TTL = 5 * 60 * 1000;
const _segPrefetchCache = new Map();
const _segPrefetchInflight = new Map();
const _playlistNext = new Map();
const SEG_CACHE_TTL = 90 * 1000;
const SEG_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const SEG_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;
let _lastUpstreamState = { at: 0, status: 'unknown', detail: '' };

function trimSegCache(incomingBytes = 0) {
  const now = Date.now();
  for (const [k, v] of _segPrefetchCache.entries()) {
    if (now - v.at > SEG_CACHE_TTL) _segPrefetchCache.delete(k);
  }
  let total = incomingBytes;
  for (const v of _segPrefetchCache.values()) total += v.body.length;
  while ((_segPrefetchCache.size >= 12 || total > SEG_CACHE_TOTAL_BYTES) && _segPrefetchCache.size > 0) {
    const oldestKey = _segPrefetchCache.keys().next().value;
    const oldest = _segPrefetchCache.get(oldestKey);
    total -= oldest ? oldest.body.length : 0;
    _segPrefetchCache.delete(oldestKey);
  }
}

function cacheSegment(u, hit) {
  if (!hit || !hit.body || !hit.body.length || hit.body.length > SEG_CACHE_MAX_BYTES) return null;
  trimSegCache(hit.body.length);
  const entry = { at: Date.now(), contentType: hit.contentType || 'video/mp4', body: hit.body };
  _segPrefetchCache.set(u, entry);
  return entry;
}

function prefetchFliSegment(u, preferPx, originHdr) {
  if (!u || _segPrefetchCache.has(u) || _segPrefetchInflight.has(u)) return _segPrefetchInflight.get(u) || null;
  if (_segPrefetchInflight.size >= 2) return null;
  const pool = activeFliPool();
  const cands = pool.getFastNodesForHost(u, 16, preferPx);
  if (!cands.length) return null;
  const p = pool.raceFetchBuffer(cands, u, {
    referer: `${originHdr}/`,
    origin: originHdr,
    fixImageContentType: 'video/mp4',
    timeoutMs: 9500,
    headerTimeoutMs: 2800,
    maxBytes: SEG_CACHE_MAX_BYTES,
    waveSize: 2,
  }).then((r) => cacheSegment(u, r))
    .catch(() => null)
    .finally(() => {
      _segPrefetchInflight.delete(u);
    });
  _segPrefetchInflight.set(u, p);
  return p;
}

function serveCachedSegment(req, res, hit) {
  const total = hit.body.length;
  const rangeHdr = req.headers && (req.headers.range || req.headers.Range);
  const ct = hit.contentType || 'video/mp4';
  if (rangeHdr) {
    const m = /bytes=(\d*)-(\d*)/i.exec(String(rangeHdr));
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0;
      let end = m[2] ? parseInt(m[2], 10) : total - 1;
      if (!m[1] && m[2]) {
        const suffix = parseInt(m[2], 10);
        start = Math.max(0, total - suffix);
        end = total - 1;
      }
      end = Math.min(total - 1, end);
      if (start <= end && start < total) {
        const slice = hit.body.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': ct,
          'Content-Length': slice.length,
          'Content-Range': `bytes ${start}-${end}/${total}`,
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*',
        });
        return req.method === 'HEAD' ? res.end() : res.end(slice);
      }
    }
  }
  res.writeHead(200, {
    'Content-Type': ct,
    'Content-Length': total,
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
  });
  return req.method === 'HEAD' ? res.end() : res.end(hit.body);
}

function warmFliPlaylistHead(playlistText, baseUrl, preferPx, originHdr) {
  const lines = String(playlistText || '').split(/\r?\n/);
  const mapTargets = [];
  const segTargets = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (/^#EXT-X-MAP:/i.test(line)) {
      const m = /URI="([^"]+)"/i.exec(line);
      if (m && m[1]) {
        try { mapTargets.push(new URL(m[1], baseUrl).href); } catch {}
      }
    } else if (!line.startsWith('#') && !/\.m3u8(?:$|[?#])/i.test(line) && !/\/s\//i.test(line)) {
      try { segTargets.push(new URL(line, baseUrl).href); } catch {}
    }
  }
  for (let i = 0; i < segTargets.length; i++) {
    const next = segTargets.slice(i + 1, i + 3);
    if (next.length) {
      if (_playlistNext.size >= 1500) _playlistNext.delete(_playlistNext.keys().next().value);
      _playlistNext.set(segTargets[i], { next, ref: originHdr });
    }
  }
  const head = [...mapTargets.slice(0, 1), ...segTargets.slice(0, 2)];
  for (const u of head) prefetchFliSegment(u, preferPx, originHdr);
}

function trimMap(map, max = 120) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

function signFliToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyFliToken(token) {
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

function normalizeServerId(rawName) {
  const name = String(rawName || '').trim().toLowerCase();
  const id = name === 'fli.cx' ? 'flicx' : name;
  return SERVER_LABELS[id] ? id : (id || 'fli');
}

function toAbsoluteUrl(path) {
  if (!path) return '';
  if (/^https?:\/\//i.test(path)) return path;
  return `${BASE_URL}${path.charAt(0) === '/' ? '' : '/'}${path}`;
}

function normAudioLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'ja' || s === 'jpn' || s.includes('japanese')) return 'Japanese';
  if (s === 'en' || s === 'eng' || s.includes('english')) return 'English';
  if (s === 'sub') return 'Japanese';
  if (s === 'dub') return 'English';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function rewriteFliM3u8(text, baseUrl, px, ref, publicBaseUrl, fbUrls = []) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  const makeUrl = (rawUri, kind = 'seg', includeFb = false) => {
    let abs = rawUri;
    try { abs = new URL(rawUri, baseUrl).href; } catch { /* ignore */ }
    const payload = { u: abs, px, ref, k: kind };
    if (includeFb && Array.isArray(fbUrls) && fbUrls.length) payload.fb = fbUrls;
    const tok = signFliToken(payload);
    const ext = kind === 'child' ? 'playlist.m3u8' : (abs.includes('/f/') ? 'seg.mp4' : 'seg.ts');
    return `${publicBaseUrl}/fl-play/${ext}?t=${encodeURIComponent(tok)}`;
  };
  let nextIsVariant = false;
  for (const line of lines) {
    const t = line.trim();
    if (!t) {
      out.push(line);
      continue;
    }
    if (t.startsWith('#')) {
      if (t.startsWith('#EXT-X-STREAM-INF:')) nextIsVariant = true;
      out.push(line.replace(/URI="([^"]+)"/g, (_, uri) => {
        const isM3u8 = /\.m3u8(?:$|[?#])/i.test(uri) || /\/s\//i.test(uri);
        return `URI="${makeUrl(uri, isM3u8 ? 'child' : 'seg', false)}"`;
      }));
      continue;
    }
    const wasVar = nextIsVariant;
    const kind = (wasVar || /\.m3u8(?:$|[?#])/i.test(t) || /\/s\//i.test(t)) ? 'child' : 'seg';
    nextIsVariant = false;
    out.push(makeUrl(t, kind, wasVar && kind === 'child'));
  }
  return out.join('\n');
}

function pickFliSubtitles(tracks, px, publicBaseUrl) {
  if (!Array.isArray(tracks) || !tracks.length) return [];
  const prio = { en: 0, hi: 1, bn: 2, es: 3, ar: 4, fr: 5, de: 6, pt: 7, id: 8, ja: 9, ko: 10 };
  const byLang = new Map();
  for (const tr of tracks) {
    if (!tr || !tr.src || !tr.language) continue;
    const lang = String(tr.language).trim().toLowerCase();
    if (!byLang.has(lang)) byLang.set(lang, []);
    const arr = byLang.get(lang);
    if (arr.length < 4) arr.push(tr);
  }
  const langs = [...byLang.keys()].sort((a, b) => (prio[a] ?? 50) - (prio[b] ?? 50));
  const out = [];
  for (const lang of langs) {
    const grp = byLang.get(lang);
    const primary = grp[0];
    const abs = toAbsoluteUrl(primary.src);
    const fb = grp.slice(1).map((x) => toAbsoluteUrl(x.src));
    const tok = signFliToken({ u: abs, fb, px, ref: BASE_URL });
    out.push({
      id: `fl-${lang}-${out.length}`,
      url: `${publicBaseUrl}/fl-sub?t=${encodeURIComponent(tok)}`,
      lang,
      label: String(primary.label || lang),
    });
    if (out.length >= 12) break;
  }
  return out;
}

const FliUA = 'Mozilla/5.0';
async function fliDirectFetch(url, rawOpts = {}, validate = null) {
  const r = await fetch(url, {
    method: rawOpts.method || 'GET',
    headers: Object.assign({ 'User-Agent': FliUA }, rawOpts.headers || {}),
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(1200, rawOpts.timeoutMs || 4500)),
  });
  const body = Buffer.from(await r.arrayBuffer());
  const hdrs = {};
  r.headers.forEach((v, k) => { hdrs[k.toLowerCase()] = v; });
  const res = { status: r.status, body, finalUrl: r.url || url, headers: hdrs, px: 'direct' };
  if (validate && !validate(res)) throw new Error(`direct status ${r.status}`);
  return res;
}

function activeFliPool() {
  const fSt = fliPool.poolStatus ? fliPool.poolStatus() : { goodCount: 0 };
  if (fSt.goodCount > 0) return fliPool;
  const cSt = cnoPool.poolStatus ? cnoPool.poolStatus() : { goodCount: 0 };
  return cSt.goodCount > 0 ? cnoPool : fliPool;
}

async function fliFetchWithFallback(url, rawOpts = {}, poolOpts = {}) {
  const pool = activeFliPool();
  const st = pool.poolStatus ? pool.poolStatus() : { goodCount: 0 };
  if (poolOpts.preferPx === 'direct') {
    try {
      return await fliDirectFetch(url, rawOpts, poolOpts.validate);
    } catch (err) {
      if (st.goodCount > 0) {
        return pool.fetchViaPool(url, rawOpts, { ...poolOpts, preferPx: undefined });
      }
      throw err;
    }
  }
  if (st.goodCount > 0) {
    try {
      return await pool.fetchViaPool(url, rawOpts, poolOpts);
    } catch (_) { /* fall back to direct */ }
  }
  return fliDirectFetch(url, rawOpts, poolOpts.validate);
}

async function getFliStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta || !meta.imdbId || !/^tt\d+$/i.test(meta.imdbId)) return [];
  const type = meta.isSeries ? 'tv' : 'movie';
  const cacheKey = `${publicBaseUrl}|${type}|${meta.imdbId}|${meta.season || 0}|${meta.episode || 0}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREAM_CACHE_TTL) {
    return cached.streams;
  }

  const rem = () => Math.max(900, deadlineMs - Date.now() - 180);
  const hdrs = { Referer: `${BASE_URL}/`, Origin: BASE_URL, Accept: 'application/json, text/plain, */*' };

  const playUrl = meta.isSeries
    ? `${BASE_URL}/api/play?id=${encodeURIComponent(meta.imdbId)}&s=${meta.season}&e=${meta.episode}`
    : `${BASE_URL}/api/play?id=${encodeURIComponent(meta.imdbId)}`;
  const subsUrl = meta.isSeries
    ? `${BASE_URL}/api/subs?id=${encodeURIComponent(meta.imdbId)}&s=${meta.season}&e=${meta.episode}`
    : `${BASE_URL}/api/subs?id=${encodeURIComponent(meta.imdbId)}`;

  let srcRes;
  try {
    const fSt = fliPool.poolStatus ? fliPool.poolStatus() : { goodCount: 0 };
    const playTmo = fSt.goodCount > 0 ? Math.min(2800, rem()) : Math.min(1800, rem());
    srcRes = await fliFetchWithFallback(playUrl, { headers: hdrs, timeoutMs: playTmo }, {
      hedges: 4,
      maxRetries: 8,
      validate: (r) => r && r.status === 200 && r.body && r.body.toString('utf8').includes('"sources"'),
    });
  } catch (e) {
    console.error('[fli src err]', e && e.message);
    _lastUpstreamState = { at: Date.now(), status: 'err', detail: e.message || 'fetch failed' };
    return [];
  }

  const subsP = fliFetchWithFallback(subsUrl, { headers: hdrs, timeoutMs: Math.min(2600, rem()) }, {
    hedges: 2,
    maxRetries: 4,
    preferPx: srcRes.px,
    validate: (r) => r && r.status === 200,
  }).then((r) => {
    try { return { tracks: JSON.parse(r.body.toString('utf8')).tracks || [], px: r.px }; } catch { return null; }
  }).catch(() => null);

  _lastUpstreamState = { at: Date.now(), status: '200', detail: 'fli.cx ok' };
  let payload = null;
  try { payload = JSON.parse(srcRes.body.toString('utf8')); } catch { return []; }
  const rawList = (payload && Array.isArray(payload.sources)) ? payload.sources : [];

  const seenSrcUrl = new Set();
  const hlsSources = [];
  const pushHlsUrl = (rawUrl, srvName, langHint) => {
    const abs = toAbsoluteUrl(rawUrl);
    if (!abs || seenSrcUrl.has(abs)) return;
    seenSrcUrl.add(abs);
    const serverId = normalizeServerId(srvName);
    const pIdx = SERVER_PRIORITY.indexOf(serverId);
    hlsSources.push({
      serverId,
      srvLabel: SERVER_LABELS[serverId] || String(srvName || 'Fli.cx'),
      langHint: langHint || '',
      url: abs,
      prio: pIdx >= 0 ? pIdx : 30,
    });
  };
  for (const s of rawList) {
    if (!s || s.has === false) continue;
    const kind = String(s.type || s.kind || '').toLowerCase();
    const primaryUrl = s.file || s.src || '';
    if ((kind && kind !== 'hls') || !primaryUrl) continue;
    const srvBase = s.name || 'Fli.cx';
    pushHlsUrl(primaryUrl, srvBase, s.lang || '');
    if (Array.isArray(s.also)) {
      for (const mirror of s.also) {
        if (!mirror || typeof mirror !== 'string') continue;
        try {
          const orig = new URL(toAbsoluteUrl(primaryUrl));
          const mUrl = new URL(orig.pathname + orig.search, mirror).href;
          const mHost = new URL(mUrl).hostname.split('.').slice(-2, -1)[0] || srvBase;
          pushHlsUrl(mUrl, `${srvBase} (${mHost})`, s.lang || '');
        } catch { /* ignore invalid mirror */ }
      }
    }
  }
  if (!hlsSources.length) return [];
  hlsSources.sort((a, b) => a.prio - b.prio);

  // Fetch up to 8 master playlists concurrently with a hard deadline race so 1 slow mirror never drops fast ones
  // Note: starlantern/rentasolarpanel hosts often CF-403 datacenter direct IPs, so prefer active pool when warmed.
  const pool = activeFliPool();
  const poolReady = (pool.poolStatus && pool.poolStatus().goodCount > 0);
  const fetched = [];
  const masterWaitMs = Math.max(800, deadlineMs - Date.now() - 420);
  await Promise.race([
    Promise.all(hlsSources.slice(0, 8).map(async (src) => {
      if (Date.now() > deadlineMs - 550) return;
      try {
        const pr = await fliFetchWithFallback(src.url, { headers: hdrs, timeoutMs: Math.min(3600, rem()) }, {
          hedges: 3,
          maxRetries: 4,
          preferPx: poolReady ? undefined : srcRes.px,
          validate: (r) => Boolean(r && (r.status === 503 || r.status === 404 || (r.status === 200 && r.body && r.body.toString('utf8').includes('#EXTM3U')))),
        });
        if (pr && pr.status === 200 && pr.body && pr.body.toString('utf8').includes('#EXTM3U')) {
          fetched.push({ ...src, masterText: pr.body.toString('utf8'), masterUrl: pr.finalUrl || src.url, px: pr.px });
        }
      } catch { /* skip failing mirror */ }
    })),
    new Promise((r) => setTimeout(r, masterWaitMs)),
  ]);

  if (!fetched.length) return [];

  const subsRes = await Promise.race([
    subsP,
    new Promise((r) => setTimeout(() => r(null), Math.max(120, deadlineMs - Date.now() - 250))),
  ]);
  const subsPx = (subsRes && subsRes.px) || srcRes.px;
  const subtitles = subsRes && subsRes.tracks ? pickFliSubtitles(subsRes.tracks, subsPx, publicBaseUrl) : [];

  const headLine = `\u29c9 ${meta.title}${meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  const bingeBase = `fl|${String(meta.tmdbId || meta.imdbId)}::${meta.isSeries ? `S${meta.season}E${meta.episode}` : 'm'}`;
  const subTag = subtitles.length ? `${subtitles.length} Subtitles` : '';

  const bestBySrvQ = new Map();
  const seenVariantUrl = new Set();
  const qMirrors = new Map(); // q -> [{ prio, url, px, isVmaster, h, bw }]

  for (const item of fetched) {
    trimMap(_m3u8Cache, 140);
    _m3u8Cache.set(item.masterUrl, { at: Date.now(), text: item.masterText, finalUrl: item.masterUrl, px: item.px });

    const { variants, audioTracks } = parseMasterVariants(item.masterText, item.masterUrl);
    const hasSeparateAudio = audioTracks.length > 0;
    const origLang = (meta && meta.originalLanguage) ? String(meta.originalLanguage).trim() : '';
    const audioLang = audioTracks.length
      ? (normAudioLang(audioTracks[0].name || audioTracks[0].lang) || origLang || 'English')
      : (normAudioLang(item.langHint) || origLang || 'English');

    for (const v of variants) {
      if (v.q && v.q < 480 && variants.some((x) => x.q >= 480)) continue;
      if (seenVariantUrl.has(v.url)) continue;
      seenVariantUrl.add(v.url);

      const gk = `${item.serverId}|${v.q || 0}`;
      const prev = bestBySrvQ.get(gk);
      if (prev && prev.bandwidth >= v.bandwidth) continue;

      const needVmaster = hasSeparateAudio && Boolean(v.audioGroup);
      const qKey = v.q || 0;
      if (!qMirrors.has(qKey)) qMirrors.set(qKey, []);
      qMirrors.get(qKey).push({ prio: item.prio, url: v.url, px: item.px });
      const mbps = v.bandwidth ? `${(v.bandwidth / 1000000).toFixed(1)} Mbps` : '';
      const codec = /avc1/i.test(v.codecs) ? 'H.264' : /hev1|hvc1/i.test(v.codecs) ? 'H.265' : 'HLS';
      const range = v.videoRange && v.videoRange !== 'SDR' ? v.videoRange : '';
      const metaBits = [audioLang, mbps, range, codec, subTag].filter(Boolean);
      const srcLine = ` \u2318 Fli \u2317 ${metaBits.join(' \u00b7 ')} \u2022 ${item.srvLabel}`;
      const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');

      bestBySrvQ.set(gk, {
        q: qKey,
        bandwidth: v.bandwidth || 0,
        prio: item.prio,
        needVmaster,
        masterUrl: item.masterUrl,
        vUrl: v.url,
        px: item.px,
        h: v.height,
        bw: v.bandwidth,
        meta: {
          _src: 'Fli',
          _lxSrc: 'fl',
          _srv: item.srvLabel,
          _lang: audioLang,
          name: `\u25a5 ${v.q || 'Auto'} \u25a5`,
          quality: v.q ? String(v.q) : '',
          title: cardText,
          description: cardText,
          ...(subtitles.length ? { subtitles } : {}),
          behaviorHints: { notWebReady: false, bingeGroup: bingeBase },
        },
      });
    }
  }

  for (const list of qMirrors.values()) {
    list.sort((a, b) => a.prio - b.prio);
  }

  const out = [...bestBySrvQ.values()]
    .sort((a, b) => (b.q - a.q) || (a.prio - b.prio) || (b.bandwidth - a.bandwidth))
    .map((entry) => {
      const fb = (qMirrors.get(entry.q) || []).filter((m) => m.url !== entry.vUrl).slice(0, 2).map((m) => m.url);
      const tok = entry.needVmaster
        ? signFliToken({ u: entry.masterUrl, fb, px: entry.px, ref: BASE_URL, k: 'vmaster', h: entry.h, bw: entry.bw })
        : signFliToken({ u: entry.vUrl, fb, px: entry.px, ref: BASE_URL, k: 'child' });
      return {
        ...entry.meta,
        url: `${publicBaseUrl}/fl-play/fli-${entry.q || 'auto'}.m3u8?t=${encodeURIComponent(tok)}`,
      };
    });

  if (out.length) {
    trimMap(_streamCache, 80);
    _streamCache.set(cacheKey, { at: Date.now(), streams: out });
  }
  return out;
}

async function handleFliPlay(req, res, urlObj, publicBaseUrl) {
  const t = urlObj.searchParams.get('t');
  const data = verifyFliToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.ref || BASE_URL;
  const isPlaylist = data.k === 'master' || data.k === 'vmaster' || data.k === 'child' || /\.m3u8(?:$|[?#])/i.test(data.u);

  if (isPlaylist) {
    if (req.method === 'HEAD') {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end();
    }
    try {
      const urlsToTry = [data.u, ...(Array.isArray(data.fb) ? data.fb : [])];
      let txt = '';
      let finalUrl = data.u;
      let usedPx = data.px;

      for (const mUrl of urlsToTry) {
        const mHit = _m3u8Cache.get(mUrl);
        if (mHit && Date.now() - mHit.at < M3U8_CACHE_TTL) {
          txt = mHit.text;
          finalUrl = mHit.finalUrl || mUrl;
          usedPx = mHit.px || data.px;
          break;
        }
        try {
          const up = await fliFetchWithFallback(mUrl, {
            headers: { Referer: `${ref}/`, Origin: ref },
            timeoutMs: 4200,
          }, {
            hedges: 3,
            maxRetries: 8,
            preferPx: data.px,
            validate: (r) => Boolean(r && r.status === 200 && r.body && r.body.toString('utf8').includes('#EXTM3U')),
          });
          if (up && up.status === 200 && up.body && up.body.toString('utf8').includes('#EXTM3U')) {
            txt = up.body.toString('utf8');
            finalUrl = up.finalUrl || mUrl;
            usedPx = up.px;
            trimMap(_m3u8Cache, 140);
            _m3u8Cache.set(mUrl, { at: Date.now(), text: txt, finalUrl, px: usedPx });
            break;
          }
        } catch { /* try next mirror in fb */ }
      }
      if (!txt) {
        res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
        return res.end('fli playlist unavailable (503)');
      }
      const playlistText = (data.k === 'vmaster' && /#EXT-X-STREAM-INF/i.test(txt))
        ? buildSingleVariantMaster(txt, data.h || 0, data.bw || 0)
        : txt;
      if (/#EXTINF:|#EXT-X-MAP:/i.test(playlistText)) {
        warmFliPlaylistHead(playlistText, finalUrl, usedPx, ref);
      }
      const rewritten = rewriteFliM3u8(playlistText, finalUrl, usedPx, ref, publicBaseUrl, Array.isArray(data.fb) ? data.fb : []);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rewritten);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'fli playlist error');
    }
  }

  const nextMeta = _playlistNext.get(data.u);
  if (nextMeta && nextMeta.next && nextMeta.next.length) {
    for (const nu of nextMeta.next) prefetchFliSegment(nu, data.px, nextMeta.ref || ref);
  }

  const hasBoundedRange = /\bbytes=\d+-\d+/i.test(String((req.headers && (req.headers.range || req.headers.Range)) || ''));
  let segHit = _segPrefetchCache.get(data.u);
  if (!segHit && _segPrefetchInflight.has(data.u) && req.method !== 'HEAD') {
    await Promise.race([_segPrefetchInflight.get(data.u), new Promise((r) => setTimeout(r, 1500))]);
    segHit = _segPrefetchCache.get(data.u);
  }
  if (segHit && Date.now() - segHit.at <= SEG_CACHE_TTL) {
    return serveCachedSegment(req, res, segHit);
  }

  let candidates = activeFliPool().getFastNodesForHost(data.u, 36, data.px);
  if (!candidates.length && data.px !== 'direct') {
    await activeFliPool().waitForGood(1200);
    candidates = activeFliPool().getFastNodesForHost(data.u, 32, data.px);
  }
  if (data.px === 'direct' || !candidates.length) {
    try {
      const dr = await fetch(data.u, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers: Object.assign({ 'User-Agent': FliUA, Referer: `${ref}/`, Origin: ref }, req.headers && req.headers.range ? { Range: req.headers.range } : {}),
        redirect: 'follow',
        signal: AbortSignal.timeout(9500),
      });
      if (dr.ok || dr.status === 206) {
        const buf = req.method === 'HEAD' ? Buffer.alloc(0) : Buffer.from(await dr.arrayBuffer());
        const ct0 = dr.headers.get('content-type') || 'video/mp4';
        const ct = /^(?:image\/|application\/octet-stream)/i.test(ct0) ? 'video/mp4' : ct0;
        const outH = { 'Content-Type': ct, 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
        const cl = dr.headers.get('content-length'); if (cl) outH['Content-Length'] = cl;
        const cr = dr.headers.get('content-range'); if (cr) outH['Content-Range'] = cr;
        res.writeHead(dr.status, outH);
        return res.end(buf);
      }
    } catch { /* fall through to pool if available */ }
  }

  if (req.method !== 'HEAD' && !hasBoundedRange) {
    const bufCtrl = new AbortController();
    const bufTimer = setTimeout(() => bufCtrl.abort(), 8200);
    try {
      const fetched = await activeFliPool().raceFetchBuffer(candidates.slice(0, 12), data.u, {
        referer: `${ref}/`,
        origin: ref,
        fixImageContentType: 'video/mp4',
        timeoutMs: 7800,
        headerTimeoutMs: 2400,
        maxBytes: SEG_CACHE_MAX_BYTES,
        waveSize: 6,
        signal: bufCtrl.signal,
      });
      clearTimeout(bufTimer);
      const entry = cacheSegment(data.u, fetched);
      if (entry) return serveCachedSegment(req, res, entry);
    } catch {
      clearTimeout(bufTimer);
      // Fall through to racePipeFollow so nginx receives headers before proxy_read_timeout
    }
  }

  const pipeHdrs = { ...req.headers, _method: req.method };
  try {
    await activeFliPool().racePipeFollow(candidates, data.u, pipeHdrs, res, 5, {
      referer: `${ref}/`,
      origin: ref,
      fixImageContentType: 'video/mp4',
      waveSize: 4,
      connectTimeoutMs: 2400,
      headerTimeoutMs: 2800,
    });
    return;
  } catch (e) {
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    }
    if (!res.writableEnded) res.end((e && e.message) || 'fli stream error');
  }
}

async function handleFliSub(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyFliToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.ref || BASE_URL;
  const urls = [data.u, ...(Array.isArray(data.fb) ? data.fb : [])];
  try {
    const fetchOneSub = async (subUrl) => {
      const r = await fliFetchWithFallback(subUrl, {
        headers: { Referer: `${ref}/`, Origin: ref, Accept: 'text/vtt,text/plain,*/*' },
        timeoutMs: 4500,
      }, {
        hedges: 2,
        maxRetries: 6,
        preferPx: data.px,
        validate: (x) => Boolean(x && x.status === 200 && x.body && x.body.toString('utf8').includes('WEBVTT')),
      });
      return r.body;
    };
    let body = null;
    try {
      body = await Promise.any(urls.slice(0, 4).map(fetchOneSub));
    } catch {
      if (urls[4]) body = await fetchOneSub(urls[4]).catch(() => null);
    }
    if (body) {
      res.writeHead(200, {
        'Content-Type': 'text/vtt; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'public, max-age=3600',
      });
      return res.end(body);
    }
    const km = /\/subs\/cno\/((?:movie\/\d+|tv\/\d+\/\d+\/\d+))\/([a-z]{2})/i.exec(data.u);
    if (km && cnoPool.poolStatus && cnoPool.poolStatus().goodCount > 0) {
      const listR = await cnoPool.fetchViaPool(`https://dexter.pw/api/subs/list/${km[1]}`, {
        headers: { Referer: 'https://dexter.pw/', Origin: 'https://dexter.pw', Accept: 'application/json' },
        timeoutMs: 3200,
      }, {
        hedges: 2,
        maxRetries: 4,
        validate: (x) => x && x.status === 200 && x.body && x.body.toString('utf8').includes('"files"'),
      }).catch(() => null);
      if (listR) {
        const files = (JSON.parse(listR.body.toString('utf8')).files || []).filter((f) => f && f.id && String(f.lang || '').toLowerCase() === km[2].toLowerCase());
        for (const f of files.slice(0, 3)) {
          const fr = await cnoPool.fetchViaPool(`https://dexter.pw/api/subs/file/${km[1]}/${encodeURIComponent(String(f.id))}.vtt`, {
            headers: { Referer: 'https://dexter.pw/', Origin: 'https://dexter.pw', Accept: 'text/vtt,text/plain,*/*' },
            timeoutMs: 3500,
          }, {
            hedges: 2,
            maxRetries: 4,
            preferPx: listR.px,
            validate: (x) => Boolean(x && x.status === 200 && x.body && x.body.toString('utf8').includes('WEBVTT')),
          }).catch(() => null);
          if (fr && fr.body) {
            res.writeHead(200, {
              'Content-Type': 'text/vtt; charset=utf-8',
              'Access-Control-Allow-Origin': '*',
              'Cache-Control': 'public, max-age=3600',
            });
            return res.end(fr.body);
          }
        }
      }
    }
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('subtitle not found');
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end(e.message || 'fli sub error');
  }
}

function getUpstreamState() {
  return { ..._lastUpstreamState };
}

module.exports = {
  getFliStreams,
  handleFliPlay,
  handleFliSub,
  getUpstreamState,
  rewriteFliM3u8,
};
