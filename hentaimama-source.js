'use strict';

const BASE_URL = (process.env.HENTAIMAMA_BASE || 'https://hentaimama.io').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const BASE_GENRES = [
  { name: 'All Series', path: '/hentai-series/' },
  { name: 'Uncensored', path: '/genre/uncensored/' },
  { name: '3D', path: '/genre/3d/' },
  { name: 'Anal', path: '/genre/anal/' },
  { name: 'Big Boobs', path: '/genre/big-boobs/' },
  { name: 'Blowjob', path: '/genre/blowjob/' },
  { name: 'Creampie', path: '/genre/creampie/' },
  { name: 'Fantasy', path: '/genre/fantasy/' },
  { name: 'Harem', path: '/genre/harem/' },
  { name: 'Incest', path: '/genre/incest/' },
  { name: 'Milf', path: '/genre/milf/' },
  { name: 'NTR', path: '/genre/ntr/' },
  { name: 'Rape', path: '/genre/rape/' },
  { name: 'School', path: '/genre/school/' },
  { name: 'Tentacles', path: '/genre/tentacles/' },
  { name: 'Vanilla', path: '/genre/vanilla/' },
  { name: 'Yuri', path: '/genre/yuri/' },
];

let _dynamicGenres = BASE_GENRES.slice();
let _discoverAt = 0;
let _discoverFlight = null;

const CAT_TTL = 10 * 60 * 1000;
const DISCOVER_TTL = 30 * 60 * 1000;
const META_TTL = 30 * 60 * 1000;
const _catCache = new Map();
const _metaCache = new Map();
const _inflight = new Map();

function trimMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function proxyHmImg(rawUrl, origin = '') {
  const u = String(rawUrl || '').trim();
  if (!u || !origin || !/^https?:\/\//i.test(u)) return u || undefined;
  const base = String(origin).replace(/\/+$/, '');
  if (u.startsWith(`${base}/hm/img/`)) return u;
  const extM = /\.(webp|jpe?g|png)(?:$|[?#])/i.exec(u);
  const ext = extM ? extM[1].toLowerCase() : 'jpg';
  return `${base}/hm/img/${Buffer.from(u, 'utf8').toString('base64url')}.${ext}`;
}

function wrapCatalogImages(items, origin) {
  if (!origin || !Array.isArray(items)) return items;
  return items.map((it) => {
    if (!it) return it;
    const p = proxyHmImg(it.poster, origin);
    const bg = proxyHmImg(it.background || it.poster, origin);
    return { ...it, ...(p ? { poster: p } : {}), ...(bg ? { background: bg } : {}) };
  });
}

function wrapMetaImages(meta, origin) {
  if (!meta || !origin) return meta;
  const out = { ...meta };
  if (out.poster) out.poster = proxyHmImg(out.poster, origin);
  if (out.background) out.background = proxyHmImg(out.background, origin);
  if (Array.isArray(out.videos)) {
    out.videos = out.videos.map((v) => (v && v.thumbnail ? { ...v, thumbnail: proxyHmImg(v.thumbnail, origin) } : v));
  }
  return out;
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
      headers: { 'User-Agent': UA, Referer: `${BASE_URL}/` },
      redirect: 'follow',
      signal: AbortSignal.timeout(7000),
    });
    if (!r.ok) {
      res.writeHead(r.status || 502);
      return res.end('img-upstream-' + r.status);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const ct = r.headers.get('content-type') || (/\.webp/i.test(target) ? 'image/webp' : /\.png/i.test(target) ? 'image/png' : 'image/jpeg');
    res.writeHead(200, {
      'Content-Type': ct,
      'Content-Length': buf.length,
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=3600',
    });
    return req.method === 'HEAD' ? res.end() : res.end(buf);
  } catch {
    res.writeHead(502);
    return res.end('img-proxy-error');
  }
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
  const s = decodeHtml(String(raw || '').replace(/\\\//g, '/').trim());
  if (!s || /^data:/i.test(s)) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith('//')) return `https:${s}`;
  return `${BASE_URL}${s.startsWith('/') ? '' : '/'}${s}`;
}

function dedupe(key, fn) {
  if (_inflight.has(key)) return _inflight.get(key);
  const p = Promise.resolve().then(fn).finally(() => _inflight.delete(key));
  _inflight.set(key, p);
  return p;
}

async function fetchWithRetry(url, opts = {}, timeoutMs = 9500) {
  const tStart = Date.now();
  const budget = Math.max(2500, Number(timeoutMs) || 9500);
  const attempt = async (ms) => {
    const res = await fetch(url, {
      ...opts,
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        Referer: `${BASE_URL}/`,
        ...(opts.headers || {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(2000, ms)),
    });
    if (!res.ok) throw new Error(`hm-http-${res.status}`);
    return res.text();
  };
  try {
    return await attempt(Math.min(budget, 5200));
  } catch (err) {
    const rem = budget - (Date.now() - tStart);
    if (rem >= 2200) {
      return await attempt(rem);
    }
    throw err;
  }
}

function sanitizeGenreLabel(s) {
  return String(s || '').replace(/\//g, ' & ').replace(/\s+/g, ' ').trim();
}

function extractGenresFromHtml(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="https?:\/\/[^/"]+\/genre\/([a-z0-9_-]+)\/"[^>]*>([\s\S]{1,120}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const slug = m[1].toLowerCase();
    const name = sanitizeGenreLabel(stripTags(m[2]));
    if (!slug || !name || name.length > 42 || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ name, path: `/genre/${slug}/` });
  }
  return out;
}

async function discoverGenres(force = false) {
  const now = Date.now();
  if (!force && _discoverAt && now - _discoverAt < DISCOVER_TTL) return _dynamicGenres;
  if (_discoverFlight) return _discoverFlight;
  _discoverFlight = (async () => {
    try {
      const html = await fetchWithRetry(`${BASE_URL}/hentai-series/`, {}, 7000);
      const found = extractGenresFromHtml(html);
      const merged = [BASE_GENRES[0]];
      const seen = new Set([BASE_GENRES[0].path]);
      for (const g of [...BASE_GENRES.slice(1), ...found]) {
        if (!g || !g.path || !g.name || seen.has(g.path)) continue;
        seen.add(g.path);
        merged.push({ name: sanitizeGenreLabel(g.name), path: g.path });
      }
      if (merged.length >= BASE_GENRES.length) {
        _dynamicGenres = merged.slice(0, 64);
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

function parseSeriesCards(html) {
  const out = [];
  const seen = new Set();
  const s = String(html || '');

  // Primary layout: <article class="... series-card ...">
  const parts = s.split(/<article\b[^>]*class="[^"]*\bseries-card\b[^"]*"[^>]*>/i);
  for (let i = 1; i < parts.length; i++) {
    const chunk = parts[i].slice(0, 4500);
    const linkM = /href="https?:\/\/[^/"]+\/tvshows\/([^/"]+)\/"/i.exec(chunk);
    if (!linkM) continue;
    const slug = linkM[1];
    if (!slug || seen.has(slug)) continue;

    const titleM = /<h[1-6][^>]*class="[^"]*sc-title[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
      || /\balt="([^"]+)"/i.exec(chunk);
    const title = stripTags(titleM ? titleM[1] : '');
    if (!title) continue;

    const imgM = /<img[^>]+data-src="([^"]+)"/i.exec(chunk)
      || /<img[^>]+src="([^"]+)"/i.exec(chunk);
    const poster = imgM ? absUrl(imgM[1]) : undefined;

    const ratM = /sc-btn-rating[^>]*>[\s\S]*?(\d+\.\d+)/i.exec(chunk);
    const rNum = ratM ? parseFloat(ratM[1]) : NaN;
    const rating = Number.isFinite(rNum) && rNum >= 1 && rNum <= 10 ? rNum.toFixed(1) : undefined;

    const genres = [...chunk.matchAll(/href="https?:\/\/[^/"]+\/genre\/[^/"]+\/"[^>]*>([\s\S]*?)<\/a>/gi)]
      .map((gm) => stripTags(gm[1]))
      .filter(Boolean);

    const statusM = /sc-tag-status[^>]*>([\s\S]*?)<\/span>/i.exec(chunk)
      || /(\d+\s*eps?)/i.exec(chunk);
    const rel = stripTags(statusM ? statusM[1] : '');

    seen.add(slug);
    out.push({
      id: `hm:${slug}`,
      type: 'series',
      name: title,
      poster,
      background: poster,
      posterShape: 'poster',
      imdbRating: rating,
      releaseInfo: rel || undefined,
      genres: genres.length ? genres.slice(0, 6) : undefined,
      description: [rating ? `Rating ${rating}` : '', rel, genres.slice(0, 5).join(' · ')].filter(Boolean).join(' • ') || undefined,
    });
  }

  // Fallback for search page (<article class="item ..."> or <div class="result-item">)
  if (!out.length) {
    const sParts = s.split(/<article\b[^>]*>/i);
    for (let i = 1; i < sParts.length; i++) {
      const chunk = sParts[i].slice(0, 4000);
      const linkM = /href="https?:\/\/[^/"]+\/tvshows\/([^/"]+)\/"/i.exec(chunk);
      if (!linkM) continue;
      const slug = linkM[1];
      if (!slug || seen.has(slug)) continue;
      const titleM = /<div\b[^>]*class="[^"]*title[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(chunk)
        || /\balt="([^"]+)"/i.exec(chunk);
      const title = stripTags(titleM ? titleM[1] : '');
      if (!title) continue;
      const imgM = /<img[^>]+data-src="([^"]+)"/i.exec(chunk)
        || /<img[^>]+src="([^"]+)"/i.exec(chunk);
      const poster = imgM ? absUrl(imgM[1]) : undefined;
      seen.add(slug);
      out.push({
        id: `hm:${slug}`,
        type: 'series',
        name: title,
        poster,
        background: poster,
        posterShape: 'poster',
      });
    }
  }
  return out;
}

async function getCatalog(genre, search, skip = 0, timeoutMs = 10000, origin = '') {
  await discoverGenres(false).catch(() => {});
  const page = Math.floor(Math.max(0, Number(skip) || 0) / 24) + 1;
  const q = String(search || '').trim();
  const g = String(genre || '').trim();

  let url;
  if (q) {
    const encQ = encodeURIComponent(q);
    url = page > 1 ? `${BASE_URL}/page/${page}/?s=${encQ}` : `${BASE_URL}/?s=${encQ}`;
  } else {
    const cat = _dynamicGenres.find((c) => c.name.toLowerCase() === g.toLowerCase()) || _dynamicGenres[0];
    const clean = cat.path.endsWith('/') ? cat.path : `${cat.path}/`;
    url = page > 1 ? `${BASE_URL}${clean}page/${page}/` : `${BASE_URL}${clean}`;
  }

  const hit = _catCache.get(url);
  if (hit && Date.now() - hit.at < CAT_TTL) return wrapCatalogImages(hit.items, origin);

  return dedupe(`cat:${url}`, async () => {
    let html = '';
    try {
      html = await fetchWithRetry(url, {}, timeoutMs);
    } catch (err) {
      if (page > 1) return [];
      throw err;
    }
    const items = parseSeriesCards(html);
    if (items.length) {
      trimMap(_catCache, 160);
      _catCache.set(url, { at: Date.now(), items });
    }
    return wrapCatalogImages(items, origin);
  });
}

function parseEpisodeNumber(epUrl, label, fallbackIdx) {
  const m = /(?:episode|ep|ova|part)[-_]?(\d+)(?:\/)?$/i.exec(epUrl)
    || /\b(?:Episode|Ep\.?|OVA)\s*(\d+)\b/i.exec(label)
    || /-(\d+)\/?$/.exec(epUrl);
  return m ? Number(m[1]) : fallbackIdx;
}

function parseEpAirDate(str) {
  const s = String(str || '').trim();
  if (!s) return undefined;
  const d = new Date(s);
  return Number.isFinite(d.getTime()) ? d.toISOString() : undefined;
}

const _imdbMetaCache = new Map();
const IMDB_TTL = 12 * 60 * 60 * 1000;

function normImdbTitle(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/the animation$/i, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function lookupImdbMetaForTitle(title, yearHint = '', timeoutMs = 2400) {
  const clean = normImdbTitle(title);
  if (!clean || clean.length < 2) return null;
  const key = `${clean}|${yearHint || ''}`;
  const cached = _imdbMetaCache.get(key);
  if (cached && Date.now() - cached.at < IMDB_TTL) return cached.meta;

  try {
    const q = encodeURIComponent(clean.slice(0, 80));
    const sugRes = await fetch(`https://v3.sg.media-imdb.com/suggestion/x/${q}.json`, {
      headers: { 'User-Agent': UA, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(1800, timeoutMs)),
    });
    if (!sugRes.ok) return null;
    const sug = await sugRes.json().catch(() => null);
    const items = Array.isArray(sug && sug.d) ? sug.d : [];
    const wantYr = yearHint ? Number(String(yearHint).slice(0, 4)) : 0;

    let best = null;
    let bestScore = -1;
    for (const item of items) {
      if (!item || !/^tt\d+$/i.test(String(item.id || ''))) continue;
      const got = normImdbTitle(item.l);
      if (!got) continue;
      let sc = 0;
      if (got === clean) sc += 100;
      else if (got.replace(/\s+/g, '') === clean.replace(/\s+/g, '')) sc += 90;
      else if (got.includes(clean) || clean.includes(got)) sc += 50;
      else continue;

      const kind = String(item.q || item.qid || '').toLowerCase();
      if (/tv\s*series|tv\s*mini|video|ova|short|anime/i.test(kind)) sc += 20;
      if (wantYr && item.y) {
        if (Math.abs(Number(item.y) - wantYr) <= 1) sc += 15;
        else if (Math.abs(Number(item.y) - wantYr) > 3) sc -= 30;
      }
      if (sc > bestScore) { bestScore = sc; best = item; }
    }
    if (!best || bestScore < 95) {
      trimMap(_imdbMetaCache, 300);
      _imdbMetaCache.set(key, { at: Date.now(), meta: null });
      return null;
    }

    const kind = String(best.q || best.qid || '').toLowerCase();
    const cmTypes = /tv\s*series|tv\s*mini/i.test(kind) ? ['series', 'movie'] : ['series', 'movie'];
    let cmMeta = null;
    for (const ct of cmTypes) {
      const cr = await fetch(`https://v3-cinemeta.strem.io/meta/${ct}/${best.id}.json`, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(1800, timeoutMs)),
      }).catch(() => null);
      if (cr && cr.ok) {
        const cj = await cr.json().catch(() => null);
        if (cj && cj.meta && cj.meta.name) {
          // Verify animation/anime when genres exist so homonyms (non-anime live-action movies) are not falsely linked
          const cGenres = Array.isArray(cj.meta.genres) ? cj.meta.genres.map((g) => String(g).toLowerCase()) : [];
          if (!cGenres.length || cGenres.some((g) => /anim|adult|hentai|short|ecchi|fantasy/i.test(g))) {
            cmMeta = cj.meta;
            break;
          }
        }
      }
    }

    const out = cmMeta || {
      imdb_id: best.id,
      name: best.l,
      releaseInfo: best.y ? String(best.y) : undefined,
      poster: best.i && best.i.imageUrl ? best.i.imageUrl : undefined,
    };
    if (!out.imdb_id) out.imdb_id = best.id;
    trimMap(_imdbMetaCache, 300);
    _imdbMetaCache.set(key, { at: Date.now(), meta: out });
    return out;
  } catch {
    return null;
  }
}

async function getMeta(rawId, timeoutMs = 10000, origin = '') {
  const slug = String(rawId || '').replace(/^hm:/i, '').split(':')[0].trim();
  if (!slug) return null;

  const hit = _metaCache.get(slug);
  if (hit && Date.now() - hit.at < META_TTL) return wrapMetaImages(hit.meta, origin);

  return dedupe(`meta:${slug}`, async () => {
    const html = await fetchWithRetry(`${BASE_URL}/tvshows/${encodeURIComponent(slug)}/`, {}, timeoutMs);
    const titleM = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html)
      || /<meta\s+property="og:title"\s+content="([^"]+)"/i.exec(html);
    const title = stripTags(titleM ? titleM[1] : slug).replace(/\s*-\s*HentaiMama.*$/i, '').trim() || slug;

    const imgM = /<meta\s+property="og:image"\s+content="([^"]+)"/i.exec(html)
      || /<div\b[^>]*class="[^"]*poster[^"]*"[^>]*>[\s\S]*?<img[^>]+src="([^"]+)"/i.exec(html);
    const poster = imgM ? absUrl(imgM[1]) : undefined;

    const bgM = /<meta\s+property="og:image"\s+content="([^"]+)"/i.exec(html);
    const background = bgM ? absUrl(bgM[1]) : poster;

    const descM = /<div\b[^>]*class="[^"]*wp-content[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(html)
      || /<meta\s+name="description"\s+content="([^"]+)"/i.exec(html);
    const rawDesc = stripTags(descM ? descM[1] : '');

    const ratingM = /itemprop="ratingValue"[^>]*>([\d.]+)</i.exec(html)
      || /data-rating="([\d.]+)"/i.exec(html);
    const imdbRating = ratingM ? ratingM[1] : undefined;

    const airedM = /<span>Aired<\/span>\s*<b>([^<]+)<\/b>/i.exec(html);
    const aired = stripTags(airedM ? airedM[1] : '');
    const yrM = /(?:19|20)\d{2}/.exec(aired);
    const releaseInfo = yrM ? yrM[0] : (aired || undefined);

    const studioM = /<span>Studio<\/span>\s*<b>([\s\S]*?)<\/b>/i.exec(html);
    const studio = stripTags(studioM ? studioM[1] : '');

    const durM = /<span>Duration<\/span>\s*<b>([^<]+)<\/b>/i.exec(html);
    const runtime = stripTags(durM ? durM[1] : '');

    const genres = [...new Set([...html.matchAll(/href="https?:\/\/[^/"]+\/genre\/[^/"]+\/"[^>]*>([\s\S]*?)<\/a>/gi)]
      .map((m) => stripTags(m[1]))
      .filter(Boolean))];

    const epSeen = new Map();
    // 1. Rich dt-se-item episode cards (captures full thumb, air date, rating, overview & episode number)
    const seRe = /<a\b[^>]*class="[^"]*\bdt-se-item\b[^"]*"[^>]*href="(https?:\/\/[^/"]+\/episodes\/([^/"]+)\/)"[^>]*>([\s\S]{0,6000}?)<\/a>/gi;
    let em;
    let idx = 0;
    while ((em = seRe.exec(html)) !== null) {
      const epUrl = em[1];
      const epSlug = em[2];
      const body = em[3];
      if (epSeen.has(epSlug)) continue;
      idx++;
      const numM = /class="dt-se-num"[^>]*>[^\d]*(\d+)/i.exec(body);
      const titleEm = /class="dt-se-title"[^>]*>([\s\S]*?)<\/b>/i.exec(body);
      const epTitle = stripTags(titleEm ? titleEm[1] : '');
      const epNum = numM ? Number(numM[1]) : parseEpisodeNumber(epUrl, epTitle, idx);
      const thumbM = /<img[^>]+src="([^"]+)"/i.exec(body);
      const thumb = thumbM ? absUrl(thumbM[1]) : poster;
      const dateEm = /class="dt-se-date"[^>]*>([^<]+)</i.exec(body);
      const released = parseEpAirDate(dateEm ? dateEm[1] : '');
      const epDescM = /class="dt-se-desc"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
      const epDesc = stripTags(epDescM ? epDescM[1] : '');
      const overview = (epDesc && !/no synopsis added/i.test(epDesc)) ? epDesc : undefined;
      epSeen.set(epSlug, {
        epUrl,
        epSlug,
        epNum,
        title: epTitle || `Episode ${epNum}`,
        thumbnail: thumb,
        released,
        overview,
      });
    }

    // 2. Fallback: any episode anchor (up to 6000 chars inner HTML so srcset never truncates)
    const epRe = /<a\b[^>]*href="(https?:\/\/[^/"]+\/episodes\/([^/"]+)\/)"[^>]*>([\s\S]{0,6000}?)<\/a>/gi;
    while ((em = epRe.exec(html)) !== null) {
      const epUrl = em[1];
      const epSlug = em[2];
      const inner = stripTags(em[3]);
      if (epSeen.has(epSlug)) continue;
      idx++;
      const epNum = parseEpisodeNumber(epUrl, inner, idx);
      epSeen.set(epSlug, {
        epUrl,
        epSlug,
        epNum,
        title: inner && !/watch/i.test(inner) ? inner : `Episode ${epNum}`,
        thumbnail: poster,
      });
    }

    let eps = [...epSeen.values()].sort((a, b) => a.epNum - b.epNum);
    if (!eps.length) {
      eps = [{
        epUrl: `${BASE_URL}/episodes/${slug}-episode-1/`,
        epSlug: `${slug}-episode-1`,
        epNum: 1,
        title: 'Episode 1',
        thumbnail: poster,
      }];
    }

    const videos = eps.map((ep) => ({
      id: `hm:${slug}:1:${ep.epNum}`,
      title: ep.title || `Episode ${ep.epNum}`,
      season: 1,
      episode: ep.epNum,
      thumbnail: ep.thumbnail || poster,
      ...(ep.released ? { released: ep.released } : {}),
      ...(ep.overview ? { overview: ep.overview } : {}),
      _epUrl: ep.epUrl,
    }));

    const metaBits = [
      studio ? `Studio: ${studio}` : '',
      aired ? `Aired: ${aired}` : '',
      runtime ? `Duration: ${runtime}` : '',
      imdbRating ? `Rating: ${imdbRating}/10` : '',
      rawDesc,
    ].filter(Boolean);

    const meta = {
      id: `hm:${slug}`,
      type: 'series',
      name: title,
      poster,
      background,
      posterShape: 'poster',
      ...(imdbRating ? { imdbRating } : {}),
      ...(releaseInfo ? { releaseInfo } : {}),
      ...(runtime ? { runtime } : {}),
      ...(studio ? { director: [studio] } : {}),
      description: metaBits.join(' • ') || undefined,
      genres: genres.length ? genres : undefined,
      videos,
    };

    // Enrich with IMDb/Cinemeta metadata when this catalog title exists on IMDb
    const imdbMeta = await lookupImdbMetaForTitle(title, releaseInfo || '', 2400).catch(() => null);
    if (imdbMeta) {
      if (imdbMeta.imdb_id) meta.imdb_id = imdbMeta.imdb_id;
      if (imdbMeta.imdbRating) meta.imdbRating = String(imdbMeta.imdbRating);
      if (imdbMeta.releaseInfo) meta.releaseInfo = String(imdbMeta.releaseInfo);
      if (imdbMeta.runtime) meta.runtime = String(imdbMeta.runtime);
      if (imdbMeta.logo) meta.logo = imdbMeta.logo;
      if (imdbMeta.background && !meta.background) meta.background = imdbMeta.background;
      if (imdbMeta.poster && !meta.poster) meta.poster = imdbMeta.poster;
      if (Array.isArray(imdbMeta.cast) && imdbMeta.cast.length) meta.cast = imdbMeta.cast;
      if (Array.isArray(imdbMeta.director) && imdbMeta.director.length && !meta.director) meta.director = imdbMeta.director;
      if (Array.isArray(imdbMeta.genres) && imdbMeta.genres.length) {
        meta.genres = [...new Set([...(meta.genres || []), ...imdbMeta.genres])].slice(0, 12);
      }
      if (imdbMeta.description) {
        meta.description = [metaBits.slice(0, 4).join(' • '), imdbMeta.description].filter(Boolean).join(' • ');
      }
      if (Array.isArray(imdbMeta.videos) && imdbMeta.videos.length) {
        const epByNum = new Map();
        for (const iv of imdbMeta.videos) {
          if (iv && Number(iv.season || 1) === 1 && Number(iv.episode) > 0) {
            epByNum.set(Number(iv.episode), iv);
          }
        }
        meta.videos = meta.videos.map((v) => {
          const iv = epByNum.get(v.episode);
          if (!iv) return v;
          return {
            ...v,
            title: (iv.title || iv.name || v.title),
            ...(iv.overview && !v.overview ? { overview: iv.overview } : {}),
            ...(iv.released && !v.released ? { released: iv.released } : {}),
            ...(iv.thumbnail && !v.thumbnail ? { thumbnail: iv.thumbnail } : {}),
          };
        });
      }
    }

    trimMap(_metaCache, 250);
    _metaCache.set(slug, { at: Date.now(), meta });
    return wrapMetaImages(meta, origin);
  });
}

function parseMasterVariants(m3u8Text, masterUrl) {
  const lines = String(m3u8Text || '').split(/\r?\n/);
  const variants = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i].trim();
    if (!l.startsWith('#EXT-X-STREAM-INF:')) continue;
    const next = (lines[i + 1] || '').trim();
    if (!next || next.startsWith('#')) continue;
    const resM = /RESOLUTION=\d+x(\d+)/i.exec(l);
    const bwM = /BANDWIDTH=(\d+)/i.exec(l);
    const h = resM ? Number(resM[1]) : 0;
    let abs = next;
    try { abs = new URL(next, masterUrl).toString(); } catch {}
    variants.push({ q: h || 0, bw: bwM ? Number(bwM[1]) : 0, url: abs });
  }
  variants.sort((a, b) => b.q - a.q || b.bw - a.bw);
  return variants;
}

async function probeMediaUrl(url, referer, timeoutMs = 2800) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': UA,
        Referer: referer,
        Range: 'bytes=0-1023',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(1200, timeoutMs)),
    });
    if (res.status === 200 || res.status === 206) {
      const ct = String(res.headers.get('content-type') || '').toLowerCase();
      if (/\.m3u8/i.test(url) || ct.includes('mpegurl')) {
        const body = await res.text();
        return body.includes('#EXTM3U') ? { ok: true, body } : { ok: false };
      }
      return { ok: true, ct };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

function buildPhoenixTitle(showName, epNum, serverLabel, extraInfo) {
  const sStr = String(epNum || 1).padStart(2, '0');
  const line1 = `\u29c9 ${showName}`;
  const line2 = ` \u23e3 S01E${sStr}`;
  const line3 = ` \u2318 ${serverLabel}${extraInfo ? ` \u2022 ${extraInfo}` : ''}`;
  return `${line1}\n${line2}\n${line3}`;
}

function makeStreamCard({ quality, showName, epNum, serverLabel, extraInfo, url, referer, subLabel }) {
  const qNum = Number(quality) || 0;
  const qBadge = qNum >= 720 ? String(qNum) : 'Auto';
  const title = buildPhoenixTitle(showName, epNum, serverLabel, extraInfo || subLabel);
  return {
    name: `\u25a5 ${qBadge} \u25a5`,
    title,
    description: title,
    quality: qNum >= 720 ? String(qNum) : '',
    url,
    _src: 'HentaiMama',
    _lxSrc: 'hm',
    _srv: serverLabel,
    _lang: subLabel || 'Japanese',
    behaviorHints: {
      notWebReady: false,
      bingeGroup: `hm|${serverLabel.toLowerCase().replace(/[^a-z0-9]+/g, '')}|${qBadge}`,
      proxyHeaders: {
        request: {
          'User-Agent': UA,
          Referer: referer,
        },
      },
    },
    headers: {
      'User-Agent': UA,
      Referer: referer,
    },
  };
}

async function getStreams(rawId, season = 1, episode = 1, timeoutMs = 10000) {
  const t0 = Date.now();
  const budget = Math.max(4000, Number(timeoutMs) || 10000);
  const rem = () => Math.max(1200, budget - (Date.now() - t0) - 200);

  const parts = String(rawId || '').replace(/^hm:/i, '').split(':');
  const slug = parts[0];
  const epNum = Number(parts[2] || episode || 1) || 1;
  if (!slug) return [];

  const meta = await getMeta(slug, Math.min(6000, rem())).catch(() => null);
  const showName = (meta && meta.name) || slug;
  const epEntry = meta && Array.isArray(meta.videos)
    ? meta.videos.find((v) => Number(v.episode) === epNum)
    : null;

  const candidateEpUrls = [];
  if (epEntry && epEntry._epUrl) candidateEpUrls.push(epEntry._epUrl);
  const guess1 = `${BASE_URL}/episodes/${slug}-episode-${epNum}/`;
  if (!candidateEpUrls.includes(guess1)) candidateEpUrls.push(guess1);
  if (epNum === 1) {
    const guessOva = `${BASE_URL}/episodes/${slug}-ova-episode-1/`;
    if (!candidateEpUrls.includes(guessOva)) candidateEpUrls.push(guessOva);
  }

  let epHtml = '';
  let epUrl = candidateEpUrls[0];
  for (const cu of candidateEpUrls) {
    try {
      epHtml = await fetchWithRetry(cu, {}, Math.min(4800, rem()));
      if (epHtml && (/data-post="\d+"/i.test(epHtml) || /postid-\d+/i.test(epHtml))) {
        epUrl = cu;
        break;
      }
    } catch {}
  }
  if (!epHtml) return [];

  const pidM = /data-post="(\d+)"/i.exec(epHtml) || /postid-(\d+)/i.exec(epHtml);
  if (!pidM) return [];
  const postId = pidM[1];
  const isRaw = /\braw\b/i.test((/<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(epHtml) || [])[1] || '') && !/sub/i.test(epHtml.slice(0, 4000));
  const subLabel = isRaw ? 'Japanese Raw' : 'Japanese (Eng Sub)';

  // Fetch player tabs 1..4 in parallel (typically i=1 RTMP MP4, i=2 NewJav MP4, i=3 HLS master.m3u8)
  const ajaxTabs = await Promise.all([1, 2, 3, 4].map(async (idx) => {
    const fetchTab = async (ms) => {
      const res = await fetch(`${BASE_URL}/wp-admin/admin-ajax.php`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
          'User-Agent': UA,
          Referer: epUrl,
          Origin: BASE_URL,
          'X-Requested-With': 'XMLHttpRequest',
        },
        body: new URLSearchParams({ action: 'get_player_contents', a: postId, i: String(idx) }).toString(),
        signal: AbortSignal.timeout(Math.max(1500, ms)),
      });
      if (!res.ok) throw new Error(`ajax-${res.status}`);
      return res.text();
    };
    let raw = '';
    try {
      raw = await fetchTab(Math.min(3600, rem()));
    } catch {
      if (rem() >= 2200) raw = await fetchTab(Math.min(2800, rem())).catch(() => '');
    }
    let decodedStr = raw;
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) decodedStr = arr.filter(Boolean).join('\n');
    } catch {}
    const cleaned = decodeHtml(String(decodedStr || raw).replace(/\\\//g, '/').replace(/\\"/g, '"'));
    const iframeM = /<iframe[^>]+src=["']([^"']+)["']/i.exec(cleaned);
    if (!iframeM) return null;
    return { idx, embedUrl: absUrl(iframeM[1]) };
  }));

  const embeds = ajaxTabs.filter((x) => x && x.embedUrl);
  if (!embeds.length) return [];

  const cards = [];
  const seenUrls = new Set();

  await Promise.all(embeds.map(async ({ idx, embedUrl }) => {
    if (rem() < 900) return;
    let eHtml = '';
    try {
      eHtml = await fetchWithRetry(embedUrl, { headers: { Referer: epUrl } }, Math.min(4200, rem()));
    } catch {
      return;
    }
    const flat = decodeHtml(eHtml.replace(/\\\//g, '/'));
    const m3uM = /https?:\/\/[^"'\s<>]+\.m3u8(?:\?[^"'\s<>]*)?/i.exec(flat);
    const mp4M = /https?:\/\/[^"'\s<>]+\.mp4(?:\?[^"'\s<>]*)?/i.exec(flat);

    if (m3uM && m3uM[0]) {
      const masterUrl = m3uM[0];
      const probe = await probeMediaUrl(masterUrl, embedUrl, Math.min(3000, rem()));
      if (!probe.ok || !probe.body) return;
      const variants = parseMasterVariants(probe.body, masterUrl);
      const hdVariants = variants.filter((v) => v.q >= 720);
      const chosen = hdVariants.length ? hdVariants : variants;
      if (chosen.length) {
        for (const v of chosen) {
          if (!v.url || seenUrls.has(v.url)) continue;
          seenUrls.add(v.url);
          cards.push(makeStreamCard({
            quality: v.q,
            showName,
            epNum,
            serverLabel: `HentaiMama HLS${v.q ? ` ${v.q}p` : ''}`,
            extraInfo: isRaw ? 'Raw' : 'Eng Hardsub',
            url: v.url,
            referer: `${BASE_URL}/`,
            subLabel,
          }));
        }
      } else if (!seenUrls.has(masterUrl)) {
        seenUrls.add(masterUrl);
        cards.push(makeStreamCard({
          quality: 0,
          showName,
          epNum,
          serverLabel: 'HentaiMama HLS',
          extraInfo: isRaw ? 'Raw' : 'Eng Hardsub',
          url: masterUrl,
          referer: `${BASE_URL}/`,
          subLabel,
        }));
      }
    } else if (mp4M && mp4M[0]) {
      const mp4Url = mp4M[0];
      if (seenUrls.has(mp4Url)) return;
      const probe = await probeMediaUrl(mp4Url, embedUrl, Math.min(2800, rem()));
      if (!probe.ok) return;
      seenUrls.add(mp4Url);
      const srvName = /javprovider/i.test(mp4Url) ? 'HentaiMama Mirror 2'
        : (/gdvid/i.test(mp4Url) ? 'HentaiMama MP4' : `HentaiMama S${idx}`);
      cards.push(makeStreamCard({
        quality: 0,
        showName,
        epNum,
        serverLabel: srvName,
        extraInfo: `MP4 • ${isRaw ? 'Raw' : 'Eng Hardsub'}`,
        url: mp4Url,
        referer: embedUrl,
        subLabel,
      }));
    }
  }));

  cards.sort((a, b) => (Number(b.quality) || 0) - (Number(a.quality) || 0));
  return cards;
}

module.exports = {
  BASE_URL,
  discoverGenres,
  getGenres,
  sanitizeGenreLabel,
  lookupImdbMetaForTitle,
  parseSeriesCards,
  getCatalog,
  getMeta,
  getStreams,
  handleImageProxy,
};
