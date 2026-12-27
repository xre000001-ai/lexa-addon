'use strict';

const vm = require('node:vm');
const crypto = require('node:crypto');
const cnoPool = require('./cno-pool');

const ORIGINS = ['https://dexter.pw', 'https://cno.to'];
const TOKEN_SECRET = process.env.LEXA_TOKEN_SECRET || crypto.createHash('sha256').update('lexa-cno-play-secret-v1').digest();

const _gateCache = new Map(); // origin -> { token, px, at }
const GATE_TTL = 35 * 60 * 1000;
const _streamCache = new Map(); // key -> { at, streams }
const STREAM_CACHE_TTL = 20 * 60 * 1000;
const _m3u8Cache = new Map(); // url -> { at, text, finalUrl, px }
const M3U8_CACHE_TTL = 5 * 60 * 1000;
const _segPrefetchCache = new Map(); // url -> { at, contentType, body }
const _segPrefetchInflight = new Map(); // url -> Promise
const _playlistNext = new Map(); // url -> { next: string[], ref: string }
const SEG_CACHE_TTL = 90 * 1000;
const SEG_CACHE_MAX_BYTES = 24 * 1024 * 1024;
const SEG_CACHE_TOTAL_BYTES = 64 * 1024 * 1024;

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

function prefetchSegment(u, preferPx, originHdr) {
  if (!u || _segPrefetchCache.has(u) || _segPrefetchInflight.has(u)) return _segPrefetchInflight.get(u) || null;
  if (_segPrefetchInflight.size >= 2) return null;
  const cands = cnoPool.getFastNodesForHost(u, 16, preferPx);
  if (!cands.length) return null;
  const p = cnoPool.raceFetchBuffer(cands, u, {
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

function warmPlaylistHead(playlistText, baseUrl, preferPx, originHdr) {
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
    } else if (!line.startsWith('#') && !/\.m3u8(?:$|[?#])/i.test(line) && !/\/api\/v\//i.test(line)) {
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
  for (const u of head) prefetchSegment(u, preferPx, originHdr);
}

function trimMap(map, max = 140) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

function signCnoToken(obj) {
  const payload = Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(payload).digest('base64url').slice(0, 16);
  return `${payload}.${sig}`;
}

function verifyCnoToken(token) {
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

function evalPassTxt(code, cbName) {
  if (!code || typeof code !== 'string') return '';
  let tok = '';
  const ctx = {
    window: null,
    self: null,
    setTimeout: () => 0,
    document: {
      nodeType: 9,
      documentElement: { nodeType: 1, nodeName: 'HTML', tagName: 'HTML' },
      createElement: (t) => ({
        nodeType: 1,
        tagName: String(t || 'div').toUpperCase(),
        childNodes: [],
        canPlayType: () => '',
        style: {},
      }),
    },
    navigator: { userAgent: 'Mozilla/5.0' },
    Math,
    String,
    Number,
    [cbName]: (s) => {
      if (typeof s === 'string') tok = s.trim();
    },
  };
  ctx.window = ctx;
  ctx.self = ctx;
  try {
    vm.runInNewContext(code, ctx, { timeout: 350 });
  } catch {
    return '';
  }
  return tok;
}

async function getGateToken(origin, forceRefresh = false) {
  const cached = _gateCache.get(origin);
  if (!forceRefresh && cached && Date.now() - cached.at < GATE_TTL && cached.token) {
    return cached;
  }
  const cbName = '__lx' + crypto.randomBytes(3).toString('hex');
  const passUrl = `${origin}/api/s/21/pass.txt?c=${cbName}&_=${Date.now().toString(36)}`;
  const res = await cnoPool.fetchViaPool(passUrl, {
    headers: { Referer: `${origin}/`, Origin: origin, Accept: '*/*' },
    timeoutMs: 4000,
  }, {
    hedges: 3,
    maxRetries: 8,
    validate: (r) => r && r.status === 200 && r.body && r.body.toString('utf8').includes('String.fromCharCode'),
  });
  const token = evalPassTxt(res.body.toString('utf8'), cbName);
  if (!token) throw new Error('cno pass.txt eval empty');
  const entry = { token, px: res.px, at: Date.now() };
  _gateCache.set(origin, entry);
  return entry;
}

function normLangLabel(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (s === 'jpn' || s === 'ja' || s.includes('japanese')) return 'Japanese';
  if (s === 'eng' || s === 'en' || s.includes('english')) return 'English';
  if (s === 'hin' || s === 'hi' || s.includes('hindi')) return 'Hindi';
  if (s === 'kor' || s === 'ko' || s.includes('korean')) return 'Korean';
  if (s === 'chi' || s === 'zh' || s.includes('chinese') || s.includes('mandarin')) return 'Chinese';
  if (s === 'spa' || s === 'es' || s.includes('spanish')) return 'Spanish';
  if (s === 'fre' || s === 'fra' || s === 'fr' || s.includes('french')) return 'French';
  if (s === 'ger' || s === 'deu' || s === 'de' || s.includes('german')) return 'German';
  if (s === 'ita' || s === 'it' || s.includes('italian')) return 'Italian';
  if (s === 'por' || s === 'pt' || s.includes('portuguese')) return 'Portuguese';
  if (s === 'rus' || s === 'ru' || s.includes('russian')) return 'Russian';
  if (s === 'ara' || s === 'ar' || s.includes('arabic')) return 'Arabic';
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function parseMasterVariants(m3u8Text, baseUrl) {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const variants = [];
  const audioTracks = [];
  let pendingInfo = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MEDIA:')) {
      if (/TYPE=AUDIO/i.test(line)) {
        const nameM = /NAME="([^"]+)"/i.exec(line);
        const langM = /LANGUAGE="([^"]+)"/i.exec(line);
        const uriM = /URI="([^"]+)"/i.exec(line);
        const grpM = /GROUP-ID="([^"]+)"/i.exec(line);
        audioTracks.push({
          name: nameM ? nameM[1] : '',
          lang: langM ? langM[1] : '',
          groupId: grpM ? grpM[1] : '',
          uri: uriM ? uriM[1] : '',
        });
      }
      continue;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const resM = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
      const bwM = /BANDWIDTH=(\d+)/i.exec(line);
      const vrM = /VIDEO-RANGE=([A-Za-z0-9+_-]+)/i.exec(line);
      const codM = /CODECS="([^"]+)"/i.exec(line);
      const audM = /AUDIO="([^"]+)"/i.exec(line);
      const h = resM ? parseInt(resM[2], 10) : 0;
      const w = resM ? parseInt(resM[1], 10) : 0;
      const q = h >= 2000 || w >= 3800 ? 2160 : h >= 1400 || w >= 2500 ? 1440 : h >= 1000 || w >= 1900 ? 1080 : h >= 700 || w >= 1200 ? 720 : h >= 400 ? 480 : h || 0;
      pendingInfo = {
        q,
        width: w,
        height: h,
        bandwidth: bwM ? parseInt(bwM[1], 10) : 0,
        videoRange: vrM ? vrM[1] : 'SDR',
        codecs: codM ? codM[1] : '',
        audioGroup: audM ? audM[1] : '',
      };
    } else if (!line.startsWith('#')) {
      let absUrl = line;
      try { absUrl = new URL(line, baseUrl).href; } catch { /* keep */ }
      if (pendingInfo) {
        variants.push({ ...pendingInfo, url: absUrl });
        pendingInfo = null;
      }
    }
  }
  return { variants, audioTracks };
}

function buildSingleVariantMaster(masterText, targetHeight, targetBandwidth) {
  const lines = String(masterText || '').split(/\r?\n/);
  const headerLines = [];
  const candidates = [];
  let pendingLine = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      pendingLine = line;
      continue;
    }
    if (line.startsWith('#')) {
      headerLines.push(line);
      continue;
    }
    if (pendingLine) {
      const resM = /RESOLUTION=(\d+)x(\d+)/i.exec(pendingLine);
      const bwM = /BANDWIDTH=(\d+)/i.exec(pendingLine);
      candidates.push({
        info: pendingLine,
        uri: line,
        h: resM ? parseInt(resM[2], 10) : 0,
        bw: bwM ? parseInt(bwM[1], 10) : 0,
      });
      pendingLine = null;
    }
  }

  if (!candidates.length) return masterText;
  let picked = candidates.find((c) => (!targetHeight || c.h === targetHeight) && (!targetBandwidth || c.bw === targetBandwidth));
  if (!picked && targetHeight) picked = candidates.find((c) => c.h === targetHeight);
  if (!picked) picked = candidates[0];

  return [...headerLines, picked.info, picked.uri].join('\n');
}

function pickSubtitles(files, origin, kindPath, px, publicBaseUrl) {
  if (!Array.isArray(files) || !files.length) return [];
  const prio = { en: 0, hi: 1, bn: 2, es: 3, ar: 4, fr: 5, de: 6, pt: 7, id: 8, ja: 9, ko: 10 };
  const byLang = new Map();
  const sorted = [...files].sort((a, b) => {
    const ra = Number(a.rank) || 0;
    const rb = Number(b.rank) || 0;
    if (rb !== ra) return rb - ra;
    return (Number(b.downloads) || 0) - (Number(a.downloads) || 0);
  });

  for (const f of sorted) {
    if (!f || !f.id || !f.lang) continue;
    const lang = String(f.lang).toLowerCase();
    if (!byLang.has(lang)) byLang.set(lang, []);
    const arr = byLang.get(lang);
    if (arr.length < 5) arr.push(f);
  }

  const langKeys = [...byLang.keys()].sort((a, b) => (prio[a] ?? 50) - (prio[b] ?? 50));
  const out = [];
  for (const lang of langKeys) {
    const group = byLang.get(lang);
    const primary = group[0];
    const subUrl = `${origin}/api/subs/file/${kindPath}/${encodeURIComponent(String(primary.id))}.vtt`;
    const fb = group.slice(1).map((x) => `${origin}/api/subs/file/${kindPath}/${encodeURIComponent(String(x.id))}.vtt`);
    const tok = signCnoToken({ u: subUrl, fb, px, ref: origin });
    out.push({
      id: String(primary.id),
      url: `${publicBaseUrl}/cn-sub?t=${encodeURIComponent(tok)}`,
      lang,
      label: String(primary.label || lang),
    });
    if (out.length >= 12) break;
  }
  return out;
}

function rewriteCnoM3u8(text, baseUrl, px, origin, publicBaseUrl) {
  const lines = String(text || '').split(/\r?\n/);
  const out = [];
  const makeSegUrl = (rawUri, kind = 'seg') => {
    let abs = rawUri;
    try { abs = new URL(rawUri, baseUrl).href; } catch { /* ignore */ }
    const tok = signCnoToken({ u: abs, px, ref: origin, k: kind });
    const ext = kind === 'child' ? 'playlist.m3u8' : (abs.includes('settlar.io') ? 'seg.ts' : 'seg.mp4');
    return `${publicBaseUrl}/cn-play/${ext}?t=${encodeURIComponent(tok)}`;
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
      const rewrittenTag = line.replace(/URI="([^"]+)"/g, (_, uri) => {
        const isM3u8 = /\.m3u8(?:$|[?#])/i.test(uri) || /\/api\/v\//i.test(uri);
        return `URI="${makeSegUrl(uri, isM3u8 ? 'child' : 'seg')}"`;
      });
      out.push(rewrittenTag);
      continue;
    }
    const kind = (nextIsVariant || /\.m3u8(?:$|[?#])/i.test(t) || /\/api\/v\//i.test(t)) ? 'child' : 'seg';
    nextIsVariant = false;
    out.push(makeSegUrl(t, kind));
  }
  return out.join('\n');
}

function formatMbps(bw) {
  const n = Number(bw) || 0;
  if (!n) return '';
  return `${(n / 1000000).toFixed(1)} Mbps`;
}

async function fetchCnoServerPlaylist(origin, srvNum, kindPath, gateToken, timeoutMs, preferPx = null) {
  const qs = gateToken ? `?v=3&g=${encodeURIComponent(gateToken)}` : '?v=3';
  const url = `${origin}/api/s/${srvNum}/${kindPath}${qs}`;
  const res = await cnoPool.fetchViaPool(url, {
    headers: { Referer: `${origin}/`, Origin: origin, Accept: '*/*' },
    timeoutMs,
  }, {
    hedges: 3,
    maxRetries: 8,
    preferPx,
    validate: (r) => Boolean(r && r.status === 200 && r.body && r.body.toString('utf8').includes('#EXTM3U')),
  });
  if (!res || res.status !== 200 || !res.body || !res.body.toString('utf8').includes('#EXTM3U')) return null;
  return { res, url: res.finalUrl || url };
}

function cardsFromPlaylist({ srvNum, srvMeta, masterText, masterUrl, px, origin, meta, subtitles, publicBaseUrl }) {
  const { variants, audioTracks } = parseMasterVariants(masterText, masterUrl);
  const srvLabel = (srvMeta && srvMeta.label) || `Server ${srvNum}`;
  const note = String((srvMeta && srvMeta.note) || '');
  const hasSeparateAudio = audioTracks.length > 0;

  let audioLang = '';
  if (audioTracks.length) {
    audioLang = normLangLabel(audioTracks[0].name || audioTracks[0].lang);
  }
  if (!audioLang) {
    if (/japanese/i.test(note)) audioLang = 'Japanese';
    else if (/english/i.test(note)) audioLang = 'English';
    else if (srvNum === 18 || srvNum === 22) audioLang = 'Japanese';
    else audioLang = (meta && meta.originalLanguage) || 'English';
  }
  const burnedFlag = /burned/i.test(note) || srvNum === 22 || srvNum === 23 ? 'Hardsub' : '';

  const headLine = `\u29c9 ${meta.title}${meta.year ? ` | ${meta.year} |` : ' |'}`;
  const epLine = meta.isSeries
    ? ` \u23e3 S${meta.season}E${meta.episode}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}`
    : '';
  const bingeBase = `cn|${String(meta.tmdbId)}::${meta.isSeries ? `S${meta.season}E${meta.episode}` : 'm'}`;
  const subTag = subtitles.length ? `${subtitles.length} Subtitles` : '';

  // Keep >= 480p variants (deduped per quality keeping highest bandwidth)
  const byQ = new Map();
  for (const v of variants) {
    if (v.q && v.q < 480 && variants.some((x) => x.q >= 480)) continue;
    const key = v.q || 0;
    const prev = byQ.get(key);
    if (!prev || v.bandwidth > prev.bandwidth) byQ.set(key, v);
  }
  const sortedVariants = [...byQ.values()].sort((a, b) => (b.q - a.q) || (b.bandwidth - a.bandwidth));

  const out = [];
  for (const v of sortedVariants) {
    const mbps = formatMbps(v.bandwidth);
    const codec = /avc1/i.test(v.codecs) ? 'H.264' : /hev1|hvc1/i.test(v.codecs) ? 'H.265' : 'HLS';
    const range = v.videoRange && v.videoRange !== 'SDR' ? v.videoRange : '';
    const metaBits = [audioLang, burnedFlag, mbps, range, codec, subTag].filter(Boolean);
    const srcLine = ` \u2318 Cno \u2317 ${metaBits.join(' \u00b7 ')} \u2022 ${srvLabel}`;
    const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');

    const needVmaster = hasSeparateAudio && Boolean(v.audioGroup);
    const tok = needVmaster
      ? signCnoToken({ u: masterUrl, px, ref: origin, k: 'vmaster', h: v.height, bw: v.bandwidth, q: v.q || 0 })
      : signCnoToken({ u: v.url, px, ref: origin, k: 'child', q: v.q || 0 });

    out.push({
      _src: 'Cno',
      _lxSrc: 'cn',
      _srv: srvLabel,
      _lang: audioLang,
      name: `\u25a5 ${v.q || 'Auto'} \u25a5`,
      quality: v.q ? String(v.q) : '',
      title: cardText,
      description: cardText,
      url: `${publicBaseUrl}/cn-play/cno-${v.q || 'auto'}.m3u8?t=${encodeURIComponent(tok)}`,
      subtitles,
      behaviorHints: { notWebReady: false, bingeGroup: bingeBase },
    });
  }

  if (!out.length) {
    const metaBits = [audioLang, burnedFlag, 'HLS', subTag].filter(Boolean);
    const srcLine = ` \u2318 Cno \u2317 ${metaBits.join(' \u00b7 ')} \u2022 ${srvLabel}`;
    const cardText = [headLine, epLine, srcLine].filter(Boolean).join('\n');
    const tok = signCnoToken({ u: masterUrl, px, ref: origin, k: 'master', q: 0 });
    out.push({
      _src: 'Cno',
      _lxSrc: 'cn',
      _srv: srvLabel,
      _lang: audioLang,
      name: '\u25a5 Auto \u25a5',
      quality: '',
      title: cardText,
      description: cardText,
      url: `${publicBaseUrl}/cn-play/cno-auto.m3u8?t=${encodeURIComponent(tok)}`,
      subtitles,
      behaviorHints: { notWebReady: false, bingeGroup: bingeBase },
    });
  }
  return out;
}

async function getCnoStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta) return [];
  if (!meta.tmdbId && meta._tmdbP) {
    await Promise.race([meta._tmdbP, new Promise((r) => setTimeout(r, Math.min(1800, Math.max(200, deadlineMs - Date.now() - 1200))))]);
  }
  if (!meta.tmdbId && meta._enrichP) {
    await Promise.race([meta._enrichP, new Promise((r) => setTimeout(r, Math.min(1200, Math.max(100, deadlineMs - Date.now() - 1200))))]);
  }
  if (!meta.tmdbId) return [];
  const kindPath = meta.isSeries
    ? `tv/${meta.tmdbId}/${meta.season}/${meta.episode}`
    : `movie/${meta.tmdbId}`;
  const cacheKey = `${publicBaseUrl}|${kindPath}`;
  const cached = _streamCache.get(cacheKey);
  if (cached && Date.now() - cached.at < STREAM_CACHE_TTL) {
    return cached.streams;
  }

  const origin = ORIGINS[0];
  const rem = () => Math.max(1000, deadlineMs - Date.now() - 120);

  const metaApiUrl = meta.isSeries
    ? `https://cno.to/api/tv/${meta.tmdbId}/episode/${meta.season}/${meta.episode}`
    : `https://cno.to/api/movie/${meta.tmdbId}`;
  const subsApiUrl = `${origin}/api/subs/list/${kindPath}`;

  const gateP = getGateToken(origin, false).catch(() => getGateToken(ORIGINS[1], false)).catch(() => null);
  const subsP = cnoPool.fetchViaPool(subsApiUrl, {
    headers: { Referer: `${origin}/`, Origin: origin, Accept: 'application/json' },
    timeoutMs: Math.min(3500, rem()),
  }, {
    hedges: 2,
    maxRetries: 4,
    validate: (r) => {
      if (!r || r.status !== 200 || !r.body) return false;
      const t = r.body.toString('utf8').trimStart();
      return t.startsWith('{') && t.includes('"files"');
    },
  }).then((r) => {
    try { return { files: JSON.parse(r.body.toString('utf8')).files || [], px: r.px }; } catch { return null; }
  }).catch(() => null);

  const metaSourcesP = cnoPool.fetchViaPool(metaApiUrl, {
    headers: { Referer: 'https://cno.to/', Origin: 'https://cno.to', Accept: 'application/json' },
    timeoutMs: Math.min(3000, rem()),
  }, {
    hedges: 2,
    maxRetries: 4,
    validate: (r) => {
      if (!r || r.status !== 200 || !r.body) return false;
      const t = r.body.toString('utf8').trimStart();
      return t.startsWith('{') && t.includes('"sources"');
    },
  }).then((r) => {
    try { return JSON.parse(r.body.toString('utf8')).sources || []; } catch { return []; }
  }).catch(() => []);

  const fetchedPlaylists = [];
  const fetchedNums = new Set();
  // When animation/anime, start probing [18, 19, 22, 23] immediately without waiting for gateP or metaSourcesP!
  const earlyAnimeP = meta.isAnimation
    ? Promise.all([18, 19, 22, 23].map(async (srvNum) => {
      const r = await fetchCnoServerPlaylist(origin, srvNum, kindPath, '', Math.min(5500, rem()), null).catch(() => null);
      if (r) { fetchedNums.add(srvNum); fetchedPlaylists.push({ srvNum, ...r }); }
    }))
    : Promise.resolve();

  const [gate, metaSources] = await Promise.all([gateP, metaSourcesP]);
  const gateToken = (gate && gate.token) || '';
  const gatePx = (gate && gate.px) || null;

  // Map server metadata from cno.to/api/... (e.g. Server 18 Japanese audio, Server 19 English dub, etc.)
  const srvMetaByNum = new Map();
  const discoveredServers = [];
  for (const s of metaSources || []) {
    if (!s || s.kind !== 'hls' || !s.url) continue;
    const m = /\/api\/s\/(\d+)\//.exec(s.url);
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n)) {
        srvMetaByNum.set(n, s);
        if (!discoveredServers.includes(n)) discoveredServers.push(n);
      }
    }
  }

  let serverList;
  if (discoveredServers.length) {
    serverList = discoveredServers.filter((n) => !fetchedNums.has(n));
    if (!serverList.includes(21) && !fetchedNums.has(21) && !meta.isAnimation) serverList.push(21);
  } else if (meta.isAnimation) {
    serverList = [];
  } else {
    serverList = [21];
  }

  const cnoWaitMs = Math.max(800, deadlineMs - Date.now() - 450);
  await Promise.race([
    Promise.all([
      earlyAnimeP,
      ...serverList.map(async (srvNum) => {
        fetchedNums.add(srvNum);
        const r = await fetchCnoServerPlaylist(origin, srvNum, kindPath, gateToken, Math.min(3800, rem()), gatePx).catch(() => null);
        if (r) fetchedPlaylists.push({ srvNum, ...r });
      }),
    ]),
    new Promise((r) => setTimeout(r, cnoWaitMs)),
  ]);

  // If non-animation title returned nothing on server 21 (e.g. anime unflagged in TMDB or fallback server), probe anime/alt servers
  if (!fetchedPlaylists.length && !meta.isAnimation) {
    const fbWaitMs = Math.max(600, deadlineMs - Date.now() - 450);
    await Promise.race([
      Promise.all([18, 19, 22, 23, 1, 2, 3].filter((n) => !fetchedNums.has(n)).map(async (srvNum) => {
        const r = await fetchCnoServerPlaylist(origin, srvNum, kindPath, gateToken, Math.min(3200, rem()), gatePx).catch(() => null);
        if (r) fetchedPlaylists.push({ srvNum, ...r });
      })),
      new Promise((r) => setTimeout(r, fbWaitMs)),
    ]);
  }

  if (!fetchedPlaylists.length) return [];

  const subsRes = await Promise.race([
    subsP,
    new Promise((r) => setTimeout(() => r(null), Math.max(120, deadlineMs - Date.now() - 250))),
  ]);
  const subsPx = (subsRes && subsRes.px) || fetchedPlaylists[0].res.px;
  const subtitles = subsRes && subsRes.files ? pickSubtitles(subsRes.files, origin, kindPath, subsPx, publicBaseUrl) : [];

  // Sort servers nicely: 21 first, then 18 (Japanese Sub), 19 (English Dub), 22, 23, others
  const srvOrder = { 21: 0, 18: 1, 19: 2, 22: 3, 23: 4 };
  fetchedPlaylists.sort((a, b) => (srvOrder[a.srvNum] ?? (10 + a.srvNum)) - (srvOrder[b.srvNum] ?? (10 + b.srvNum)));

  const streams = [];
  const seenCardKeys = new Set();
  for (const fp of fetchedPlaylists) {
    const masterText = fp.res.body.toString('utf8');
    trimMap(_m3u8Cache, 160);
    _m3u8Cache.set(fp.url, { at: Date.now(), text: masterText, finalUrl: fp.url, px: fp.res.px });

    const cards = cardsFromPlaylist({
      srvNum: fp.srvNum,
      srvMeta: srvMetaByNum.get(fp.srvNum) || null,
      masterText,
      masterUrl: fp.url,
      px: fp.res.px,
      origin,
      meta,
      subtitles,
      publicBaseUrl,
    });
    for (const c of cards) {
      const ck = `${c._srv || ''}|${c.quality || ''}|${c._lang || ''}|${c.title || ''}`;
      if (seenCardKeys.has(ck)) continue;
      seenCardKeys.add(ck);
      streams.push(c);
    }
  }

  streams.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));

  if (streams.length) {
    trimMap(_streamCache, 100);
    _streamCache.set(cacheKey, { at: Date.now(), streams });
  }
  return streams;
}

async function handleCnoPlay(req, res, urlObj, publicBaseUrl) {
  const t = urlObj.searchParams.get('t');
  const data = verifyCnoToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.ref || ORIGINS[0];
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
      const mHit = _m3u8Cache.get(data.u);
      let txt = '';
      let finalUrl = data.u;
      let usedPx = data.px;

      if (mHit && Date.now() - mHit.at < M3U8_CACHE_TTL) {
        txt = mHit.text;
        finalUrl = mHit.finalUrl || data.u;
        usedPx = mHit.px || data.px;
      } else {
        const m3u8Origin = /settlar\.io/i.test(data.u) ? 'https://cno.to' : ref;
        const up = await cnoPool.fetchViaPool(data.u, {
          headers: { Referer: `${m3u8Origin}/`, Origin: m3u8Origin, Accept: '*/*' },
          timeoutMs: 2800,
        }, {
          hedges: 3,
          maxRetries: 12,
          preferPx: data.px,
          validate: (r) => r && r.status === 200 && r.body && r.body.toString('utf8').includes('#EXTM3U'),
        });
        txt = up.body.toString('utf8');
        finalUrl = up.finalUrl || data.u;
        usedPx = up.px;
        trimMap(_m3u8Cache, 160);
        _m3u8Cache.set(data.u, { at: Date.now(), text: txt, finalUrl, px: usedPx });
      }
      const m3u8Ref = /settlar\.io/i.test(finalUrl) ? 'https://cno.to' : ref;
      const playlistText = data.k === 'vmaster'
        ? buildSingleVariantMaster(txt, data.h || 0, data.bw || 0)
        : txt;
      if (/#EXTINF:|#EXT-X-MAP:/i.test(playlistText)) {
        warmPlaylistHead(playlistText, finalUrl, usedPx, m3u8Ref);
      }
      const rewritten = rewriteCnoM3u8(playlistText, finalUrl, usedPx, m3u8Ref, publicBaseUrl);
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl; charset=utf-8',
        'Access-Control-Allow-Origin': '*',
        'Cache-Control': 'no-store',
      });
      return res.end(rewritten);
    } catch (e) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
      return res.end(e.message || 'cno playlist error');
    }
  }

  const segOrigin = /settlar\.io/i.test(data.u) ? 'https://cno.to' : ref;
  const nextMeta = _playlistNext.get(data.u);
  if (nextMeta && nextMeta.next && nextMeta.next.length) {
    for (const nu of nextMeta.next) prefetchSegment(nu, data.px, nextMeta.ref || segOrigin);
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

  let candidates = cnoPool.getFastNodesForHost(data.u, 36, data.px);
  if (!candidates.length) {
    await cnoPool.waitForGood(2500);
    candidates = cnoPool.getFastNodesForHost(data.u, 32, data.px);
  }

  if (req.method !== 'HEAD' && !hasBoundedRange) {
    const bufCtrl = new AbortController();
    const bufTimer = setTimeout(() => bufCtrl.abort(), 8200);
    try {
      const fetched = await cnoPool.raceFetchBuffer(candidates.slice(0, 12), data.u, {
        referer: `${segOrigin}/`,
        origin: segOrigin,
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
    await cnoPool.racePipeFollow(candidates, data.u, pipeHdrs, res, 4, {
      referer: `${segOrigin}/`,
      origin: segOrigin,
      fixImageContentType: 'video/mp4',
      waveSize: 4,
      connectTimeoutMs: 2400,
      headerTimeoutMs: 2800,
    });
    return;
  } catch (e) {
    console.error('[cno play err]', e && e.message);
    if (!res.headersSent) {
      res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    }
    if (!res.writableEnded) res.end((e && e.message) || 'cno segment error');
  }
}

async function handleCnoSub(req, res, urlObj) {
  const t = urlObj.searchParams.get('t');
  const data = verifyCnoToken(t);
  if (!data || !data.u) {
    res.writeHead(400, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('invalid token');
  }
  const ref = data.ref || ORIGINS[0];
  const urls = [data.u, ...(Array.isArray(data.fb) ? data.fb : [])];
  try {
    const fetchOneSub = async (subUrl) => {
      const r = await cnoPool.fetchViaPool(subUrl, {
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
    res.writeHead(404, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end('subtitle not found');
  } catch (e) {
    res.writeHead(502, { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*' });
    return res.end(e.message || 'cno sub error');
  }
}

module.exports = {
  getCnoStreams,
  handleCnoPlay,
  handleCnoSub,
  evalPassTxt,
  parseMasterVariants,
  buildSingleVariantMaster,
  rewriteCnoM3u8,
  cardsFromPlaylist,
};
