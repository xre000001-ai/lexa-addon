'use strict';
/* javguru-source.js — JAV.guru catalog, TMDB-style meta & multi-server HLS stream resolver
 * Supports categories, genres/tags (auto-discovered from /jav-tags-list/), search, pagination,
 * rich metadata (Code, Release Date, Director, Studio, Label, Series, Cast, Tags, Cover),
 * and multi-server extraction (SB/javclan, LU/streamhihi, VI/vjobaio, JK/maxstream, VO/javlesbians)
 * with signed /jg-play/ HLS proxy support.
 */

const crypto = require('node:crypto');
const vm = require('node:vm');
const cnoPool = (() => { try { return require('./cno-pool'); } catch { return null; } })();
const vegaPool = (() => { try { return require('./vega-pool'); } catch { return null; } })();

const BASE_URL = (process.env.JAVGURU_BASE || 'https://jav.guru').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const TOKEN_SECRET = crypto
  .createHash('sha256')
  .update(process.env.LEXA_SECRET || 'lexa-javguru-secret-v1')
  .digest();

const BASE_CATEGORIES = [
  { name: 'Latest', path: '/' },
  { name: 'English Subbed', path: '/category/english-subbed/' },
  { name: 'JAV', path: '/category/jav/' },
  { name: 'Decensored', path: '/category/decensored/' },
  { name: '4K', path: '/category/4k/' },
  { name: '1080p', path: '/category/1080p/' },
  { name: 'Amateur', path: '/category/amateur/' },
  { name: 'Idol Video', path: '/category/idol/' },
  { name: 'FC2', path: '/category/FC2/' },
  { name: 'Trending', path: '/category/jav/?orderby=likes-today&order=DESC' },
  { name: 'Creampie', path: '/tag/creampie/' },
  { name: 'Big Tits', path: '/tag/big-tits/' },
  { name: 'Married Woman', path: '/tag/married-woman/' },
  { name: 'Mature Woman', path: '/tag/mature-woman/' },
  { name: 'Stepmother', path: '/tag/stepmother/' },
  { name: 'NTR & Cuckold', path: '/tag/cuckold/' },
  { name: 'Incest', path: '/tag/incest/' },
  { name: 'School Girls', path: '/tag/school-girls/' },
  { name: 'Cosplay', path: '/tag/cosplay/' },
  { name: 'Solowork', path: '/tag/solowork/' },
  { name: 'Drama', path: '/tag/drama/' },
  { name: 'Pantyhose', path: '/tag/pantyhose/' },
  { name: 'Lesbian', path: '/tag/lesbian/' },
  { name: 'Blowjob', path: '/tag/blowjob/' },
];

let _dynamicGenres = BASE_CATEGORIES.slice();
let _discoverAt = 0;
let _discoverFlight = null;

const CAT_TTL = 10 * 60 * 1000;
const META_TTL = 30 * 60 * 1000;
const STREAM_TTL = 6 * 60 * 1000;
const DISCOVER_TTL = 45 * 60 * 1000;

const _catCache = new Map();
const _metaCache = new Map();
const _streamCache = new Map();
const _postUrlById = new Map();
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

function absUrl(raw, base = BASE_URL) {
  const s = decodeHtml(String(raw || '').replace(/\\\//g, '/').trim());
  if (!s || /^data:/i.test(s)) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return `${base.replace(/\/+$/, '')}${s.startsWith('/') ? '' : '/'}${s}`;
}

function dedupe(key, fn) {
  if (_inflight.has(key)) return _inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}

function signJgToken(payload) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', TOKEN_SECRET).update(data).digest('base64url').slice(0, 16);
  return `${data}.${sig}`;
}

function verifyJgToken(token) {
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

async function fetchHtml(url, opts = {}, timeoutMs = 9500) {
  const t0 = Date.now();
  const budget = Math.max(2500, Number(timeoutMs) || 9500);
  const attempt = async (ms) => {
    const res = await fetch(url, {
      method: opts.method || 'GET',
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${BASE_URL}/`,
        ...(opts.headers || {}),
      },
      redirect: opts.redirect || 'follow',
      signal: AbortSignal.timeout(Math.max(1800, ms)),
    });
    if (opts.redirect === 'manual') return res;
    if (!res.ok) throw new Error(`jg-http-${res.status}`);
    return res.text();
  };
  try {
    return await attempt(Math.min(budget, 5200));
  } catch (err) {
    const rem = budget - (Date.now() - t0);
    if (rem >= 2000 && opts.redirect !== 'manual') return await attempt(rem);
    throw err;
  }
}

function titleFromSlug(slug) {
  return String(slug || '')
    .split('-')
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function extractTagsFromHtml(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="https?:\/\/[^/"]+\/tag\/([a-z0-9_-]+)\/"[^>]*>([\s\S]{0,120}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const slug = m[1].toLowerCase();
    const rawName = stripTags(m[2]).replace(/\//g, ' & ').replace(/\s+/g, ' ').trim();
    const name = (rawName && rawName.length <= 42) ? rawName : titleFromSlug(slug);
    if (!slug || !name || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ name, path: `/tag/${slug}/` });
  }
  return out;
}

async function discoverGenres(force = false) {
  const now = Date.now();
  if (!force && _discoverAt && now - _discoverAt < DISCOVER_TTL) return _dynamicGenres;
  if (_discoverFlight) return _discoverFlight;
  _discoverFlight = (async () => {
    try {
      const html = await fetchHtml(`${BASE_URL}/jav-tags-list/`, {}, 7000);
      const found = extractTagsFromHtml(html);
      const merged = [];
      const seenPath = new Set();
      const seenName = new Set();
      for (const g of [...BASE_CATEGORIES, ...found]) {
        if (!g || !g.path || !g.name) continue;
        const pKey = g.path.toLowerCase();
        const nKey = g.name.toLowerCase();
        if (seenPath.has(pKey) || seenName.has(nKey)) continue;
        seenPath.add(pKey);
        seenName.add(nKey);
        merged.push(g);
        if (merged.length >= 90) break;
      }
      if (merged.length >= BASE_CATEGORIES.length) {
        _dynamicGenres = merged;
        _discoverAt = Date.now();
      }
    } catch {
      _discoverAt = Date.now() - DISCOVER_TTL + 120000;
    }
    return _dynamicGenres;
  })().finally(() => { _discoverFlight = null; });
  return _discoverFlight;
}

function getGenres() {
  return _dynamicGenres;
}

function parseCodeAndTitle(rawTitle) {
  const cleaned = stripTags(rawTitle);
  const cm = /^\[([A-Z0-9-]+)\]\s*(.+)$/i.exec(cleaned);
  if (cm) {
    return { code: cm[1].toUpperCase(), cleanTitle: cm[2].trim(), displayName: `[${cm[1].toUpperCase()}] ${cm[2].trim()}` };
  }
  const fm = /\b([A-Z]{2,6}-\d{2,5})\b/i.exec(cleaned);
  return {
    code: fm ? fm[1].toUpperCase() : '',
    cleanTitle: cleaned,
    displayName: cleaned,
  };
}

function parseCatalogCards(html) {
  const bodyIdx = String(html || '').indexOf('<body');
  const s = bodyIdx >= 0 ? String(html).slice(bodyIdx) : String(html || '');
  const parts = s.split(/<div\b[^>]*class="[^"]*\binside-article\b[^"]*"[^>]*>/i);
  const out = [];
  const seen = new Set();

  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i].slice(0, 6000);
    const hrefM = /<a\b[^>]*href="(https?:\/\/[^/"]+\/(\d{4,10})(?:\/([^/"]*))?\/?)"/i.exec(chunk);
    if (!hrefM) continue;
    const postUrl = hrefM[1];
    const postId = hrefM[2];
    if (!postId || seen.has(postId)) continue;

    const titleM = /<h2[^>]*>[\s\S]*?<a[^>]*title="([^"]+)"/i.exec(chunk)
      || /<h2[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
      || /\balt="([^"]+)"/i.exec(chunk);
    const rawTitle = stripTags(titleM ? titleM[1] : '');
    if (!rawTitle) continue;

    const imgM = /<img[^>]+data-src="([^"]+)"/i.exec(chunk)
      || /<img[^>]+src="([^"]+)"/i.exec(chunk);
    const thumb = imgM ? absUrl(imgM[1]) : undefined;
    // Prefer full-res cover when thumbnail is -550x374
    const fullCover = thumb ? thumb.replace(/-\d+x\d+(?=\.(?:jpg|jpeg|png|webp)$)/i, '') : undefined;

    const { code, displayName } = parseCodeAndTitle(rawTitle);
    const tags = [...new Set([...chunk.matchAll(/rel="tag"[^>]*>([\s\S]*?)<\/a>/gi)].map((m) => stripTags(m[1])).filter(Boolean))];
    const dateM = /\b((?:19|20)\d{2}-\d{2}-\d{2})\b/.exec(chunk)
      || /((?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*\s+\d{1,2},\s+(?:19|20)\d{2})/i.exec(chunk);
    const relDate = dateM ? dateM[1] : '';
    const yrM = /(?:19|20)\d{2}/.exec(relDate || thumb || '');
    const year = yrM ? yrM[0] : '';

    _postUrlById.set(postId, postUrl);
    trimMap(_postUrlById, 2000);
    seen.add(postId);

    out.push({
      id: `jg:${postId}`,
      type: 'movie',
      name: displayName,
      poster: fullCover || thumb,
      background: fullCover || thumb,
      posterShape: 'landscape',
      releaseInfo: year || undefined,
      genres: tags.length ? tags.slice(0, 6) : undefined,
      description: [code, relDate, tags.slice(0, 6).join(' · ')].filter(Boolean).join(' • ') || undefined,
    });
  }
  return out;
}

function buildCatalogPageUrl(catPath, search, page) {
  const q = String(search || '').trim();
  if (q) {
    const encQ = encodeURIComponent(q);
    return page > 1 ? `${BASE_URL}/page/${page}/?s=${encQ}` : `${BASE_URL}/?s=${encQ}`;
  }
  const raw = String(catPath || '/');
  const qIdx = raw.indexOf('?');
  const p = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
  const qs = qIdx >= 0 ? raw.slice(qIdx) : '';
  const clean = p.endsWith('/') ? p : `${p}/`;
  return page > 1 ? `${BASE_URL}${clean}page/${page}/${qs}` : `${BASE_URL}${clean}${qs}`;
}

async function getCatalog(genre, search, skip = 0, timeoutMs = 10000) {
  await discoverGenres(false).catch(() => {});
  const page = Math.floor(Math.max(0, Number(skip) || 0) / 24) + 1;
  const g = String(genre || '').trim();
  const cat = _dynamicGenres.find((c) => c.name.toLowerCase() === g.toLowerCase()) || _dynamicGenres[0];
  const url = buildCatalogPageUrl(cat.path, search, page);

  const hit = _catCache.get(url);
  if (hit && Date.now() - hit.at < CAT_TTL) return hit.items;

  return dedupe(`cat:${url}`, async () => {
    let html = '';
    try {
      html = await fetchHtml(url, {}, timeoutMs);
    } catch (err) {
      if (page > 1) return [];
      throw err;
    }
    const items = parseCatalogCards(html);
    if (items.length) {
      trimMap(_catCache, 180);
      _catCache.set(url, { at: Date.now(), items });
    }
    return items;
  });
}

function parseMetaFromHtml(html, postId, postUrl) {
  const bodyIdx = String(html || '').indexOf('<body');
  const body = bodyIdx >= 0 ? String(html).slice(bodyIdx) : String(html || '');

  const h1M = /<h1[^>]*class="[^"]*titl[^"]*"[^>]*>([\s\S]*?)<\/h1>/i.exec(body)
    || /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(body);
  const rawTitle = stripTags(h1M ? h1M[1] : `JAV ${postId}`);
  const { code, cleanTitle, displayName } = parseCodeAndTitle(rawTitle);

  const imgM = /<div\b[^>]*class="[^"]*large-screenimg[^"]*"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/i.exec(body)
    || /<meta\s+property="og:image"\s+content="([^"]+)"/i.exec(html);
  const cover = imgM ? absUrl(imgM[1]) : undefined;

  const infoM = /<div\b[^>]*class="[^"]*infoleft[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(body);
  const infoBlock = infoM ? infoM[1] : body;

  const fieldText = (label) => {
    const re = new RegExp(`<strong>(?:<[^>]+>)*\\s*${label}\\s*:?\\s*(?:<\\/[^>]+>)*<\\/strong>([\\s\\S]*?)<\\/li>`, 'i');
    const m = re.exec(infoBlock);
    return m ? stripTags(m[1]) : '';
  };
  const fieldLinks = (label) => {
    const re = new RegExp(`<strong>(?:<[^>]+>)*\\s*${label}\\s*:?\\s*(?:<\\/[^>]+>)*<\\/strong>([\\s\\S]*?)<\\/li>`, 'i');
    const m = re.exec(infoBlock);
    if (!m) return [];
    return [...m[1].matchAll(/<a[^>]*>([\s\S]*?)<\/a>/gi)].map((x) => stripTags(x[1])).filter(Boolean);
  };

  const parsedCode = fieldText('Code') || code;
  const releaseDate = fieldText('Release Date');
  const categories = fieldLinks('Category');
  const directors = fieldLinks('Director');
  const studios = fieldLinks('Studio');
  const labels = fieldLinks('Label');
  const tags = fieldLinks('Tags');
  const series = fieldText('Series');
  const actors = fieldLinks('Actor');
  const actresses = fieldLinks('Actress');

  const viewsM = /<span\b[^>]*class="[^"]*javstats[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
  const views = stripTags(viewsM ? viewsM[1] : '');

  const yrM = /(?:19|20)\d{2}/.exec(releaseDate);
  const year = yrM ? yrM[0] : undefined;
  let releasedIso;
  if (/^\d{4}-\d{2}-\d{2}$/.test(releaseDate)) releasedIso = `${releaseDate}T00:00:00.000Z`;

  const genres = [...new Set([...categories, ...tags])].filter(Boolean);
  const cast = [...new Set([...actresses, ...actors])].filter(Boolean);

  const descParts = [
    parsedCode ? `Code: ${parsedCode}` : '',
    releaseDate ? `Released: ${releaseDate}` : '',
    studios.length ? `Studio: ${studios.join(', ')}` : '',
    labels.length ? `Label: ${labels.join(', ')}` : '',
    series ? `Series: ${series}` : '',
    actresses.length ? `Actress: ${actresses.join(', ')}` : '',
    views ? views : '',
    cleanTitle,
  ].filter(Boolean);

  return {
    id: `jg:${postId}`,
    type: 'movie',
    name: displayName,
    poster: cover,
    background: cover,
    posterShape: 'landscape',
    releaseInfo: year,
    released: releasedIso,
    director: directors.length ? directors : undefined,
    cast: cast.length ? cast : undefined,
    genres: genres.length ? genres : undefined,
    description: descParts.join(' • '),
    _postUrl: postUrl,
  };
}

async function getPostUrl(postId, timeoutMs = 6000) {
  const id = String(postId || '').replace(/^jg:/i, '').split(':')[0].trim();
  if (!id) return '';
  if (_postUrlById.has(id)) return _postUrlById.get(id);
  // WordPress resolves /?p=<id> to the canonical post URL cleanly!
  try {
    const res = await fetchHtml(`${BASE_URL}/?p=${encodeURIComponent(id)}`, { redirect: 'manual' }, timeoutMs);
    const loc = res.headers && res.headers.get('location');
    if (loc && /^https?:\/\//i.test(loc)) {
      _postUrlById.set(id, loc);
      return loc;
    }
  } catch { /* fallback to /?p=id directly */ }
  return `${BASE_URL}/?p=${encodeURIComponent(id)}`;
}

async function getMeta(rawId, timeoutMs = 10000) {
  const postId = String(rawId || '').replace(/^jg:/i, '').split(':')[0].trim();
  if (!postId) return null;

  const hit = _metaCache.get(postId);
  if (hit && Date.now() - hit.at < META_TTL) return hit.meta;

  return dedupe(`meta:${postId}`, async () => {
    const url = await getPostUrl(postId, Math.min(4000, timeoutMs));
    const html = await fetchHtml(url, {}, timeoutMs);
    const meta = parseMetaFromHtml(html, postId, url);
    trimMap(_metaCache, 300);
    _metaCache.set(postId, { at: Date.now(), meta });
    return meta;
  });
}

function reverseStr(s) {
  return String(s || '').split('').reverse().join('');
}

function unpackPacker(html) {
  const code = String(html || '');
  const idx = code.indexOf('eval(function(p,a,c,k,e,');
  if (idx < 0) return code;
  // Isolate the eval(function(p,a,c,k,e,d){...}(...)) expression and capture its return string
  const snippet = code.slice(idx).split('</script>')[0];
  let captured = '';
  try {
    const sandbox = {
      __cap(s) { captured = String(s || ''); },
      window: {},
      document: {},
      navigator: { userAgent: UA },
    };
    const transformed = snippet.replace(/^eval\s*\(/, '__cap(');
    vm.runInNewContext(transformed, sandbox, { timeout: 300 });
  } catch { /* ignore trailing non-eval statements if outer syntax fails */ }

  if (!captured) {
    // Fallback: locate exact end of eval(...) via balanced parentheses
    let depth = 0;
    let inStr = '';
    let esc = false;
    let end = -1;
    for (let i = idx + 4; i < code.length; i++) {
      const ch = code[i];
      if (esc) { esc = false; continue; }
      if (inStr) {
        if (ch === '\\') esc = true;
        else if (ch === inStr) inStr = '';
        continue;
      }
      if (ch === '\'' || ch === '"' || ch === '`') { inStr = ch; continue; }
      if (ch === '(') depth++;
      else if (ch === ')') {
        depth--;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end > idx + 5) {
      const expr = code.slice(idx + 4, end);
      try {
        const sandbox = { window: {}, document: {}, navigator: { userAgent: UA } };
        captured = String(vm.runInNewContext(expr, sandbox, { timeout: 300 }) || '');
      } catch { /* ignore */ }
    }
  }
  return captured || code;
}

function extractM3u8Urls(txt) {
  const s = String(txt || '').replace(/\\\//g, '/');
  const urls = s.match(/https?:\/\/[^\s"'<>\\]+\.m3u8[^\s"'<>\\]*/gi) || [];
  return [...new Set(urls)];
}

function decodeVoePayload(html) {
  const s = String(html || '');
  const m = /<script[^>]+type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/i.exec(s);
  if (!m) return null;
  try {
    const arr = JSON.parse(m[1].trim());
    const raw = Array.isArray(arr) ? String(arr[0] || '') : '';
    if (!raw) return null;
    let txt = raw.replace(/[A-Za-z]/g, (c) => {
      const code = c.charCodeAt(0) + 13;
      return String.fromCharCode((c <= 'Z' ? 90 : 122) >= code ? code : code - 26);
    });
    for (const pat of ['@$', '^^', '~@', '%?', '*~', '!!', '#&']) {
      txt = txt.split(pat).join('');
    }
    txt = Buffer.from(txt, 'base64').toString('utf8');
    let shifted = '';
    for (let i = 0; i < txt.length; i++) shifted += String.fromCharCode(txt.charCodeAt(i) - 3);
    const rev = shifted.split('').reverse().join('');
    return JSON.parse(Buffer.from(rev, 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

async function fetchViaLexaPool(url, headers = {}, timeoutMs = 4500) {
  const pools = [cnoPool, vegaPool].filter((p) => p && typeof p.fetchViaPool === 'function');
  for (const pool of pools) {
    try {
      const r = await pool.fetchViaPool(url, {
        headers: { 'User-Agent': UA, ...headers },
        timeoutMs: Math.min(timeoutMs, 4200),
      });
      if (r && r.status >= 200 && r.status < 400 && r.body) {
        return { status: r.status, body: r.body.toString('utf8'), url: r.finalUrl || url };
      }
    } catch {}
  }
  return null;
}

async function resolveDoodStream(embedUrl, embedOrigin, rem) {
  const res = await fetchViaLexaPool(embedUrl, { Referer: `${BASE_URL}/` }, Math.min(4200, rem()));
  if (!res || !res.body || /Just a moment|Attention Required!/i.test(res.body.slice(0, 600))) return [];
  const pm = /\/pass_md5\/([^'"\s<>]+)/i.exec(res.body);
  if (!pm) return [];
  const passUrl = `${embedOrigin}/pass_md5/${pm[1]}`;
  const tkM = /token=([A-Za-z0-9_-]+)/i.exec(pm[1]);
  const token = tkM ? tkM[1] : pm[1].split('/').pop();
  const pr = await fetchViaLexaPool(passUrl, { Referer: embedUrl }, Math.min(3500, rem()));
  if (!pr || !pr.body || !/^https?:\/\//i.test(pr.body.trim())) return [];
  const rnd = Math.random().toString(36).slice(2, 12);
  const mp4Url = `${pr.body.trim()}${rnd}?token=${encodeURIComponent(token)}&expiry=${Date.now()}`;
  return [{
    server: 'DD',
    url: mp4Url,
    referer: `${embedOrigin}/`,
    origin: embedOrigin,
    needsProxy: false,
  }];
}

async function resolveButtonToStreams(btn, postUrl, timeoutMs) {
  const t0 = Date.now();
  const rem = () => Math.max(900, timeoutMs - (Date.now() - t0));

  // Step 1: GET /searcho/?xd=... with Referer=postUrl (proxy fallback if CF challenge)
  let xdHtml = await fetchHtml(btn.iframeUrl, { headers: { Referer: postUrl } }, Math.min(4000, rem())).catch(() => '');
  if (!xdHtml || !/window\.cfg/i.test(xdHtml)) {
    const px = await fetchViaLexaPool(btn.iframeUrl, { Referer: postUrl }, Math.min(3500, rem()));
    if (px && px.body) xdHtml = px.body;
  }
  if (!xdHtml) return [];

  // Step 2: Parse window.cfg (cid, base, rtype, keys) + 3 data-* parts -> reverse -> ?<rtype>r=
  const cidM = /cid\s*:\s*['"]([^'"]+)['"]/i.exec(xdHtml);
  const baseM = /base\s*:\s*['"]([^'"]+)['"]/i.exec(xdHtml);
  const rtypeM = /rtype\s*:\s*['"]([a-z0-9_]+)['"]/i.exec(xdHtml);
  const keysM = /keys\s*:\s*\[\s*([^\]]+)\]/i.exec(xdHtml);
  if (!cidM || !keysM) return [];

  const keyNames = [...keysM[1].matchAll(/['"]([^'"]+)['"]/g)].map((m) => m[1]);
  const divRe = new RegExp(`<div[^>]*id=["']${cidM[1]}["'][^>]*>`, 'i');
  const divM = divRe.exec(xdHtml);
  if (!divM || !keyNames.length) return [];

  let fullToken = '';
  for (const kn of keyNames) {
    const am = new RegExp(`\\b${kn}=["']([^"']+)["']`, 'i').exec(divM[0]);
    if (!am) return [];
    fullToken += am[1];
  }
  const rBase = (baseM ? baseM[1] : `${BASE_URL}/searcho/`).replace(/\\\//g, '/');
  const rType = rtypeM ? rtypeM[1] : 'x';
  const xrUrl = `${rBase}?${rType}r=${encodeURIComponent(reverseStr(fullToken))}`;

  let embedUrl = '';
  for (let attempt = 0; attempt < 2 && !embedUrl && rem() >= 1500; attempt++) {
    try {
      const r = await fetchHtml(xrUrl, { headers: { Referer: btn.iframeUrl }, redirect: 'manual' }, Math.min(3500, rem()));
      const loc = r.headers && r.headers.get('location');
      if (loc && /^https?:\/\//i.test(loc) && !/jav\.guru\/searcho|\/cdn-cgi\//i.test(loc)) {
        embedUrl = loc;
      } else if (r.status === 200) {
        const body = await r.text().catch(() => '');
        const metaRed = /url=([^"'\s>]+)/i.exec(body) || /window\.location(?:\.href)?\s*=\s*['"]([^'"]+)['"]/i.exec(body);
        if (metaRed && /^https?:\/\//i.test(metaRed[1]) && !/\/cdn-cgi\//i.test(metaRed[1])) embedUrl = metaRed[1];
      }
    } catch {}
    if (!embedUrl && attempt === 0 && rem() >= 2000) {
      await new Promise((res) => setTimeout(res, 150));
    }
  }
  if (!embedUrl) return [];

  const embedOrigin = (() => { try { return new URL(embedUrl).origin; } catch { return ''; } })();

  // Server VI (vidara.to / vjobaio.com -> POST /api/stream { filecode })
  if (/vidara\.to|vjobaio\.com/i.test(embedUrl)) {
    const codeM = /\/(?:e|v|embed)\/([A-Za-z0-9_-]+)/i.exec(embedUrl);
    if (!codeM) return [];
    const apiHost = embedOrigin || 'https://vjobaio.com';
    const hosts = [...new Set([apiHost, 'https://vjobaio.com', 'https://vidara.to'])];
    const j = await Promise.any(hosts.map(async (h) => {
      const r = await fetch(`${h}/api/stream`, {
        method: 'POST',
        headers: {
          'User-Agent': UA,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          Origin: h,
          Referer: embedUrl,
        },
        body: JSON.stringify({ filecode: codeM[1] }),
        signal: AbortSignal.timeout(Math.max(3000, rem() - 200)),
      });
      if (!r.ok) throw new Error('vi-' + r.status);
      const data = await r.json().catch(() => null);
      const u = (data && (data.streaming_url || data.url || data.file || (data.data && data.data.url))) || '';
      if (!/^https?:\/\//i.test(u)) throw new Error('vi-empty');
      return { streaming_url: u, host: h };
    })).catch(() => null);
    if (!j || !j.streaming_url) return [];
    return [{
      server: btn.label || 'VI',
      url: j.streaming_url,
      referer: `${j.host || apiHost}/`,
      origin: j.host || apiHost,
      needsProxy: true,
    }];
  }

  // Server DD (vide0.net / doodstream -> proxy bypass + /pass_md5/)
  if (/vide0\.net|dood\./i.test(embedUrl)) {
    return resolveDoodStream(embedUrl, embedOrigin, rem);
  }

  // Servers SB (javclan), LU (streamhihi), JK (maxstream), VO (javlesbians)
  let embedHtml = await fetchHtml(embedUrl, { headers: { Referer: `${BASE_URL}/` } }, Math.max(2000, rem() - 400)).catch(() => '');
  if (!embedHtml || /Just a moment|Attention Required!/i.test(embedHtml.slice(0, 600))) {
    const px = await fetchViaLexaPool(embedUrl, { Referer: `${BASE_URL}/` }, Math.min(3500, rem()));
    embedHtml = (px && px.body) || '';
  }
  if (!embedHtml || /Just a moment|Attention Required!/i.test(embedHtml.slice(0, 600))) return [];

  // Server VO (VOE / javlesbians.com): decode obfuscated application/json payload
  if (/javlesbians|voe\.sx/i.test(embedUrl) || /Watch .* - VOE/i.test(embedHtml.slice(0, 500))) {
    const voe = decodeVoePayload(embedHtml);
    if (voe) {
      const out = [];
      if (voe.source && /^https?:\/\//i.test(voe.source)) {
        out.push({
          server: btn.label || 'VO',
          url: voe.source,
          referer: `${embedOrigin}/`,
          origin: embedOrigin,
          needsProxy: true,
        });
      }
      if (voe.direct_access_url && /^https?:\/\//i.test(voe.direct_access_url) && !/Big_Buck_Bunny|bbb\.mp4/i.test(voe.direct_access_url)) {
        out.push({
          server: `${btn.label || 'VO'} MP4`,
          url: voe.direct_access_url,
          referer: `${embedOrigin}/`,
          origin: embedOrigin,
          needsProxy: false,
        });
      }
      if (out.length) return out;
    }
  }

  const unpacked = unpackPacker(embedHtml);
  const m3u8s = extractM3u8Urls(unpacked);
  if (m3u8s.length) {
    return m3u8s.slice(0, 2).map((u) => ({
      server: btn.label || 'HLS',
      url: u,
      referer: `${embedOrigin}/`,
      origin: embedOrigin,
      needsProxy: true,
    }));
  }

  // Fallback: direct MP4 (excluding Big_Buck_Bunny placeholder)
  const mp4s = (unpacked.match(/https?:\/\/[^\s"'<>\\]+\.mp4[^\s"'<>\\]*/gi) || [])
    .filter((u) => !/Big_Buck_Bunny|bbb\.mp4/i.test(u));
  return mp4s.slice(0, 1).map((u) => ({
    server: btn.label || 'MP4',
    url: u,
    referer: `${embedOrigin}/`,
    origin: embedOrigin,
    needsProxy: false,
  }));
}

function parseButtonsFromPostHtml(html) {
  const buttons = [];
  const btnRe = /<a\b[^>]*class="[^"]*wp-btn-iframe__shortcode[^"]*"[^>]*data-localize="([a-z0-9_]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = btnRe.exec(String(html || ''))) !== null) {
    const loc = m[1];
    const label = stripTags(m[2]).replace(/^STREAM\s+/i, '').trim() || 'HLS';
    const varRe = new RegExp(`var\\s+${loc}\\s*=\\s*\\{[^}]*?"iframe_url"\\s*:\\s*"([^"]+)"`, 'i');
    const vm2 = varRe.exec(html);
    if (vm2 && vm2[1]) {
      let rawUrl = vm2[1].replace(/\\\//g, '/').trim();
      if (!/^https?:\/\//i.test(rawUrl) && /^[A-Za-z0-9+/=_-]+$/.test(rawUrl)) {
        try {
          const dec = Buffer.from(rawUrl, 'base64').toString('utf8').trim();
          if (/^https?:\/\//i.test(dec)) rawUrl = dec;
        } catch {}
      }
      const iframeUrl = absUrl(rawUrl);
      if (iframeUrl) buttons.push({ label, iframeUrl });
    }
  }
  return buttons;
}

function parseMasterTopQuality(m3u8Text) {
  let best = 0;
  for (const m of String(m3u8Text || '').matchAll(/RESOLUTION=\d+x(\d+)/gi)) {
    const h = Number(m[1]);
    if (h > best) best = h;
  }
  return best;
}

function rewriteJgM3u8(text, baseUrl, publicBaseUrl, referer, origin) {
  const lines = String(text || '').split(/\r?\n/);
  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  const isMediaPl = String(text || '').includes('#EXTINF:');
  return lines.map((raw) => {
    const l = raw.trim();
    if (!l) return '';
    if (l.startsWith('#')) {
      return l.replace(/URI="([^"]+)"/gi, (_, uri) => {
        let abs = uri;
        try { abs = new URL(uri, baseUrl).href; } catch {}
        const isPl = /\.m3u8(?:$|[?#])/i.test(abs);
        const tok = signJgToken({ u: abs, r: referer, o: origin, k: isPl ? 'pl' : 'seg' });
        return `URI="${base}/jg-play/${isPl ? 'pl.m3u8' : 'seg.ts'}?t=${encodeURIComponent(tok)}"`;
      });
    }
    let abs = l;
    try { abs = new URL(l, baseUrl).href; } catch {}
    const isPl = !isMediaPl || /\.m3u8(?:$|[?#])/i.test(abs);
    const tok = signJgToken({ u: abs, r: referer, o: origin, k: isPl ? 'pl' : 'seg' });
    return `${base}/jg-play/${isPl ? 'pl.m3u8' : 'seg.ts'}?t=${encodeURIComponent(tok)}`;
  }).filter(Boolean).join('\n') + '\n';
}

async function getStreams(rawId, publicBaseUrl = '', timeoutMs = 10400) {
  const postId = String(rawId || '').replace(/^jg:/i, '').split(':')[0].trim();
  if (!postId) return [];

  const base = String(publicBaseUrl || '').replace(/\/+$/, '');
  const ck = `${postId}|${base}`;
  const hit = _streamCache.get(ck);
  if (hit && Date.now() - hit.at < STREAM_TTL) return hit.streams;

  return dedupe(`stream:${ck}`, async () => {
    const t0 = Date.now();
    const budget = Math.max(4000, Number(timeoutMs) || 10400);
    const rem = () => Math.max(900, budget - (Date.now() - t0));

    const postUrl = _postUrlById.get(postId) || `${BASE_URL}/?p=${encodeURIComponent(postId)}`;
    const html = await fetchHtml(postUrl, {}, Math.min(5200, rem()));
    const meta = parseMetaFromHtml(html, postId, postUrl);
    if (meta) {
      trimMap(_metaCache, 300);
      _metaCache.set(postId, { at: Date.now(), meta });
    }

    const buttons = parseButtonsFromPostHtml(html);
    if (!buttons.length) return [];

    // Prioritize SB, LU, VI, JK first (DD=vide0 CF-blocked, VO=placeholder)
    const prio = (lbl) => {
      if (lbl === 'SB') return 0;
      if (lbl === 'LU') return 1;
      if (lbl === 'VI') return 2;
      if (lbl === 'JK') return 3;
      if (lbl === 'VO') return 4;
      return 5;
    };
    buttons.sort((a, b) => prio(a.label) - prio(b.label));

    const found = [];
    const seenUrl = new Set();

    await Promise.allSettled(buttons.slice(0, 6).map(async (btn) => {
      if (rem() < 1200) return;
      try {
        const rawList = await resolveButtonToStreams(btn, postUrl, Math.max(2500, rem() - 350));
        for (const item of rawList) {
          if (!item || !item.url || seenUrl.has(item.url)) continue;
          let qNum = 0;
          if (/\.m3u8/i.test(item.url) && rem() > 900) {
            try {
              const r = await fetch(item.url, {
                headers: {
                  'User-Agent': UA,
                  ...(item.referer ? { Referer: item.referer } : {}),
                  ...(item.origin ? { Origin: item.origin } : {}),
                },
                signal: AbortSignal.timeout(Math.min(3000, rem() - 100)),
              });
              if (!r.ok) continue;
              const txt = await r.text();
              if (!txt.includes('#EXTM3U')) continue;
              qNum = parseMasterTopQuality(txt);
            } catch { continue; }
          }
          seenUrl.add(item.url);
          const qBadge = qNum >= 360 ? String(qNum) : 'Auto';
          const playUrl = (item.needsProxy && base)
            ? `${base}/jg-play/master.m3u8?t=${encodeURIComponent(signJgToken({ u: item.url, r: item.referer || '', o: item.origin || '', k: 'pl' }))}`
            : item.url;
          const yr = meta && meta.releaseInfo ? ` | ${meta.releaseInfo} |` : '';
          const title = `\u29c9 ${(meta && meta.name) || 'JAV.guru'}${yr}\n \u2318 JAV.guru \u2317 Japanese \u00b7 HLS \u2022 ${item.server}`;
          found.push({
            name: `\u25a5 ${qBadge} \u25a5`,
            title,
            description: title,
            url: playUrl,
            _src: 'JAV.guru',
            _srv: item.server,
            _lang: 'Japanese',
            _q: qNum >= 360 ? String(qNum) : '',
            behaviorHints: {
              notWebReady: false,
              isBingeable: false,
              filename: /\.m3u8/i.test(item.url) ? 'javguru.m3u8' : 'javguru.mp4',
              ...(!item.needsProxy && item.referer ? { proxyHeaders: { request: { 'User-Agent': UA, Referer: item.referer } } } : {}),
            },
          });
        }
      } catch { /* skip failed server */ }
    }));

    found.sort((a, b) => (Number(b._q) || 0) - (Number(a._q) || 0));
    if (found.length) {
      trimMap(_streamCache, 180);
      _streamCache.set(ck, { at: Date.now(), streams: found });
    }
    return found;
  });
}

module.exports = {
  BASE_URL,
  UA,
  discoverGenres,
  getGenres,
  getCatalog,
  getMeta,
  getStreams,
  parseCatalogCards,
  parseMetaFromHtml,
  parseButtonsFromPostHtml,
  decodeVoePayload,
  unpackPacker,
  signJgToken,
  verifyJgToken,
  rewriteJgM3u8,
};
