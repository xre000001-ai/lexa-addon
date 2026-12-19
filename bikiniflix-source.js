'use strict';
/* bikiniflix-source.js — BikiniFlix (https://bikiniflix.xyz / https://media.bikiniflix.xyz)
 * Supports:
 *  - Server 1 (/source1/{movie|tv}/{tmdb}?format=png&title=...&year=...&imdb=...) + external VTT/SRT/ASS captions
 *  - Server 4 Multi-Audio (/source4/{movie|tv}/{tmdb})
 *  - Transparent png-xor-a5 decoding (PNG IEND header skip + XOR 0xA5) via /bk-play/ proxy
 *  - Full fMP4 (#EXT-X-MAP init + media) Content-Type detection, byte-Range 206 support, SRT/ASS->WebVTT normalization, and 1st-tap retry
 */

const crypto = require('node:crypto');

const MEDIA_BASE = (process.env.BIKINIFLIX_MEDIA_BASE || 'https://media.bikiniflix.xyz').replace(/\/+$/, '');
const REF = 'https://bikiniflix.xyz/';
const ORIGIN = 'https://bikiniflix.xyz';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(process.env.LEXA_SECRET || 'lexa-bikiniflix-secret-v1')
  .digest();

const LANG_MAP = {
  en: 'eng', eng: 'eng', english: 'eng',
  hi: 'hin', hin: 'hin', hindi: 'hin',
  bn: 'ben', ben: 'ben', bengali: 'ben', bangla: 'ben',
  es: 'spa', spa: 'spa', spanish: 'spa',
  fr: 'fra', fra: 'fra', french: 'fra',
  de: 'deu', deu: 'deu', german: 'deu',
  it: 'ita', ita: 'ita', italian: 'ita',
  pt: 'por', por: 'por', portuguese: 'por',
  ja: 'jpn', jpn: 'jpn', japanese: 'jpn',
  ko: 'kor', kor: 'kor', korean: 'kor',
  zh: 'zho', zho: 'zho', chinese: 'zho',
  ar: 'ara', ara: 'ara', arabic: 'ara',
  ru: 'rus', rus: 'rus', russian: 'rus',
  tr: 'tur', tur: 'tur', turkish: 'tur',
  ta: 'tam', tam: 'tam', tamil: 'tam',
  te: 'tel', tel: 'tel', telugu: 'tel',
  id: 'ind', ind: 'ind', indonesian: 'ind',
};

const _cache = new Map();
const CACHE_TTL = 4 * 60 * 1000;

function trimMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function signBkToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 16);
  return `${data}.${sig}`;
}

function verifyBkToken(token) {
  if (!token || typeof token !== 'string') return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const data = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const exp = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 16);
  if (sig.length !== exp.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(exp))) return null;
  try {
    return JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function decodePngXorA5(inputBuf) {
  const f = inputBuf instanceof Uint8Array ? inputBuf : new Uint8Array(inputBuf);
  if (f.length >= 7 && f[0] === 0x23 && f[1] === 0x45 && f[2] === 0x58 && f[3] === 0x54 && f[4] === 0x4d && f[5] === 0x33 && f[6] === 0x55) {
    return Buffer.from(f);
  }
  if (f.length >= 6 && f[0] === 0x57 && f[1] === 0x45 && f[2] === 0x42 && f[3] === 0x56 && f[4] === 0x54 && f[5] === 0x54) {
    return Buffer.from(f);
  }
  let a = 0;
  if (f.length >= 8 && f[0] === 137 && f[1] === 80 && f[2] === 78 && f[3] === 71) {
    if (f.length >= 2963) {
      a = 2963;
    } else {
      let g = 8;
      while (g + 12 <= f.length) {
        const w = (f[g] << 24) | (f[g + 1] << 16) | (f[g + 2] << 8) | f[g + 3];
        if (w < 0 || w > f.length - g - 12) break;
        const isEnd = f[g + 4] === 73 && f[g + 5] === 69 && f[g + 6] === 78 && f[g + 7] === 68;
        g += w + 12;
        if (isEnd) { a = g; break; }
      }
    }
  } else {
    return Buffer.from(f);
  }
  if (f.length <= a) return Buffer.alloc(0);
  const out = Buffer.allocUnsafe(f.length - a);
  for (let i = 0; i < out.length; i++) out[i] = f[a + i] ^ 0xa5;
  return out;
}

function detectSegmentContentType(buf, urlHint = '') {
  if (buf && buf.length >= 8) {
    if (buf[0] === 0x47) return 'video/mp2t';
    const box = buf.slice(4, 8).toString('ascii');
    if (box === 'ftyp' || box === 'moof' || box === 'styp' || box === 'sidx' || box === 'free' || box === 'mdat') {
      return 'video/mp4';
    }
  }
  if (/\.(?:mp4|m4s|m4a|m4v|cmf[va]?)(?:$|[?#])/i.test(String(urlHint || ''))) return 'video/mp4';
  return 'video/mp2t';
}

function assTimeToVtt(t) {
  const m = /^(\d+):(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(String(t || '').trim());
  if (!m) return '';
  const hh = String(Number(m[1])).padStart(2, '0');
  const mm = String(Number(m[2])).padStart(2, '0');
  const ss = String(Number(m[3])).padStart(2, '0');
  const cs = m[4].length === 2 ? `${m[4]}0` : m[4].padEnd(3, '0').slice(0, 3);
  return `${hh}:${mm}:${ss}.${cs}`;
}

function normalizeBkSubToVtt(raw) {
  const s = String(raw || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
  if (!s) return 'WEBVTT\n\n';
  if (/^WEBVTT\b/i.test(s)) return `${s}\n`;

  // ASS / SSA subtitle -> WebVTT
  if (/\[Script Info\]/i.test(s) || /^Dialogue:/im.test(s)) {
    const cues = [];
    for (const line of s.split('\n')) {
      if (!/^Dialogue:\s*/i.test(line)) continue;
      const body = line.replace(/^Dialogue:\s*/i, '');
      const parts = body.split(',');
      if (parts.length < 10) continue;
      const start = assTimeToVtt(parts[1]);
      const end = assTimeToVtt(parts[2]);
      const txt = parts.slice(9).join(',')
        .replace(/\{[^}]*\}/g, '')
        .replace(/\\[Nn]/g, '\n')
        .replace(/\\h/g, ' ')
        .trim();
      if (start && end && txt) cues.push(`${start} --> ${end}\n${txt}`);
    }
    return `WEBVTT\n\n${cues.join('\n\n')}\n`;
  }

  // SRT -> WebVTT
  const vttBody = s
    .replace(/(^|\n)\d+\s*\n(?=\d{1,2}:\d{2}:\d{2}[.,]\d{1,3}\s*-->)/g, '$1')
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2');
  return `WEBVTT\n\n${vttBody}\n`;
}

function parseMasterInfo(m3u8Text) {
  let maxQ = 0;
  const audios = [];
  for (const m of String(m3u8Text || '').matchAll(/RESOLUTION=\d+x(\d+)/gi)) {
    const h = Number(m[1]);
    if (h > maxQ) maxQ = h;
  }
  for (const m of String(m3u8Text || '').matchAll(/#EXT-X-MEDIA:[^\n]*TYPE=AUDIO[^\n]*NAME="([^"]+)"/gi)) {
    for (const part of m[1].split(',')) {
      const clean = part.trim();
      if (clean && !audios.includes(clean)) audios.push(clean);
    }
  }
  return { maxQ, audios };
}

function rewriteBkM3u8(text, baseUrl, publicBaseUrl, encodedMode = 'none') {
  const lines = String(text || '').split(/\r?\n/);
  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  const isMedia = String(text || '').includes('#EXTINF:') || String(text || '').includes('#EXT-X-MAP:');
  return lines.map((raw) => {
    const l = raw.trim();
    if (!l) return '';
    if (l.startsWith('#')) {
      return l.replace(/URI="([^"]+)"/gi, (_, uri) => {
        let abs = uri;
        try { abs = new URL(uri, baseUrl).href; } catch {}
        const isPl = /\.m3u8(?:$|[?#])/i.test(abs) || (/TYPE=(?:AUDIO|SUBTITLES)/i.test(l) && !/\.mp4|\.m4s|\.ts/i.test(abs));
        const isMp4 = !isPl && (/EXT-X-MAP/i.test(l) || /\.(?:mp4|m4s|m4a)(?:$|[?#])/i.test(abs));
        const ext = isPl ? 'pl.m3u8' : (isMp4 ? 'seg.mp4' : 'seg.ts');
        const tok = signBkToken({ u: abs, k: isPl ? 'pl' : 'seg', e: encodedMode });
        return `URI="${base}/bk-play/${ext}?t=${encodeURIComponent(tok)}"`;
      });
    }
    let abs = l;
    try { abs = new URL(l, baseUrl).href; } catch {}
    const isPl = !isMedia || /\.m3u8(?:$|[?#])/i.test(abs);
    const isMp4 = !isPl && /\.(?:mp4|m4s|m4a)(?:$|[?#])/i.test(abs);
    const ext = isPl ? 'pl.m3u8' : (isMp4 ? 'seg.mp4' : 'seg.ts');
    const tok = signBkToken({ u: abs, k: isPl ? 'pl' : 'seg', e: encodedMode });
    return `${base}/bk-play/${ext}?t=${encodeURIComponent(tok)}`;
  }).filter(Boolean).join('\n') + '\n';
}

function mapSubLang(raw) {
  const s = String(raw || '').trim().toLowerCase();
  const base = s.split(/[\s_-]+/)[0];
  return LANG_MAP[s] || LANG_MAP[base] || (base.length === 3 ? base : 'eng');
}

async function fetchSourceEndpoint(url, timeoutMs) {
  const t0 = Date.now();
  const budget = Math.max(2000, Number(timeoutMs) || 4800);
  const once = async (ms) => {
    const res = await fetch(url, {
      headers: { 'User-Agent': UA, Origin: ORIGIN, Referer: REF, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.max(1400, ms)),
    });
    if (!res.ok) throw new Error(`bk-http-${res.status}`);
    return res.json();
  };
  try {
    return await once(Math.min(budget, 3200));
  } catch (err) {
    const rem = budget - (Date.now() - t0);
    if (rem >= 1600) {
      await new Promise((r) => setTimeout(r, 120));
      return once(rem - 120);
    }
    throw err;
  }
}

async function fetchMediaText(absUrl, encodedMode, timeoutMs) {
  const res = await fetch(absUrl, {
    headers: { 'User-Agent': UA, Origin: ORIGIN, Referer: REF },
    signal: AbortSignal.timeout(Math.max(1500, timeoutMs)),
  });
  if (!res.ok) throw new Error(`bk-media-${res.status}`);
  const ab = await res.arrayBuffer();
  const buf = encodedMode === 'png-xor-a5' ? decodePngXorA5(new Uint8Array(ab)) : Buffer.from(ab);
  return buf.toString('utf8');
}

async function getBikiniFlixStreams(meta, publicBaseUrl, deadlineMs) {
  if (!meta || !meta.tmdbId) return [];
  const t0 = Date.now();
  const rem = () => Math.max(1000, (deadlineMs || (t0 + 9500)) - Date.now() - 120);
  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  const isTv = Boolean(meta.isSeries);
  const ck = `${base}|${meta.tmdbId}|${isTv ? `${meta.season}:${meta.episode}` : 'mv'}`;
  const hit = _cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.streams;

  const epSuffix = isTv ? `/${meta.season || 1}/${meta.episode || 1}` : '';
  const typePath = isTv ? 'tv' : 'movie';

  const u1 = new URL(`/${'source1'}/${typePath}/${meta.tmdbId}${epSuffix}`, MEDIA_BASE);
  u1.searchParams.set('format', 'png');
  u1.searchParams.set('title', meta.title || '');
  if (meta.year) u1.searchParams.set('year', String(meta.year));
  if (meta.imdbId) u1.searchParams.set('imdb', meta.imdbId);

  const u4 = new URL(`/${'source4'}/${typePath}/${meta.tmdbId}${epSuffix}`, MEDIA_BASE);

  const jobs = [
    { id: 'bikini1', label: 'Bikini 1', url: u1.href },
    { id: 'bikini4', label: 'Bikini 4 Multi', url: u4.href },
  ];

  const settled = await Promise.allSettled(jobs.map(async (job) => {
    const json = await fetchSourceEndpoint(job.url, Math.min(5400, rem()));
    if (!json || typeof json.url !== 'string' || !json.url.startsWith('/asset/')) return null;
    const encMode = json.encoded === 'png-xor-a5' ? 'png-xor-a5' : 'none';
    const masterUrl = new URL(json.url, MEDIA_BASE).href;
    const m3uTxt = await fetchMediaText(masterUrl, encMode, Math.min(3500, rem()));
    if (!m3uTxt.includes('#EXTM3U')) return null;

    const { maxQ, audios } = parseMasterInfo(m3uTxt);
    const qHint = /(\d{3,4})p?/i.exec(String(json.quality || ''));
    const qNum = maxQ >= 360 ? maxQ : (qHint ? Number(qHint[1]) : 1080);
    const qBadge = qNum >= 360 ? String(qNum) : 'Auto';

    const langStr = audios.length > 2
      ? 'Multi Audio'
      : (audios.length === 2 ? 'Dual Audio' : (audios[0] || meta.originalLanguage || 'English'));

    const subtitles = Array.isArray(json.captions)
      ? json.captions
          .filter((c) => c && typeof c.url === 'string' && c.url.startsWith('/asset/'))
          .slice(0, 30)
          .map((c, idx) => {
            const subUrl = new URL(c.url, MEDIA_BASE).href;
            const tok = signBkToken({ u: subUrl, k: 'sub', e: encMode });
            return {
              id: `bk-sub-${idx}`,
              lang: mapSubLang(c.language || c.label),
              url: base ? `${base}/bk-sub?t=${encodeURIComponent(tok)}` : subUrl,
            };
          })
      : [];

    const playTok = signBkToken({ u: masterUrl, k: 'pl', e: encMode });
    const playUrl = base ? `${base}/bk-play/master.m3u8?t=${encodeURIComponent(playTok)}` : masterUrl;

    const yr = meta.year ? ` | ${meta.year} |` : '';
    const epLine = isTv ? ` \u23e3 S${meta.season || 1}E${meta.episode || 1}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}\n` : '';
    const title = `\u29c9 ${meta.title || 'BikiniFlix'}${yr}\n${epLine} \u2318 BikiniFlix \u2317 ${langStr} \u00b7 HLS \u2022 ${job.label}`;

    const card = {
      name: `\u25a5 ${qBadge} \u25a5`,
      title,
      description: title,
      url: playUrl,
      _src: 'BikiniFlix',
      _lxSrc: 'bk',
      _srv: job.label,
      _lang: audios.join(' / ') || langStr,
      _q: qNum >= 360 ? String(qNum) : '',
      quality: qNum >= 360 ? String(qNum) : '',
      behaviorHints: {
        notWebReady: false,
        isBingeable: true,
        bingeGroup: `bk|${job.id}|${qBadge}`,
        filename: 'bikiniflix.m3u8',
      },
    };
    if (subtitles.length) card.subtitles = subtitles;
    return card;
  }));

  const out = settled.map((r) => (r.status === 'fulfilled' ? r.value : null)).filter(Boolean);
  out.sort((a, b) => (Number(b._q) || 0) - (Number(a._q) || 0));
  if (out.length) {
    trimMap(_cache, 180);
    _cache.set(ck, { at: Date.now(), streams: out });
  }
  return out;
}

module.exports = {
  MEDIA_BASE,
  ORIGIN,
  REF,
  UA,
  decodePngXorA5,
  detectSegmentContentType,
  normalizeBkSubToVtt,
  parseMasterInfo,
  signBkToken,
  verifyBkToken,
  rewriteBkM3u8,
  getBikiniFlixStreams,
};
