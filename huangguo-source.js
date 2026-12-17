'use strict';

const crypto = require('node:crypto');
const { webcrypto } = crypto;
const subtle = webcrypto.subtle;

const BASE_URL = (process.env.HUANGGUO_BASE || 'https://huangguoai.com').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const IMG_KEY = Buffer.from('f5d965df75336270', 'utf8');
const IMG_IV = Buffer.from('97b60394abc2fbe1', 'utf8');

const BASE_CATEGORIES = [
  { name: 'Latest', path: '/en/newest/' },
  { name: 'Recommended', path: '/en/recommend/' },
  { name: 'Hot Rankings', path: '/en/ranks/hot/' },
  { name: 'Recommended Rankings', path: '/en/ranks/recommend/' },
  { name: 'Rising Rankings', path: '/en/ranks/potential/' },
  { name: 'HuangguoAI Originals', path: '/en/original/' },
  { name: 'AI Short Dramas', path: '/en/ai-duanju/' },
  { name: 'AI Anime Dramas', path: '/en/ai-manju/' },
  { name: 'Urban', path: '/en/tag/dushi/' },
  { name: 'Modern', path: '/en/tag/xiandai/' },
  { name: 'Harem', path: '/en/tag/hougong/' },
  { name: 'Fantasy', path: '/en/tag/qihuan/' },
  { name: 'Ancient Style', path: '/en/tag/gufeng/' },
  { name: 'Campus', path: '/en/tag/xiaoyuan/' },
  { name: 'System', path: '/en/tag/xitong/' },
  { name: 'Mature Woman', path: '/en/tag/shunv/' },
  { name: 'Dominant Male Lead', path: '/en/tag/dananzhu/' },
  { name: 'Strong Female Lead', path: '/en/tag/danvzhu/' },
  { name: 'Sweet Pampering', path: '/en/tag/tianchong/' },
  { name: 'Workplace', path: '/en/tag/zhichang/' },
  { name: 'Counterattack', path: '/en/tag/nixi/' },
  { name: 'Mind-Bending Plots', path: '/en/tag/naodong/' },
  { name: 'Superpowers', path: '/en/tag/chaonengli/' },
  { name: 'NTR', path: '/en/tag/ntr/' },
  { name: 'Cuckold', path: '/en/tag/lvmao/' },
  { name: 'Classmate', path: '/en/tag/tongxue/' },
];

let _dynamicCategories = BASE_CATEGORIES.slice();
let _discoverAt = 0;
let _discoverFlight = null;

const LANG_MAP = {
  en: 'eng', eng: 'eng',
  zh: 'zho', 'zh-hans': 'zho', 'zh-hant': 'zho', zho: 'zho',
  ja: 'jpn', jpn: 'jpn',
  ko: 'kor', kor: 'kor',
  es: 'spa', spa: 'spa',
  id: 'ind', ind: 'ind',
  ru: 'rus', rus: 'rus',
  ar: 'ara', ara: 'ara',
  fr: 'fra', fra: 'fra',
  pt: 'por', por: 'por',
  vi: 'vie', vie: 'vie',
  th: 'tha', tha: 'tha',
  de: 'deu', deu: 'deu',
  it: 'ita', ita: 'ita',
  tr: 'tur', tur: 'tur',
  hi: 'hin', hin: 'hin',
  bn: 'ben', ben: 'ben',
};

const CAT_TTL = 10 * 60 * 1000;
const DISCOVER_TTL = 30 * 60 * 1000;
const META_TTL = 30 * 60 * 1000;
const PB_TTL = 15 * 60 * 1000;
const _catCache = new Map();
const _metaCache = new Map();
const _pbCache = new Map();
const _inflight = new Map();

function trimMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function decodeHtml(s) {
  return String(s || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ');
}

function stripTags(s) {
  return decodeHtml(String(s || '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
}

function absUrl(raw) {
  const s = decodeHtml(String(raw || '').trim());
  if (!s || /^data:/i.test(s) || /cover-placeholder/i.test(s)) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return `${BASE_URL}${s.startsWith('/') ? '' : '/'}${s}`;
}

function imgProxyUrl(rawUrl, origin) {
  const u = absUrl(rawUrl);
  if (!u) return '';
  const tok = Buffer.from(u, 'utf8').toString('base64url');
  const base = origin ? String(origin).replace(/\/+$/, '') : '';
  return `${base}/hg/img/${tok}.jpg`;
}

function encTok(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url');
}

function decTok(tok) {
  try {
    return JSON.parse(Buffer.from(String(tok || ''), 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

function dedupe(key, fn) {
  if (_inflight.has(key)) return _inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}

async function fetchHtml(pathOrUrl, timeoutMs = 10000) {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${BASE_URL}${pathOrUrl}`;
  const t0 = Date.now();
  const budget = Math.max(2500, timeoutMs || 10000);
  const run = async (ms) => {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${BASE_URL}/en/`,
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(2000, ms)),
    });
    if (!res.ok) throw new Error(`hg-http-${res.status}`);
    return res.text();
  };
  try {
    return await run(Math.min(budget, 5500));
  } catch (err) {
    const rem = budget - (Date.now() - t0);
    if (rem >= 2200) return await run(rem);
    throw err;
  }
}

function extractCategoriesFromHtml(html) {
  const out = [];
  const seenPath = new Set();
  const add = (path, label) => {
    const p = String(path || '').trim();
    const l = stripTags(label);
    if (!p || !l || l.length > 72 || /^(?:more|view all|all|topics)$/i.test(l)) return;
    if (/\/page\/\d+/i.test(p)) return;
    if (seenPath.has(p)) return;
    seenPath.add(p);
    out.push({ name: l, path: p });
  };

  // Sections & tags discovered from live HTML
  const linkRe = /<a\b[^>]*href="(\/en\/(?:original|ai-duanju|ai-manju|ranks\/hot|recommend|tag\/[a-z0-9_-]+)\/)"[^>]*>([\s\S]{0,400}?)<\/a>/gi;
  let m;
  while ((m = linkRe.exec(String(html || ''))) !== null) {
    const href = m[1];
    let inner = m[2];
    const titleM = /class="[^"]*(?:title|name|label)[^"]*"[^>]*>([\s\S]*?)<\//i.exec(inner);
    if (titleM) inner = titleM[1];
    else inner = inner.replace(/<span[^>]*class="[^"]*(?:count|num|heat|badge)[^"]*"[^>]*>[\s\S]*?<\/span>/gi, ' ');
    add(href, inner);
  }

  // Topics (<a class="hg-topic-card" href="/en/topics/<slug>/"> ... <h2 class="hg-topic-card__title">... )
  const topicRe = /<a\b[^>]*href="(\/en\/topics\/[a-z0-9_-]+\/)"[^>]*>([\s\S]{0,1800}?)<\/a>/gi;
  while ((m = topicRe.exec(String(html || ''))) !== null) {
    const href = m[1];
    const inner = m[2];
    const tM = /class="[^"]*title[^"]*"[^>]*>([\s\S]*?)<\//i.exec(inner)
      || /<h[1-6][^>]*>([\s\S]*?)<\/h[1-6]>/i.exec(inner)
      || /\balt="([^"]+)"/i.exec(inner);
    if (tM && tM[1]) add(href, tM[1]);
  }
  return out;
}

async function discoverCategories(force = false) {
  const now = Date.now();
  if (!force && _discoverAt && now - _discoverAt < DISCOVER_TTL) return _dynamicCategories;
  if (_discoverFlight) return _discoverFlight;
  _discoverFlight = (async () => {
    try {
      const pages = await Promise.allSettled([
        fetchHtml('/en/', 6000),
        fetchHtml('/en/topics/', 6000),
        fetchHtml('/en/tag/dushi/', 6000),
      ]);
      const merged = [];
      const seenPath = new Set();
      const seenName = new Set();
      const push = (cat) => {
        if (!cat || !cat.path || !cat.name) return;
        const pNorm = cat.path.toLowerCase();
        const nNorm = cat.name.toLowerCase();
        if (seenPath.has(pNorm) || seenName.has(nNorm)) return;
        seenPath.add(pNorm);
        seenName.add(nNorm);
        merged.push({ name: cat.name, path: cat.path });
      };
      for (const c of BASE_CATEGORIES) push(c);
      for (const r of pages) {
        if (r.status !== 'fulfilled' || !r.value) continue;
        for (const c of extractCategoriesFromHtml(r.value)) push(c);
      }
      if (merged.length >= BASE_CATEGORIES.length) {
        _dynamicCategories = merged.slice(0, 80);
        _discoverAt = Date.now();
      }
    } catch {
      _discoverAt = Date.now() - DISCOVER_TTL + 120000;
    }
    return _dynamicCategories;
  })().finally(() => { _discoverFlight = null; });
  return _discoverFlight;
}

function getCategories() {
  return _dynamicCategories;
}

function parseDramaCards(html, origin) {
  const out = [];
  const seen = new Set();
  const raw = String(html || '');
  const mainIdx = raw.search(/<main\b/i);
  const s = mainIdx >= 0 ? raw.slice(mainIdx) : raw;

  // 1) Standard drama cards (<div class="hg-drama-card" ...>)
  const parts = s.split(/<div\b[^>]*class="hg-drama-card(?:\s+[^"]*)?"([^>]*)>/i);
  for (let i = 1; i < parts.length; i += 2) {
    const attrs = parts[i] || '';
    const chunk = (parts[i + 1] || '').slice(0, 3600);
    const idM = /data-track-item-id="(\d+)"/i.exec(attrs) || /href="\/en\/video\/(\d+)\/"/i.exec(chunk);
    if (!idM) continue;
    const id = idM[1];
    if (seen.has(id)) continue;

    const attrTitleM = /data-track-item-name="([^"]+)"/i.exec(attrs);
    const titleM = /<(?:div|h[1-6])\s+class="hg-drama-card__title"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
      || /class="hg-drama-card__cover-link"[\s\S]{0,600}?\balt="([^"]+)"/i.exec(chunk);
    const title = stripTags((titleM && titleM[1]) || (attrTitleM && attrTitleM[1]) || '');
    if (!title) continue;

    const imgM = /data-src="([^"]+)"/i.exec(chunk)
      || /data-fallback-src="([^"]+)"/i.exec(chunk)
      || /<img[^>]+src="([^"]*pic\.[^"]+)"/i.exec(chunk);
    const rawPoster = imgM ? absUrl(imgM[1]) : '';
    const poster = rawPoster ? imgProxyUrl(rawPoster, origin) : undefined;

    const epM = /<span\s+class="hg-drama-card__episode"[^>]*>([\s\S]*?)<\/span>/i.exec(chunk);
    const scoreM = /<span\s+class="hg-drama-card__score"[^>]*>([\s\S]*?)<\/span>/i.exec(chunk);
    const tags = [...chunk.matchAll(/<a[^>]+class="hg-tag"[^>]*>([\s\S]*?)<\/a>/gi)]
      .map((tm) => stripTags(tm[1]))
      .filter(Boolean);

    const epText = stripTags(epM ? epM[1] : '');
    const scoreText = stripTags(scoreM ? scoreM[1] : '');
    seen.add(id);
    out.push({
      id: `hg:${id}`,
      type: 'series',
      name: title,
      poster,
      background: poster,
      posterShape: 'poster',
      genres: tags.length ? tags : undefined,
      imdbRating: /^\d+(?:\.\d+)?$/.test(scoreText) ? scoreText : undefined,
      releaseInfo: epText || undefined,
      description: [scoreText ? `Score ${scoreText}` : '', epText, tags.join(' · ')].filter(Boolean).join(' • ') || undefined,
    });
  }

  // 2) Ranking cards (<div class="hg-rank-item" ...> — 100 items on /en/ranks/*)
  const rParts = s.split(/<div\b[^>]*class="hg-rank-item(?:\s+[^"]*)?"([^>]*)>/i);
  for (let i = 1; i < rParts.length; i += 2) {
    const chunk = (rParts[i + 1] || '').slice(0, 4200);
    const idM = /href="\/en\/video\/(\d+)\/"/i.exec(chunk);
    if (!idM) continue;
    const id = idM[1];
    if (seen.has(id)) continue;

    const titleM = /<(?:div|h[1-6]|a)\s+class="hg-rank-item__title"[^>]*>[\s\S]*?(?:<a[^>]*>([\s\S]*?)<\/a>|([\s\S]*?))<\//i.exec(chunk)
      || /class="hg-rank-item__cover"[\s\S]{0,600}?\balt="([^"]+)"/i.exec(chunk);
    const title = stripTags((titleM && (titleM[1] || titleM[2])) || '');
    if (!title) continue;

    const imgM = /data-src="([^"]+)"/i.exec(chunk)
      || /data-fallback-src="([^"]+)"/i.exec(chunk)
      || /<img[^>]+src="([^"]*pic\.[^"]+)"/i.exec(chunk);
    const rawPoster = imgM ? absUrl(imgM[1]) : '';
    const poster = rawPoster ? imgProxyUrl(rawPoster, origin) : undefined;

    const epM = /<span\s+class="hg-rank-item__ep"[^>]*>([\s\S]*?)<\/span>/i.exec(chunk);
    const scoreM = /<span\s+class="hg-rank-item__score"[^>]*>([\s\S]*?)<\/span>/i.exec(chunk);
    const tags = [...chunk.matchAll(/<a[^>]+class="hg-tag"[^>]*>([\s\S]*?)<\/a>/gi)]
      .map((tm) => stripTags(tm[1]))
      .filter(Boolean);

    const epText = stripTags(epM ? epM[1] : '');
    const scoreText = stripTags(scoreM ? scoreM[1] : '').replace(/[^\d.]/g, '');
    seen.add(id);
    out.push({
      id: `hg:${id}`,
      type: 'series',
      name: title,
      poster,
      background: poster,
      posterShape: 'poster',
      genres: tags.length ? tags : undefined,
      imdbRating: /^\d+(?:\.\d+)?$/.test(scoreText) ? scoreText : undefined,
      releaseInfo: epText || undefined,
      description: [scoreText ? `Score ${scoreText}` : '', epText, tags.join(' · ')].filter(Boolean).join(' • ') || undefined,
    });
  }

  return out;
}

function buildPageUrl(basePath, page) {
  const clean = basePath.endsWith('/') ? basePath : `${basePath}/`;
  if (page <= 1) return clean;
  if (/^\/en\/search\/video\//i.test(clean)) return `${clean}page/${page}/`;
  const sep = clean.includes('?') ? '&' : '?';
  return `${clean}${sep}page=${page}`;
}

async function getCatalog(genre, search, skip = 0, timeoutMs = 10000, origin = '') {
  await discoverCategories(false).catch(() => {});
  const q = String(search || '').trim();
  const g = String(genre || '').trim();

  let basePath;
  if (q) {
    basePath = `/en/search/video/${encodeURIComponent(q)}/`;
  } else {
    const cat = _dynamicCategories.find((c) => c.name.toLowerCase() === g.toLowerCase()) || _dynamicCategories[0];
    basePath = cat.path;
  }

  const isPaged = true;
  const blockIdx = Math.floor(Math.max(0, Number(skip) || 0) / (isPaged ? 48 : 24)) + 1;

  if (!isPaged) {
    if (blockIdx > 1) return [];
    const ck = `${basePath}|${origin}`;
    const hit = _catCache.get(ck);
    if (hit && Date.now() - hit.at < CAT_TTL) return hit.items;
    return dedupe(`cat:${ck}`, async () => {
      const html = await fetchHtml(basePath, timeoutMs);
      const items = parseDramaCards(html, origin);
      if (items.length) {
        trimMap(_catCache, 160);
        _catCache.set(ck, { at: Date.now(), items });
      }
      return items;
    });
  }

  const p1 = (blockIdx - 1) * 2 + 1;
  const p2 = p1 + 1;
  const u1 = buildPageUrl(basePath, p1);
  const u2 = buildPageUrl(basePath, p2);
  const ck = `${u1}+${u2}|${origin}`;
  const hit = _catCache.get(ck);
  if (hit && Date.now() - hit.at < CAT_TTL) return hit.items;

  return dedupe(`cat:${ck}`, async () => {
    const [h1Res, h2Res] = await Promise.allSettled([
      fetchHtml(u1, timeoutMs),
      fetchHtml(u2, timeoutMs),
    ]);
    if (h1Res.status !== 'fulfilled') {
      if (p1 > 1) return [];
      throw h1Res.reason;
    }
    const items = [];
    const seen = new Set();
    for (const h of [h1Res.value, h2Res.status === 'fulfilled' ? h2Res.value : '']) {
      if (!h) continue;
      for (const it of parseDramaCards(h, origin)) {
        if (!seen.has(it.id)) {
          seen.add(it.id);
          items.push(it);
        }
      }
    }
    if (items.length) {
      trimMap(_catCache, 160);
      _catCache.set(ck, { at: Date.now(), items });
    }
    return items;
  });
}

function extractInitialData(html) {
  const m = /id="videoInitialData"[^>]*>([\s\S]*?)<\/script>/i.exec(String(html || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}

async function fetchPublicVideoJson(id, timeoutMs = 6000) {
  try {
    const res = await fetch(`${BASE_URL}/api/videos/${encodeURIComponent(id)}`, {
      headers: {
        'User-Agent': UA,
        Accept: 'application/json',
        Referer: `${BASE_URL}/en/video/${id}/`,
      },
      signal: AbortSignal.timeout(Math.max(2000, timeoutMs)),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return (j && j.status === 1 && j.data) ? j.data : null;
  } catch {
    return null;
  }
}

async function getMeta(rawId, timeoutMs = 8000, origin = '') {
  const id = String(rawId || '').replace(/^hg:/, '').split(':')[0];
  if (!/^\d+$/.test(id)) return null;

  const ck = `${id}|${origin}`;
  const hit = _metaCache.get(ck);
  if (hit && Date.now() - hit.at < META_TTL) return hit.meta;

  return dedupe(`meta:${ck}`, async () => {
    const [htmlRes, apiRes] = await Promise.allSettled([
      fetchHtml(`/en/video/${id}/`, timeoutMs),
      fetchPublicVideoJson(id, Math.min(5000, timeoutMs)),
    ]);
    const html = htmlRes.status === 'fulfilled' ? htmlRes.value : '';
    const api = apiRes.status === 'fulfilled' ? apiRes.value : null;
    const vid = extractInitialData(html) || {};

    const h1M = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
    const title = stripTags(vid.title || (h1M && h1M[1]) || (api && api.title) || '')
      .replace(/\s+Ep\.?\s*\d+$/i, '')
      .trim() || `Huangguo #${id}`;

    const rawCover = absUrl(vid.coverSrc || vid.posterSrc || (api && api.cover) || '');
    const poster = rawCover ? imgProxyUrl(rawCover, origin) : undefined;
    const tags = Array.isArray(vid.tags) && vid.tags.length
      ? vid.tags.map((t) => stripTags(t)).filter(Boolean)
      : (Array.isArray(api && api.tags) ? api.tags.map((t) => stripTags(t)).filter(Boolean) : []);

    const desc = stripTags(vid.description || (api && api.description) || '');
    const epNums = new Set();
    if (vid.trackingEpisodes && typeof vid.trackingEpisodes === 'object') {
      for (const k of Object.keys(vid.trackingEpisodes)) {
        const n = Number(vid.trackingEpisodes[k]?.episode || k);
        if (n > 0) epNums.add(n);
      }
    }
    if (Array.isArray(api && api.episodes)) {
      for (const ep of api.episodes) {
        const n = Number(ep && (ep.ep_num || ep.ep || ep.episode));
        if (n > 0) epNums.add(n);
      }
    }
    const maxEp = Math.max(1, Number(api && api.episode_count) || 0, ...epNums);
    const epSyn = (vid.episodeSynopses && typeof vid.episodeSynopses === 'object') ? vid.episodeSynopses : {};
    const apiEps = new Map();
    if (Array.isArray(api && api.episodes)) {
      for (const ep of api.episodes) {
        const n = Number(ep && (ep.ep_num || ep.ep));
        if (n > 0) apiEps.set(n, ep);
      }
    }

    const videos = [];
    for (let ep = 1; ep <= maxEp; ep++) {
      const aep = apiEps.get(ep);
      const ov = stripTags(epSyn[String(ep)] || (aep && aep.title && !/^第\d+集$/.test(aep.title) ? aep.title : '') || '');
      videos.push({
        id: `hg:${id}:1:${ep}`,
        title: `Episode ${ep}`,
        season: 1,
        episode: ep,
        overview: ov || undefined,
        thumbnail: poster,
      });
    }

    const meta = {
      id: `hg:${id}`,
      type: 'series',
      name: title,
      poster,
      background: poster,
      posterShape: 'poster',
      description: desc || undefined,
      genres: tags.length ? tags : undefined,
      videos,
    };
    trimMap(_metaCache, 250);
    _metaCache.set(ck, { at: Date.now(), meta });
    return meta;
  });
}

async function edgeCall(scope, method, reqPath, bodyObj = null, timeoutMs = 6500) {
  const pair = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits']);
  const clientPub = Buffer.from(await subtle.exportKey('raw', pair.publicKey)).toString('base64url');
  const helloRes = await fetch(`${BASE_URL}/api/${scope}/request`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      Referer: `${BASE_URL}/en/`,
    },
    body: JSON.stringify({ v: 1, type: 'hello', client_pub: clientPub }),
    signal: AbortSignal.timeout(Math.max(2500, timeoutMs)),
  });
  if (!helloRes.ok) throw new Error(`hg-edge-hello-${helloRes.status}`);
  const hello = await helloRes.json();
  if (!hello || !hello.server_pub || !hello.salt || !hello.sid) {
    throw new Error('hg-edge-hello-invalid');
  }

  const srvPub = await subtle.importKey(
    'raw',
    Buffer.from(hello.server_pub, 'base64url'),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  );
  const shared = await subtle.deriveBits({ name: 'ECDH', public: srvPub }, pair.privateKey, 256);
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const salt = Buffer.from(hello.salt, 'base64url');
  const info = ['dx150-edge-v1', scope, hello.site, hello.kid, hello.sid].join('\n');
  const [reqKey, resKey] = await Promise.all([
    subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: Buffer.from(`${info}\nreq`) }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt']),
    subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt, info: Buffer.from(`${info}\nres`) }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['decrypt']),
  ]);

  const seq = 1;
  const ts = hello.server_time;
  const iv = Buffer.alloc(12);
  iv.writeUInt32BE(seq, 8);
  const bodyStr = bodyObj ? JSON.stringify(bodyObj) : '';
  const pkt = {
    request: {
      method,
      path: reqPath,
      body: bodyStr ? Buffer.from(bodyStr, 'utf8').toString('base64') : '',
      content_type: bodyStr ? 'application/json' : '',
    },
  };
  const ct = await subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: Buffer.from([info, 'req', seq, ts].join('\n')) },
    reqKey,
    Buffer.from(JSON.stringify(pkt), 'utf8')
  );
  const callRes = await fetch(`${BASE_URL}/api/${scope}/request`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      Referer: `${BASE_URL}/en/`,
    },
    body: JSON.stringify({
      v: 1,
      type: 'call',
      kid: hello.kid,
      sid: hello.sid,
      seq,
      ts,
      ciphertext: Buffer.from(ct).toString('base64url'),
    }),
    signal: AbortSignal.timeout(Math.max(2500, timeoutMs)),
  });
  if (!callRes.ok) throw new Error(`hg-edge-call-${callRes.status}`);
  const result = await callRes.json();
  if (!result || !result.ciphertext) throw new Error('hg-edge-call-empty');

  const pt = await subtle.decrypt(
    { name: 'AES-GCM', iv, additionalData: Buffer.from([info, 'res', seq, ts].join('\n')) },
    resKey,
    Buffer.from(result.ciphertext, 'base64url')
  );
  const inner = JSON.parse(Buffer.from(pt).toString('utf8'));
  const decoded = inner.body ? Buffer.from(inner.body, 'base64').toString('utf8') : '';
  return { status: inner.status, headers: inner.headers || {}, body: decoded };
}

function extractRealSubtitles(payload, vidData) {
  const out = [];
  const seen = new Set();
  const add = (url, langRaw, idx) => {
    const u = absUrl(url);
    if (!u || seen.has(u) || !/\.(?:vtt|srt|ass)(?:\?|$)/i.test(u)) return;
    seen.add(u);
    const code = String(langRaw || 'en').toLowerCase().split(/[-_]/)[0];
    out.push({
      id: `hg-sub-${idx}`,
      lang: LANG_MAP[code] || (code.length === 3 ? code : 'eng'),
      url: u,
    });
  };
  for (const list of [payload && payload.subtitles, payload && payload.tracks, payload && payload.captions, vidData && vidData.subtitles]) {
    if (!Array.isArray(list)) continue;
    list.forEach((s, i) => {
      if (s && (s.url || s.file || s.src)) add(s.url || s.file || s.src, s.lang || s.language || s.srclang || s.label, i);
    });
  }
  return out;
}

async function resolvePlayback(id, ep, timeoutMs = 10000) {
  const nEp = Math.max(1, Number(ep) || 1);
  const ck = `${id}:${nEp}`;
  const hit = _pbCache.get(ck);
  if (hit && Date.now() - hit.at < PB_TTL) return hit.data;

  return dedupe(`pb:${ck}`, async () => {
    const t0 = Date.now();
    let pb = null;
    const tryPb = async (reqPath, ms) => {
      const res = await edgeCall('playback', 'POST', reqPath, {}, ms);
      const j = JSON.parse(res.body || '{}');
      return (j && j.status === 1 && j.data && j.data.streams) ? j.data : null;
    };
    try {
      pb = await tryPb(`/api/videos/${id}/episodes/${nEp}/playback`, Math.min(5500, timeoutMs));
    } catch {
      const rem = timeoutMs - (Date.now() - t0);
      if (rem >= 2200) {
        try { pb = await tryPb(`/api/videos/${id}/episodes/${nEp}/playback`, rem); } catch {}
      }
    }

    if (!pb && nEp === 1) {
      const rem = timeoutMs - (Date.now() - t0);
      if (rem >= 2000) {
        try { pb = await tryPb(`/api/videos/${id}/playback`, rem); } catch {}
      }
    }

    if (!pb) return null;
    trimMap(_pbCache, 300);
    _pbCache.set(ck, { at: Date.now(), data: pb });
    return pb;
  });
}

async function getStreams(rawId, season = 1, episode = 1, timeoutMs = 8000, origin = '') {
  const parts = String(rawId || '').replace(/^hg:/, '').split(':');
  const id = parts[0];
  if (!/^\d+$/.test(id)) return [];
  const ep = parts.length >= 3 ? Number(parts[2]) || 1 : (parts.length === 2 ? Number(parts[1]) || 1 : (Number(episode) || 1));

  const [meta, pb] = await Promise.all([
    getMeta(id, Math.min(4500, timeoutMs), origin).catch(() => null),
    resolvePlayback(id, ep, timeoutMs),
  ]);
  if (!pb || !pb.streams) return [];

  const showTitle = (meta && meta.name) || `Huangguo #${id}`;
  const subs = extractRealSubtitles(pb, null);
  const cdn = pb.cdn || {};
  const m3u8Headers = { 'User-Agent': UA, Referer: `${BASE_URL}/en/video/${id}/` };
  if (cdn.authKey && cdn.authValue) m3u8Headers[cdn.authKey] = cdn.authValue;
  if (cdn.app) m3u8Headers['x-cdn-app'] = String(cdn.app);

  const candidates = [];
  if (pb.streams.main && /^https?:\/\//i.test(pb.streams.main)) {
    candidates.push({ url: pb.streams.main, tag: 'Main', quality: '1080' });
  }
  if (pb.streams.hevc && /^https?:\/\//i.test(pb.streams.hevc) && pb.streams.hevc !== pb.streams.main) {
    candidates.push({ url: pb.streams.hevc, tag: 'HEVC', quality: '1080' });
  }

  return candidates.map((c) => {
    const playUrl = origin
      ? `${String(origin).replace(/\/+$/, '')}/hg/m3u8/${encTok({ u: c.url, h: m3u8Headers })}.m3u8`
      : c.url;
    const desc = `⧉ ${showTitle}\n ⏣ S1E${ep}\n ⌘ HuangguoAI ⌗ Chinese · ${c.tag}`;
    const card = {
      name: `▥ ${c.quality} ▥`,
      title: desc,
      description: desc,
      url: playUrl,
      headers: origin ? { 'User-Agent': UA } : m3u8Headers,
      behaviorHints: {
        notWebReady: false,
        isBingeable: true,
        filename: `huangguo-${id}-ep${ep}.m3u8`,
        ...(!origin ? { proxyHeaders: { request: m3u8Headers } } : {}),
      },
      bingeGroup: `hg|${id}|${c.tag.toLowerCase()}`,
    };
    if (subs.length) card.subtitles = subs;
    return card;
  });
}

async function getSubtitles(rawId, season = 1, episode = 1, timeoutMs = 8000) {
  const parts = String(rawId || '').replace(/^hg:/, '').split(':');
  const id = parts[0];
  if (!/^\d+$/.test(id)) return [];
  const ep = parts.length >= 3 ? Number(parts[2]) || 1 : (parts.length === 2 ? Number(parts[1]) || 1 : (Number(episode) || 1));
  const pb = await resolvePlayback(id, ep, timeoutMs).catch(() => null);
  return extractRealSubtitles(pb, null);
}

function decryptCover(buf) {
  if (!buf || buf.length < 16) return { buf, ct: 'image/jpeg' };
  const sniff = (b) => {
    if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
    if (b.length >= 4 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return 'image/png';
    if (b.length >= 12 && b.subarray(0, 4).toString('ascii') === 'RIFF' && b.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
    return '';
  };
  const directCt = sniff(buf);
  if (directCt) return { buf, ct: directCt };
  try {
    const d = crypto.createDecipheriv('aes-128-cbc', IMG_KEY, IMG_IV);
    const out = Buffer.concat([d.update(buf), d.final()]);
    const ct = sniff(out) || 'image/jpeg';
    return { buf: out, ct };
  } catch {
    return { buf, ct: 'image/jpeg' };
  }
}

async function handleImageProxy(req, res, tok) {
  let target = '';
  try {
    target = Buffer.from(String(tok || '').replace(/\.[^.]+$/, ''), 'base64url').toString('utf8');
  } catch {
    target = '';
  }
  if (!/^https?:\/\//i.test(target)) {
    res.writeHead(400);
    return res.end('bad-image-token');
  }
  try {
    const r = await fetch(target, {
      headers: { 'User-Agent': UA, Referer: `${BASE_URL}/en/` },
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) {
      res.writeHead(r.status || 502);
      return res.end('img-upstream-' + r.status);
    }
    const raw = Buffer.from(await r.arrayBuffer());
    const dec = decryptCover(raw);
    res.writeHead(200, {
      'Content-Type': dec.ct,
      'Content-Length': dec.buf.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    });
    return req.method === 'HEAD' ? res.end() : res.end(dec.buf);
  } catch {
    res.writeHead(502);
    return res.end('img-proxy-error');
  }
}

async function handleM3u8Proxy(req, res, tok, origin) {
  const t = decTok(String(tok || '').replace(/\.m3u8$/i, ''));
  if (!t || !t.u || !/^https?:\/\//i.test(t.u)) {
    res.writeHead(400);
    return res.end('bad-m3u8-token');
  }
  if (req.method === 'HEAD') {
    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    return res.end();
  }
  try {
    const hdrs = Object.assign({ 'User-Agent': UA, Referer: `${BASE_URL}/en/` }, t.h && typeof t.h === 'object' ? t.h : {});
    const r = await fetch(t.u, { headers: hdrs, redirect: 'follow', signal: AbortSignal.timeout(7500) });
    if (!r.ok) {
      res.writeHead(r.status || 502);
      return res.end('m3u8-upstream-' + r.status);
    }
    const txt = await r.text();
    if (!txt || !txt.includes('#EXTM3U')) {
      res.writeHead(502);
      return res.end('invalid-m3u8');
    }
    const base = r.url || t.u;
    const isMaster = !/#EXTINF:/i.test(txt) && /#EXT-X-(?:STREAM-INF|MEDIA:|I-FRAME-STREAM-INF)/i.test(txt);
    const abs = (line) => { try { return new URL(line, base).href; } catch { return line; } };
    const out = txt.split('\n').map((rawLine) => {
      const line = rawLine.trim();
      if (!line) return '';
      if (line.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/gi, (_, uri) => {
          const u2 = abs(uri);
          if (isMaster && /#EXT-X-(?:MEDIA|I-FRAME-STREAM-INF)/i.test(line)) {
            return `URI="${origin}/hg/m3u8/${encTok({ u: u2, h: t.h })}.m3u8"`;
          }
          return `URI="${u2}"`;
        });
      }
      const u2 = abs(line);
      return isMaster ? `${origin}/hg/m3u8/${encTok({ u: u2, h: t.h })}.m3u8` : u2;
    }).filter(Boolean).join('\n') + '\n';

    res.writeHead(200, {
      'Content-Type': 'application/vnd.apple.mpegurl',
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'no-store',
    });
    return res.end(out);
  } catch {
    res.writeHead(502);
    return res.end('m3u8-proxy-error');
  }
}

module.exports = {
  BASE_URL,
  get CATEGORIES() { return _dynamicCategories; },
  getCategories,
  discoverCategories,
  parseDramaCards,
  decryptCover,
  getCatalog,
  getMeta,
  getStreams,
  getSubtitles,
  handleImageProxy,
  handleM3u8Proxy,
};
