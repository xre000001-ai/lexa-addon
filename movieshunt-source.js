'use strict';
/* movieshunt-source.js — MoviesHunt (https://movieshunt.run + https://abhilinks.site)
 * Ported cleanly from Eclipsia/Nuvio MoviesHunt provider; extracts FSLv2, FSL, CF-Workers & PixelDrain
 * from HubCloud / VCloud links, strictly excluding 10Gbps servers.
 */

const CONFIG_URL = 'https://cdn.eclipsia.dpdns.org/config.json';
const FALLBACK_BASE = (process.env.MOVIESHUNT_BASE || 'https://movieshunt.run').replace(/\/+$/, '');
let _baseUrl = FALLBACK_BASE;
let _baseAt = 0;
const BASE_TTL = 45 * 60 * 1000;

async function resolveBaseUrl(timeoutMs = 2000) {
  if (_baseAt && Date.now() - _baseAt < BASE_TTL) return _baseUrl;
  try {
    const r = await fetch(CONFIG_URL, { headers: { 'User-Agent': PLAY_UA }, signal: AbortSignal.timeout(timeoutMs) });
    if (r.ok) {
      const j = await r.json();
      const u = j && j.movieshunt && j.movieshunt.base_url;
      if (u && /^https?:\/\//i.test(u)) {
        _baseUrl = u.replace(/\/+$/, '');
        _baseAt = Date.now();
      }
    }
  } catch {}
  return _baseUrl;
}
const UA_LIST = [
  'Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
  'Mozilla/5.0 (Linux; Android 13; SM-S918B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36',
];
const PLAY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const _cache = new Map();
const CACHE_TTL = 5 * 60 * 1000;

function trimMap(m, max) {
  while (m.size > max) m.delete(m.keys().next().value);
}

function pickUA() {
  return UA_LIST[Math.floor(Math.random() * UA_LIST.length)];
}

function isForbidden10Gbps(btnText, url) {
  const txt = String(btnText || '');
  const u = String(url || '');
  return /\b10\s*gbps\b/i.test(txt) || /\b10gbps\b/i.test(u) || /\/\/(?:pixel|gpdl)\.hubcloud\./i.test(u) || /\/re\/testzip\.php/i.test(u);
}

async function fetchText(url, referer = `${_baseUrl}/`, timeoutMs = 4500) {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': pickUA(),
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

function parseSearchResults(html, baseUrl = _baseUrl) {
  const out = [];
  const re = /<h\d[^>]*class="[^"]*entry-title[^"]*"[^>]*>([\s\S]*?)<\/h\d>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const am = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(m[1]);
    if (!am) continue;
    let href = am[1];
    if (!/^https?:\/\//i.test(href)) href = `${baseUrl}${href.startsWith('/') ? '' : '/'}${href}`;
    const title = stripTags(am[2]);
    if (title.length > 3) out.push({ title, url: href });
  }
  return out;
}

function matchHits(results, meta) {
  const want = String((meta && meta.title) || '').toLowerCase().replace(/[\u2018\u2019']/g, "'").trim();
  const wantYear = String((meta && meta.year) || '');
  const stopRe = /\b(and|&|the|a|an)\b/g;
  const wantClean = want.replace(stopRe, '').replace(/\s+/g, ' ').trim();
  const wantWords = want.split(/\s+/).filter((w) => w.length > 1);
  const scored = [];
  const seen = new Set();

  for (const doc of results) {
    if (!doc.url || seen.has(doc.url)) continue;
    seen.add(doc.url);
    const got = doc.title.toLowerCase().replace(/[\u2018\u2019']/g, "'");
    let sc = 0;
    if (got === want) sc += 100;
    else if (got.includes(want) || want.includes(got)) sc += 50;
    else {
      const gotClean = got.replace(stopRe, '').replace(/\s+/g, ' ').trim();
      if (gotClean.includes(wantClean) || wantClean.includes(gotClean)) sc += 50;
      else if (gotClean.replace(/[^a-z0-9\s]/g, '').trim() === wantClean.replace(/[^a-z0-9\s]/g, '').trim()) sc += 60;
    }
    if (sc === 0 && wantWords.length > 1) {
      const gotWords = got.split(/\s+/).filter((w) => w.length > 1);
      let hits = 0;
      for (const w of wantWords) {
        if (gotWords.some((gw) => gw === w || gw.startsWith(w) || w.startsWith(gw))) hits++;
      }
      if (hits >= Math.min(wantWords.length, 3)) sc += 50;
    }
    if (sc >= 50 && wantYear && doc.title.includes(wantYear)) sc += 10;
    if (sc >= 50) scored.push({ doc, sc });
  }
  scored.sort((a, b) => b.sc - a.sc);
  return scored.slice(0, 4).map((x) => x.doc);
}

function extractAbhilinksUrl(html) {
  const m = /<a[^>]*href="(https:\/\/abhilinks\.(?:life|site)\/[^"]+)"[^>]*class="btn"[^>]*>/i.exec(html)
    || /<a[^>]*href="(https:\/\/abhilinks\.(?:life|site)\/[^"]+)"[^>]*>/i.exec(html);
  return m ? m[1] : null;
}

function extractVcloudCodeUrl(href) {
  const m = /href\.li\/\?https:\/\/vcloud\.zip\/([a-zA-Z0-9_-]+)/i.exec(String(href || ''))
    || /https:\/\/vcloud\.zip\/([a-zA-Z0-9_-]+)/i.exec(String(href || ''));
  return m ? `https://vcloud.zip/${m[1]}` : null;
}

function extractQualityOptions(html) {
  const out = [];
  const re = /(2160|1080|720|480)[pP](?:\s+\w{1,15})?\s*\[([^\]]+)\]/g;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const q = `${m[1]}P`;
    if (q === '480P') continue;
    const win = html.slice(Math.max(0, m.index - 200), m.index + 600);
    const hc = /href="(https:\/\/hubcloud\.[^/"]+\/(?:drive|video)\/[^"]+)"/i.exec(win);
    const vc = /href="(https:\/\/href\.li\/\?https:\/\/vcloud\.zip\/[^"]+)"/i.exec(win);
    if (hc) out.push({ quality: q, size: m[2], type: 'hubcloud', url: hc[1] });
    else if (vc) out.push({ quality: q, size: m[2], type: 'vcloud', url: vc[1] });
  }
  return out;
}

function extractSeasonLinks(html) {
  const out = {};
  const re = /<h4[^>]*>([\s\S]*?)<\/h4>/gi;
  const heads = [];
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    heads.push({ inner: m[1], start: m.index, end: m.index + m[0].length });
  }
  for (let i = 0; i < heads.length; i++) {
    const sm = /Season\s+(\d+)/i.exec(heads[i].inner);
    const qm = /(\d+p)/i.exec(heads[i].inner);
    if (!sm || !qm) continue;
    const sNum = Number(sm[1]);
    const q = qm[1].toUpperCase();
    const seg = html.slice(heads[i].end, i + 1 < heads.length ? heads[i + 1].start : html.length);
    const am = /href="(https:\/\/abhilinks\.(?:life|site)\/archives\/\d+)\/?"/i.exec(seg);
    if (am) {
      if (!out[sNum]) out[sNum] = {};
      if (!out[sNum][q]) out[sNum][q] = am[1];
    }
  }
  return out;
}

function extractEpisodes(html) {
  const out = [];
  const marks = [];
  const re1 = /-:\s*Episodes?\s*:\s*(\d+)\s*:-/gi;
  let m;
  while ((m = re1.exec(String(html || ''))) !== null) marks.push({ num: Number(m[1]), idx: m.index });
  if (!marks.length) {
    const re2 = />\s*Episode\s*(\d+)\s*</gi;
    while ((m = re2.exec(String(html || ''))) !== null) marks.push({ num: Number(m[1]), idx: m.index });
  }
  for (let i = 0; i < marks.length; i++) {
    const seg = html.slice(marks[i].idx, i + 1 < marks.length ? marks[i + 1].idx : html.length);
    const links = [];
    let lm;
    const hRe = /href="(https:\/\/hubcloud\.[^/"]+\/(?:drive|video)\/[^"]+)"/gi;
    while ((lm = hRe.exec(seg)) !== null) links.push({ type: 'hubcloud', url: lm[1] });
    const vRe = /href="(https:\/\/href\.li\/\?https:\/\/vcloud\.zip\/[^"]+)"/gi;
    while ((lm = vRe.exec(seg)) !== null) {
      const vc = extractVcloudCodeUrl(lm[1]);
      if (vc) links.push({ type: 'vcloud', url: vc });
    }
    if (links.length) out.push({ number: marks[i].num, links });
  }
  return out;
}

function parseFinalLinks(html, pageUrl) {
  const out = [];
  const seen = new Set();
  const re = /<a\b[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const href = m[1].replace(/&amp;/g, '&').trim();
    const txt = stripTags(m[2]);
    if (!href || href.startsWith('javascript:') || seen.has(href)) continue;
    if (isForbidden10Gbps(txt, href)) continue;
    if (/telegram|tg\/|\.zip|\.rar/i.test(`${txt} ${href}`)) continue;

    let srv = '';
    let finalUrl = href;
    if (/cdn\.fsl-buckets\.life|r2\.cloudflarestorage|r2\.dev/i.test(href)) srv = 'FSLv2';
    else if (/hub\.(?:latent|whistle)|fsl-buckets\.life/i.test(href)) srv = 'FSL';
    else if (/workers\.dev/i.test(href)) srv = 'CF-Workers';
    else if (/pixeldrain\./i.test(href)) {
      const pm = /\/(?:u|api\/file)\/([A-Za-z0-9_-]+)/i.exec(href);
      if (!pm) continue;
      finalUrl = `https://pixeldrain.com/api/file/${pm[1]}`;
      srv = 'PixelDrain';
    } else continue;

    seen.add(finalUrl);
    const qm = /(2160|1080|720)\s*p/i.exec(txt);
    out.push({ url: finalUrl, srv, quality: qm ? `${qm[1]}P` : '', referer: pageUrl });
  }
  return out;
}

async function resolveHubcloudOrVcloud(targetUrl, type, rem) {
  const cleanUrl = String(targetUrl || '').replace(/https?:\/\/hubcloud\.(?:lol|ink|dad|art|one|foo|top)\//i, 'https://hubcloud.mov/');
  const html1 = await fetchText(cleanUrl, `${_baseUrl}/`, Math.min(3200, rem()));
  if (!html1) return [];
  let next = '';
  if (type === 'vcloud') {
    const bm = /var\s+url\s*=\s*atob\s*\(\s*atob\s*\(\s*['"]([^'"]+)['"]\s*\)\s*\)/.exec(html1);
    if (bm) {
      try { next = Buffer.from(Buffer.from(bm[1], 'base64').toString('utf8'), 'base64').toString('utf8'); } catch {}
    }
  }
  if (!next) {
    const rm = /class="[^"]*\bvd\b[^"]*"[\s\S]{0,400}?<a\b[^>]*href=["']([^"']+)["']/i.exec(html1)
      || /var\s+url\s*=\s*['"]([^'"]+)['"]/.exec(html1)
      || /id=["']download["'][^>]*href=["']([^'"]+)["']/i.exec(html1)
      || /href=["'](https?:\/\/gamerxyt\.com\/hubcloud\.php[^"']+)["']/i.exec(html1);
    if (rm) next = rm[1].replace(/&amp;/g, '&');
  }
  if (!next) return parseFinalLinks(html1, cleanUrl);
  try { next = new URL(next, cleanUrl).href; } catch {}
  const html2 = await fetchText(next, cleanUrl, Math.min(3000, rem()));
  return html2 ? parseFinalLinks(html2, next) : [];
}

async function verifyMhPlayable(url, referer, timeoutMs = 2200) {
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { 'User-Agent': PLAY_UA, Range: 'bytes=0-1023', ...(referer ? { Referer: referer } : {}) },
      redirect: 'follow',
      signal: AbortSignal.timeout(Math.max(900, timeoutMs)),
    });
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    const buf = Buffer.from(await res.arrayBuffer());
    if ((res.status !== 200 && res.status !== 206) || /text\/html|application\/json/i.test(ct) || buf.length < 4) return false;
    const head = buf.slice(0, 64).toString('utf8').trimStart();
    return !/^<(?:\!doctype|html|head|body)/i.test(head) && !/^\{/.test(head);
  } catch {
    return false;
  }
}

async function searchMoviesHunt(q, timeoutMs, baseUrl = _baseUrl) {
  // Primary: JSON /lookup.php endpoint used by modern movieshunt.run
  try {
    const res = await fetch(`${baseUrl}/lookup.php?q=${encodeURIComponent(q)}&page=1&per_page=30`, {
      headers: { 'User-Agent': pickUA(), Referer: `${baseUrl}/`, Accept: 'application/json' },
      signal: AbortSignal.timeout(Math.min(3500, timeoutMs)),
    });
    if (res.ok) {
      const j = await res.json().catch(() => null);
      const hits = Array.isArray(j && j.hits) ? j.hits : [];
      const out = [];
      for (const h of hits) {
        const title = stripTags(h && (h.post_title || h.title));
        let href = String((h && (h.permalink || h.url)) || '').trim();
        if (!title || !href) continue;
        if (!/^https?:\/\//i.test(href)) href = `${baseUrl}${href.startsWith('/') ? '' : '/'}${href}`;
        out.push({ title, url: href });
      }
      if (out.length) return out;
    }
  } catch {}
  // Fallback: SSR HTML search (strip script tags so JS templates never pollute)
  const html = await fetchText(`${baseUrl}/?s=${encodeURIComponent(q)}`, `${baseUrl}/`, Math.min(3200, timeoutMs));
  return html ? parseSearchResults(html.replace(/<script[\s\S]*?<\/script>/gi, ''), baseUrl) : [];
}

async function getMoviesHuntStreams(meta, deadlineMs) {
  if (!meta || !meta.title) return [];
  const t0 = Date.now();
  const rem = () => Math.max(900, (deadlineMs || (t0 + 9500)) - Date.now() - 120);
  const isTv = Boolean(meta.isSeries);
  const ck = `${meta.imdbId || meta.tmdbId || meta.title}|${isTv ? `${meta.season}:${meta.episode}` : 'mv'}`;
  const hit = _cache.get(ck);
  if (hit && Date.now() - hit.at < CACHE_TTL) return hit.streams;

  const baseUrl = await resolveBaseUrl(Math.min(1800, rem()));
  const clean = meta.title.replace(/[^a-zA-Z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
  const queries = [...new Set([meta.title.replace(/'/g, '').trim(), clean, clean.replace(/\s*\d{4}\s*/g, ' ').trim()].filter((q) => q.length >= 3))];

  let hits = [];
  for (const q of queries.slice(0, 2)) {
    if (rem() < 1500) break;
    const parsed = await searchMoviesHunt(q, rem(), baseUrl);
    if (parsed.length) {
      hits = matchHits(parsed, meta);
      if (hits.length) break;
    }
  }
  if (!hits.length) return [];

  for (const post of hits.slice(0, 2)) {
    if (rem() < 1800) break;
    const postHtml = await fetchText(post.url, `${baseUrl}/`, Math.min(3000, rem()));
    if (!postHtml) continue;

    const tasks = [];
    if (isTv) {
      const sNum = Number(meta.season) || 1;
      const eNum = Number(meta.episode) || 1;
      const sMap = extractSeasonLinks(postHtml);
      const abList = [];
      if (sMap[sNum]) {
        for (const [q, u] of Object.entries(sMap[sNum])) abList.push({ q, u });
      } else {
        const def = extractAbhilinksUrl(postHtml);
        if (def) abList.push({ q: '', u: def });
      }
      const abPages = await Promise.all(abList.slice(0, 3).map(async (ab) => ({
        q: ab.q,
        html: await fetchText(ab.u, post.url, Math.min(2800, rem())),
      })));
      for (const ap of abPages) {
        if (!ap.html) continue;
        const eps = extractEpisodes(ap.html).filter((ep) => ep.number === eNum);
        for (const ep of eps) {
          for (const lk of ep.links.slice(0, 3)) {
            tasks.push({ q: ap.q, size: '', type: lk.type, url: lk.url });
          }
        }
      }
    } else {
      const abUrl = extractAbhilinksUrl(postHtml);
      if (!abUrl) continue;
      const abHtml = await fetchText(abUrl, post.url, Math.min(2800, rem()));
      if (!abHtml) continue;
      for (const opt of extractQualityOptions(abHtml).slice(0, 5)) {
        const u = opt.type === 'vcloud' ? extractVcloudCodeUrl(opt.url) : opt.url;
        if (u) tasks.push({ q: opt.quality, size: opt.size, type: opt.type, url: u });
      }
    }

    if (!tasks.length) continue;
    const resolved = await Promise.all(tasks.slice(0, 6).map(async (t) => {
      if (rem() < 1000) return [];
      const links = await resolveHubcloudOrVcloud(t.url, t.type, rem);
      return links.map((lk) => ({ ...lk, quality: lk.quality || t.q, size: t.size }));
    }));

    const rawCandidates = [];
    const seenUrl = new Set();
    for (const item of resolved.flat()) {
      if (!item || !item.url || seenUrl.has(item.url) || isForbidden10Gbps(item.srv, item.url)) continue;
      seenUrl.add(item.url);
      const qNum = String(item.quality || '').replace(/[^0-9]/g, '') || '1080';
      if (Number(qNum) > 0 && Number(qNum) < 720) continue;
      rawCandidates.push({ ...item, qNum });
    }
    if (!rawCandidates.length) continue;

    rawCandidates.sort((a, b) => Number(b.qNum) - Number(a.qNum));
    const vLeft = Math.max(1000, Math.min(2200, rem()));
    const verifiedItems = [];
    await Promise.all(rawCandidates.slice(0, 8).map(async (item) => {
      if (await verifyMhPlayable(item.url, item.referer, vLeft)) verifiedItems.push(item);
    }));

    const out = [];
    const yr = meta.year ? ` | ${meta.year} |` : '';
    const epLine = isTv ? ` \u23e3 S${meta.season || 1}E${meta.episode || 1}${meta.epTitle ? ` \u2022 ${meta.epTitle}` : ''}\n` : '';
    for (const item of verifiedItems) {
      const qNum = item.qNum;
      const detail = [meta.originalLanguage || 'Multi Audio', item.size].filter(Boolean).join(' \u00b7 ');
      const title = `\u29c9 ${meta.title}${yr}\n${epLine} \u2318 MoviesHunt \u2317 ${detail} \u2022 ${item.srv}`;
      const hdrs = { 'User-Agent': PLAY_UA, ...(item.referer ? { Referer: item.referer } : {}) };
      out.push({
        name: `\u25a5 ${qNum} \u25a5`,
        title,
        description: title,
        url: item.url,
        _src: 'MoviesHunt',
        _lxSrc: 'mh',
        _srv: item.srv,
        _lang: meta.originalLanguage || 'Multi Audio',
        _q: qNum,
        quality: qNum,
        behaviorHints: {
          notWebReady: item.srv === 'CF-Workers',
          isBingeable: true,
          bingeGroup: `mh|${item.srv.toLowerCase()}|${qNum}`,
          proxyHeaders: { request: hdrs },
        },
        headers: hdrs,
      });
    }
    if (out.length) {
      out.sort((a, b) => (Number(b._q) || 0) - (Number(a._q) || 0));
      trimMap(_cache, 160);
      _cache.set(ck, { at: Date.now(), streams: out });
      return out;
    }
  }
  return [];
}

module.exports = {
  BASE_URL: FALLBACK_BASE,
  isForbidden10Gbps,
  parseSearchResults,
  extractQualityOptions,
  extractSeasonLinks,
  extractEpisodes,
  getMoviesHuntStreams,
};
