'use strict';
/* moviesdrive-source.js — MoviesDrive (dynamic base via Eclipsia config -> new6.moviesdrive.cyou)
 * Extracts 2160p/1080p/720p FSL, FSLv2, PixelDrain & CF-Workers streams, strictly excluding 10Gbps.
 */

const CONFIG_URL = 'https://cdn.eclipsia.dpdns.org/config.json';
const FALLBACK_BASE = (process.env.MOVIESDRIVE_BASE || 'https://new6.moviesdrive.cyou').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

let _baseUrl = FALLBACK_BASE;
let _baseAt = 0;
const BASE_TTL = 45 * 60 * 1000;
const _cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

function trimMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function isForbidden10Gbps(btnText, url) {
  const txt = String(btnText || '');
  const u = String(url || '');
  return /\b10\s*gbps\b/i.test(txt) || /\b10gbps\b/i.test(u) || /\/\/(?:pixel|gpdl)\.hubcloud\./i.test(u) || /\/re\/testzip\.php/i.test(u);
}

async function resolveBaseUrl(timeoutMs = 2500) {
  if (_baseAt && Date.now() - _baseAt < BASE_TTL) return _baseUrl;
  try {
    const r = await fetch(CONFIG_URL, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) {
      const j = await r.json();
      const u = j && j.moviesdrive && j.moviesdrive.base_url;
      if (u && /^https?:\/\//i.test(u)) {
        _baseUrl = u.replace(/\/+$/, '');
        _baseAt = Date.now();
      }
    }
  } catch {}
  return _baseUrl;
}

async function fetchHtml(url, referer = '', timeoutMs = 4200) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
        ...(referer ? { Referer: referer } : {}),
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(1200, timeoutMs)),
    });
    if (!res.ok) return null;
    return await res.text();
  } catch {
    return null;
  }
}

function stripTags(s) {
  return String(s || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&#0?39;|&apos;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseSearchCards(html, baseUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="(https?:\/\/[^/"]+\/[^"]+)"[^>]*>([\s\S]{0,600}?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const href = m[1];
    if (!href.startsWith(baseUrl) || /\/(?:category|tag|page|wp-|author|feed)\//i.test(href) || href === `${baseUrl}/`) continue;
    const title = stripTags(m[2]);
    if (!title || title.length < 4 || seen.has(href)) continue;
    seen.add(href);
    out.push({ title, url: href });
  }
  return out;
}

function pickBestPost(cards, meta) {
  const want = String((meta && meta.title) || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const wantYr = String((meta && meta.year) || '');
  let best = null;
  let bestSc = -1;
  for (const c of cards) {
    const got = c.title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
    let sc = 0;
    if (got.includes(want)) sc += 60;
    else {
      const words = want.split(' ').filter((w) => w.length > 2);
      const hits = words.filter((w) => got.includes(w)).length;
      if (words.length && hits >= Math.ceil(words.length * 0.7)) sc += 40;
    }
    if (sc >= 40 && wantYr && c.title.includes(wantYr)) sc += 20;
    if (sc > bestSc) { bestSc = sc; best = c; }
  }
  return bestSc >= 40 ? best : null;
}

function extractQualityPages(html) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const href = m[1].replace(/&amp;/g, '&').trim();
    const txt = stripTags(m[2]);
    if (seen.has(href)) continue;
    if (!/mdrive|hubcloud|vcloud|gdflix|pixeldra/i.test(href) && !/\b(?:2160|1080|720)p?\b|\b4k\b/i.test(txt)) continue;
    if (/telegram|whatsapp|instagram|facebook|twitter|480p|360p/i.test(`${txt} ${href}`)) continue;
    if (isForbidden10Gbps(txt, href)) continue;
    seen.add(href);
    const qm = /(2160|1080|720)\s*p/i.exec(txt) || (/\b4k\b/i.test(txt) ? ['', '2160'] : null);
    const sm = /([\d.]+\s*(?:GB|MB))/i.exec(txt);
    out.push({ url: href, quality: qm ? qm[1] : '', size: sm ? sm[1] : '' });
  }
  return out;
}

function extractDirectHosts(html, pageUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const href = m[1].replace(/&amp;/g, '&').trim();
    const txt = stripTags(m[2]);
    if (isForbidden10Gbps(txt, href)) continue;
    if (/\.zip|\.rar|telegram/i.test(`${txt} ${href}`)) continue;
    let srv = '';
    let finalUrl = href;
    if (/fsl-buckets\.life|r2\.cloudflarestorage|r2\.dev/i.test(href)) srv = 'FSLv2';
    else if (/hub\.(?:latent|whistle)/i.test(href)) srv = 'FSL';
    else if (/workers\.dev/i.test(href)) srv = 'CF-Workers';
    else if (/pixeldrain\./i.test(href)) {
      const pm = /\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/i.exec(href);
      if (!pm) continue;
      finalUrl = `https://pixeldrain.dev/api/file/${pm[1]}`;
      srv = 'PixelDrain';
    } else continue;
    if (seen.has(finalUrl)) continue;
    seen.add(finalUrl);
    out.push({ url: finalUrl, srv, referer: pageUrl });
  }
  return out;
}

async function resolveTargetLink(targetUrl, baseUrl, rem) {
  const h1 = await fetchHtml(targetUrl, `${baseUrl}/`, Math.min(3000, rem()));
  if (!h1) return [];
  const direct1 = extractDirectHosts(h1, targetUrl);
  if (direct1.length) return direct1;

  // Check hubcloud/vcloud nested link
  const hcM = /href="(https:\/\/(?:hubcloud|vcloud)[^"]+)"/i.exec(h1);
  if (hcM && rem() >= 1200) {
    const h2 = await fetchHtml(hcM[1], targetUrl, Math.min(2800, rem()));
    if (!h2) return [];
    const direct2 = extractDirectHosts(h2, hcM[1]);
    if (direct2.length) return direct2;
    const red = /var\s+url\s*=\s*['"]([^'"]+)['"]/.exec(h2) || /id=["']download["'][^>]*href=["']([^'"]+)["']/i.exec(h2);
    if (red && rem() >= 1000) {
      let nu = red[1].replace(/&amp;/g, '&');
      try { nu = new URL(nu, hcM[1]).href; } catch {}
      const h3 = await fetchHtml(nu, hcM[1], Math.min(2500, rem()));
      if (h3) return extractDirectHosts(h3, nu);
    }
  }
  return [];
}

async function searchMoviesDrive(baseUrl, meta, timeoutMs) {
  const queries = [...new Set([meta.imdbId, meta.title].filter(Boolean))];
  for (const q of queries) {
    try {
      const res = await fetch(`${baseUrl}/search.php?q=${encodeURIComponent(q)}&page=1`, {
        headers: { 'User-Agent': UA, Referer: `${baseUrl}/`, Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(3200, timeoutMs)),
      });
      if (res.ok) {
        const j = await res.json().catch(() => null);
        const hits = Array.isArray(j && j.hits) ? j.hits : [];
        const out = [];
        for (const h of hits) {
          const doc = (h && h.document) || h;
          const title = stripTags(doc && (doc.post_title || doc.title));
          let href = String((doc && (doc.permalink || doc.url)) || '').trim();
          if (!title || !href) continue;
          if (!/^https?:\/\//i.test(href)) href = `${baseUrl}${href.startsWith('/') ? '' : '/'}${href}`;
          out.push({ title, url: href, imdbId: doc.imdb_id || '' });
        }
        if (out.length) return out;
      }
    } catch {}
  }
  const searchHtml = await fetchHtml(`${baseUrl}/?s=${encodeURIComponent(meta.title)}`, `${baseUrl}/`, Math.min(3400, timeoutMs));
  return searchHtml ? parseSearchCards(searchHtml.replace(/<script[\s\S]*?<\/script>/gi, ''), baseUrl) : [];
}

async function getMoviesDriveStreams(meta, deadlineMs) {
  if (!meta || !meta.title) return [];
  const t0 = Date.now();
  const rem = () => Math.max(900, (deadlineMs || (t0 + 9500)) - Date.now() - 120);
  const isTv = Boolean(meta.isSeries);
  const ck = `${meta.imdbId || meta.tmdbId || meta.title}|${isTv ? `${meta.season}:${meta.episode}` : 'mv'}`;
  const hit = _cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.streams;

  const baseUrl = await resolveBaseUrl(Math.min(2000, rem()));
  const cards = await searchMoviesDrive(baseUrl, meta, rem());
  const best = (meta.imdbId && cards.find((c) => c.imdbId === meta.imdbId)) || pickBestPost(cards, meta);
  if (!best || rem() < 1500) return [];

  const postHtml = await fetchHtml(best.url, `${baseUrl}/`, Math.min(3000, rem()));
  if (!postHtml) return [];

  const qPages = extractQualityPages(postHtml).slice(0, 5);
  if (!qPages.length) return [];

  const resolved = await Promise.all(qPages.map(async (qp) => {
    if (rem() < 1000) return [];
    const list = await resolveTargetLink(qp.url, baseUrl, rem);
    return list.map((lk) => ({ ...lk, quality: qp.quality || '1080', size: qp.size }));
  }));

  const out = [];
  const seenUrl = new Set();
  const yr = meta.year ? ` | ${meta.year} |` : '';
  const epLine = isTv ? ` \u23e3 S${meta.season || 1}E${meta.episode || 1}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}\n` : '';
  for (const item of resolved.flat()) {
    if (!item || !item.url || seenUrl.has(item.url) || isForbidden10Gbps(item.srv, item.url)) continue;
    seenUrl.add(item.url);
    const qNum = String(item.quality || '').replace(/[^0-9]/g, '') || '1080';
    const detail = [meta.originalLanguage || 'Multi Audio', item.size].filter(Boolean).join(' \u00b7 ');
    const title = `\u29c9 ${meta.title}${yr}\n${epLine} \u2318 MoviesDrive \u2317 ${detail} \u2022 ${item.srv}`;
    const hdrs = { 'User-Agent': UA, ...(item.referer ? { Referer: item.referer } : {}) };
    out.push({
      name: `\u25a5 ${qNum} \u25a5`,
      title,
      description: title,
      url: item.url,
      _src: 'MoviesDrive',
      _lxSrc: 'md',
      _srv: item.srv,
      _lang: meta.originalLanguage || 'Multi Audio',
      _q: qNum,
      quality: qNum,
      behaviorHints: {
        notWebReady: item.srv === 'CF-Workers',
        isBingeable: true,
        bingeGroup: `md|${item.srv.toLowerCase()}|${qNum}`,
        proxyHeaders: { request: hdrs },
      },
      headers: hdrs,
    });
  }
  if (out.length) {
    out.sort((a, b) => (Number(b._q) || 0) - (Number(a._q) || 0));
    trimMap(_cache, 160);
    _cache.set(ck, { at: Date.now(), streams: out });
  }
  return out;
}

module.exports = {
  CONFIG_URL,
  FALLBACK_BASE,
  isForbidden10Gbps,
  parseSearchCards,
  pickBestPost,
  extractQualityPages,
  extractDirectHosts,
  getMoviesDriveStreams,
};
