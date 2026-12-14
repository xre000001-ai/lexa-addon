'use strict';

const BASE_URL = (process.env.HUANGGUO_BASE || 'https://huangguodrama.ai').replace(/\/+$/, '');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

const CATEGORIES = [
  { name: 'Popular', path: '/en/library/?sort=popular' },
  { name: 'New', path: '/en/library/?sort=new' },
  { name: 'Library', path: '/en/library/' },
  { name: 'Chinese', path: '/en/category/chinese/' },
  { name: 'Japanese', path: '/en/category/japanese/' },
  { name: 'Harem', path: '/en/category/hougong/' },
  { name: 'Western', path: '/en/category/western/' },
  { name: 'DramaBox', path: '/en/collections/dramabox-free/' },
  { name: 'ReelShort', path: '/en/collections/reelshort-free/' },
  { name: 'ShortTV', path: '/en/collections/shorttv-free/' },
  { name: 'FlexTV', path: '/en/collections/flextv-free/' },
  { name: 'MoboReels', path: '/en/collections/moboreels-free/' },
  { name: 'NetShort', path: '/en/collections/netshort-free/' },
  { name: 'CrazyMaple', path: '/en/collections/crazymaple-free/' },
  { name: 'AI Romance', path: '/en/collections/spicy-ai-romance/' },
  { name: 'Identity Swap', path: '/en/collections/identity-swap-dramas/' },
];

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
const META_TTL = 30 * 60 * 1000;
const EP_TTL = 15 * 60 * 1000;
const _catCache = new Map();
const _metaCache = new Map();
const _epCache = new Map();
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
  if (!s) return '';
  if (s.startsWith('/_next/image')) {
    try {
      const u = new URL(s, BASE_URL);
      const inner = u.searchParams.get('url');
      if (inner) return absUrl(inner);
    } catch { /* fall through */ }
  }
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

async function fetchHtml(pathOrUrl, timeoutMs = 8000) {
  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${BASE_URL}${pathOrUrl}`;
  const res = await fetch(url, {
    headers: {
      'User-Agent': UA,
      Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.9',
      Referer: `${BASE_URL}/en/`,
    },
    redirect: 'follow',
    signal: AbortSignal.timeout(Math.max(2000, timeoutMs || 8000)),
  });
  if (!res.ok) throw new Error(`hg-http-${res.status}`);
  return res.text();
}

function extractNextF(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,"([\s\S]*?)"\]\)/g;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    try {
      chunks.push(JSON.parse(`"${m[1]}"`));
    } catch { /* ignore chunk parse errors */ }
  }
  return chunks.join('\n');
}

function extractJsonObjectAt(text, startIdx) {
  const start = text.indexOf('{', startIdx);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') { inStr = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function parseCatalogCards(html) {
  const out = [];
  const seen = new Set();
  const s = String(html || '');

  // Primary: <article class="hg-poster ... data-drama-card="169029"> ... </article>
  const artRe = /<article\b[^>]*data-drama-card="(\d+)"[^>]*>([\s\S]*?)<\/article>/gi;
  let m;
  while ((m = artRe.exec(s)) !== null) {
    const id = m[1];
    if (!id || seen.has(id)) continue;
    const body = m[2];
    const titleM = /<h3[^>]*class="[^"]*hg-poster__title[^"]*"[^>]*>[\s\S]*?<a[^>]*>([\s\S]*?)<\/a>/i.exec(body)
      || /aria-label="([^"]+)"/i.exec(body);
    const title = stripTags(titleM ? titleM[1] : '');
    if (!title) continue;
    const imgM = /<img[^>]+src="([^"]+)"/i.exec(body) || /<img[^>]+srcSet="([^"\s]+)/i.exec(body);
    const poster = imgM ? absUrl(imgM[1]) : `${BASE_URL}/covers/d/${id}.jpg`;
    const hookM = /<p[^>]*class="[^"]*hg-poster__hook[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(body);
    const metaM = /<p[^>]*class="[^"]*hg-poster__meta[^"]*"[^>]*>([\s\S]*?)<\/p>/i.exec(body);
    const epM = /<span[^>]*class="[^"]*hg-drama-card__episode[^"]*"[^>]*>([\s\S]*?)<\/span>/i.exec(body);
    const hook = stripTags(hookM ? hookM[1] : '');
    const metaLine = stripTags(metaM ? metaM[1] : '');
    const epLine = stripTags(epM ? epM[1] : '');
    seen.add(id);
    out.push({
      id: `hg:${id}`,
      type: 'series',
      name: title,
      poster: poster || undefined,
      background: poster || undefined,
      posterShape: 'poster',
      description: [metaLine, hook].filter(Boolean).join(' — ').slice(0, 500) || undefined,
      releaseInfo: epLine || undefined,
    });
  }

  // Fallback: JSON-LD ItemList + detail links if article markup absent (e.g. compact lists)
  if (!out.length) {
    const ldRe = /"@type":"ListItem"[^}]*"name":"([^"]+)"[^}]*"url":"https?:\/\/[^"]*\/en\/detail\/(\d+)\/"/g;
    while ((m = ldRe.exec(s)) !== null) {
      const title = stripTags(m[1]);
      const id = m[2];
      if (!id || !title || seen.has(id)) continue;
      seen.add(id);
      const poster = `${BASE_URL}/covers/d/${id}.jpg`;
      out.push({
        id: `hg:${id}`,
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

function normLang(srclang, label) {
  const raw = String(srclang || '').trim().toLowerCase();
  if (LANG_MAP[raw]) return LANG_MAP[raw];
  const base = raw.split(/[-_]/)[0];
  if (LANG_MAP[base]) return LANG_MAP[base];
  const l = String(label || '').trim().toLowerCase();
  if (l.includes('english')) return 'eng';
  if (l.includes('中文') || l.includes('chinese')) return 'zho';
  if (l.includes('日本語') || l.includes('japanese')) return 'jpn';
  if (l.includes('español') || l.includes('spanish')) return 'spa';
  if (l.includes('indones')) return 'ind';
  if (l.includes('рус') || l.includes('russian')) return 'rus';
  if (l.includes('العرب') || l.includes('arabic')) return 'ara';
  if (l.includes('fran') || l.includes('french')) return 'fra';
  if (l.includes('portug')) return 'por';
  if (l.includes('tiếng') || l.includes('viet')) return 'vie';
  if (l.includes('ไทย') || l.includes('thai')) return 'tha';
  return /^[a-z]{3}$/.test(base) ? base : 'und';
}

function parseDramaAndPlayerFromHtml(html, dramaId, epNum = 1) {
  const joined = extractNextF(html);
  let drama = null;
  const dIdx = joined.indexOf('"drama":{');
  if (dIdx >= 0) {
    drama = extractJsonObjectAt(joined, dIdx + 8);
  }
  if (!drama) {
    const idIdx = joined.indexOf(`"id":"${dramaId}"`);
    if (idIdx >= 0) {
      const brace = joined.lastIndexOf('{', idIdx);
      if (brace >= 0) drama = extractJsonObjectAt(joined, brace);
    }
  }

  // Extract playback src, backupSrc, and subtitles array from player props in __next_f
  let src = '';
  let backupSrc = '';
  let subtitles = [];

  const subIdx = joined.indexOf('"subtitles":[');
  if (subIdx >= 0) {
    const braceStart = joined.lastIndexOf('{', subIdx);
    const obj = braceStart >= 0 ? extractJsonObjectAt(joined, braceStart) : null;
    if (obj) {
      if (obj.src) src = String(obj.src);
      if (obj.backupSrc) backupSrc = String(obj.backupSrc);
      if (Array.isArray(obj.subtitles)) subtitles = obj.subtitles;
    }
  }

  const epList = Array.isArray(drama && drama.episodeList) ? drama.episodeList : [];
  const epObj = epList.find((x) => Number(x && x.n) === Number(epNum));
  if ((!src || /\/trailers\//i.test(src)) && epObj && epObj.video && !/\/trailers\//i.test(epObj.video)) {
    src = String(epObj.video);
  }
  if ((!src || /\/trailers\//i.test(src)) && drama && drama.video && !/\/trailers\//i.test(drama.video) && Number(epNum) <= 1) {
    src = String(drama.video);
  }
  if (!src && backupSrc) {
    src = String(backupSrc).replace(/^https:\/\/huangguo\.chat\//i, 'https://media.huangguodrama.ai/');
  }
  if (!src) {
    const m1 = /https:\/\/media\.huangguodrama\.ai\/motion\/drama-renditions\/[^"\\]+\.mp4/i.exec(joined);
    if (m1) src = m1[0];
  }
  if (!backupSrc) {
    const m2 = /https:\/\/huangguo\.chat\/motion\/drama-renditions\/[^"\\]+\.mp4/i.exec(joined);
    if (m2) backupSrc = m2[0];
  }
  if (!backupSrc && src && /media\.huangguodrama\.ai\/motion\//i.test(src)) {
    backupSrc = src.replace(/^https:\/\/media\.huangguodrama\.ai\//i, 'https://huangguo.chat/');
  }
  if (!subtitles.length) {
    const arrM = /"subtitles":(\[[^\]]*\])/.exec(joined);
    if (arrM) {
      try { subtitles = JSON.parse(arrM[1]); } catch { /* ignore */ }
    }
  }

  const normSubs = [];
  const seenSub = new Set();
  for (let i = 0; i < (subtitles || []).length; i++) {
    const sub = subtitles[i];
    if (!sub || !sub.src) continue;
    const url = absUrl(sub.src);
    if (!url || seenSub.has(url)) continue;
    seenSub.add(url);
    const lang = normLang(sub.srclang, sub.label);
    normSubs.push({
      id: `hg-${dramaId}-${String(sub.srclang || i).replace(/[^a-z0-9_-]/gi, '')}`,
      lang,
      label: String(sub.label || sub.srclang || lang),
      url,
    });
  }

  return { drama, src: absUrl(src), backupSrc: absUrl(backupSrc), subtitles: normSubs };
}

async function getCatalog(genre = '', search = '', skip = 0, timeoutMs = 8000) {
  const q = String(search || '').trim();
  const s = Math.max(0, Number(skip) || 0);
  const gName = String(genre || '').trim();

  if (q) {
    const ck = `search|${q.toLowerCase()}|${s}`;
    const hit = _catCache.get(ck);
    if (hit && Date.now() - hit.ts < CAT_TTL) return hit.items;
    return dedupe(ck, async () => {
      const html = await fetchHtml(`/en/search/?keyword=${encodeURIComponent(q)}`, timeoutMs);
      const items = parseCatalogCards(html);
      const out = s > 0 ? items.slice(s, s + 36) : items.slice(0, 36);
      trimMap(_catCache, 80);
      _catCache.set(ck, { ts: Date.now(), items: out });
      return out;
    });
  }

  const cat = CATEGORIES.find((c) => c.name.toLowerCase() === gName.toLowerCase()) || CATEGORIES[0];
  const page = Math.floor(s / 36) + 1;
  const sep = cat.path.includes('?') ? '&' : '?';
  const pagePath = page > 1 ? `${cat.path}${sep}page=${page}` : cat.path;
  const ck = `cat|${pagePath}`;
  const hit = _catCache.get(ck);
  if (hit && Date.now() - hit.ts < CAT_TTL) {
    const off = s % 36;
    return hit.items.slice(off, off + 36);
  }
  return dedupe(ck, async () => {
    const html = await fetchHtml(pagePath, timeoutMs);
    const items = parseCatalogCards(html);
    trimMap(_catCache, 80);
    _catCache.set(ck, { ts: Date.now(), items });
    const off = s % 36;
    return items.slice(off, off + 36);
  });
}

async function getMeta(rawId, timeoutMs = 8000) {
  const dramaId = String(rawId || '').replace(/^hg:/i, '').split(':')[0].trim();
  if (!/^\d+$/.test(dramaId)) return null;

  const hit = _metaCache.get(dramaId);
  if (hit && Date.now() - hit.ts < META_TTL) return hit.meta;

  return dedupe(`meta|${dramaId}`, async () => {
    let html = '';
    try {
      html = await fetchHtml(`/en/video/${dramaId}/`, timeoutMs);
    } catch {
      html = await fetchHtml(`/en/detail/${dramaId}/`, timeoutMs);
    }
    const parsed = parseDramaAndPlayerFromHtml(html, dramaId, 1);
    const d = parsed.drama || {};
    const titleMatch = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || /<title>([\s\S]*?)<\/title>/i.exec(html);
    const rawTitle = String(d.title || stripTags(titleMatch ? titleMatch[1] : '') || `Drama ${dramaId}`)
      .replace(/\s*\|\s*Huangguo.*$/i, '')
      .replace(/\s*-\s*Watch.*$/i, '')
      .trim();
    const poster = absUrl(d.cover || '') || `${BASE_URL}/covers/d/${dramaId}.jpg`;
    const epList = Array.isArray(d.episodeList) && d.episodeList.length
      ? d.episodeList
      : Array.from({ length: Math.max(1, Number(d.episodes) || 1) }, (_, idx) => ({ n: idx + 1, title: `Episode ${idx + 1}` }));

    const videos = epList.map((ep, idx) => {
      const n = Number(ep.n) || (idx + 1);
      const epThumb = ep.cover ? absUrl(ep.cover) : poster;
      return {
        id: `hg:${dramaId}:1:${n}`,
        season: 1,
        episode: n,
        name: ep.title ? `E${n} • ${ep.title}` : `Episode ${n}`,
        title: ep.title || `Episode ${n}`,
        overview: ep.desc || undefined,
        thumbnail: epThumb || undefined,
        released: d.videoPublishedAt || '',
      };
    });

    const meta = {
      id: `hg:${dramaId}`,
      type: 'series',
      name: rawTitle,
      poster,
      background: poster,
      posterShape: 'poster',
      description: String(d.desc || '').trim() || undefined,
      imdbRating: d.score ? String(d.score) : undefined,
      genres: Array.isArray(d.tags) ? d.tags.map(String) : undefined,
      releaseInfo: videos.length ? `${videos.length} episodes` : undefined,
      videos,
    };

    trimMap(_metaCache, 120);
    _metaCache.set(dramaId, { ts: Date.now(), meta });
    return meta;
  });
}

async function resolveEpisode(rawId, season = 1, ep = 1, timeoutMs = 8000) {
  const parts = String(rawId || '').replace(/^hg:/i, '').split(':');
  const dramaId = String(parts[0] || '').trim();
  const epNum = Math.max(1, Number(ep || parts[2] || parts[1] || 1) || 1);
  if (!/^\d+$/.test(dramaId)) return null;

  const ck = `${dramaId}:${epNum}`;
  const hit = _epCache.get(ck);
  if (hit && Date.now() - hit.ts < EP_TTL) return hit.data;

  return dedupe(`ep|${ck}`, async () => {
    const path = epNum <= 1 ? `/en/video/${dramaId}/` : `/en/video/${dramaId}/ep-${epNum}/`;
    const html = await fetchHtml(path, timeoutMs);
    const parsed = parseDramaAndPlayerFromHtml(html, dramaId, epNum);
    const d = parsed.drama || {};
    let title = String(d.title || '').trim();
    if (!title) {
      const m = /<h1[^>]*>([\s\S]*?)<\/h1>/i.exec(html) || /<title>([\s\S]*?)<\/title>/i.exec(html);
      title = stripTags(m ? m[1] : '').replace(/\s*\|\s*Huangguo.*$/i, '').trim() || `Drama ${dramaId}`;
    }
    const epItem = Array.isArray(d.episodeList) ? d.episodeList.find((x) => Number(x.n) === epNum) : null;
    const epTitle = epItem && epItem.title ? String(epItem.title).trim() : '';

    const data = {
      dramaId,
      title,
      epNum,
      epTitle,
      src: parsed.src,
      backupSrc: parsed.backupSrc,
      subtitles: parsed.subtitles,
    };
    trimMap(_epCache, 200);
    _epCache.set(ck, { ts: Date.now(), data });
    return data;
  });
}

async function getStreams(rawId, season = 1, ep = 1, timeoutMs = 8000) {
  const data = await resolveEpisode(rawId, season, ep, timeoutMs).catch(() => null);
  if (!data) return [];

  const epLine = `\u29e0 S1E${data.epNum}${data.epTitle ? ` \u2022 ${data.epTitle}` : ''}`;
  const subs = data.subtitles.map((s) => ({ id: s.id, lang: s.lang, url: s.url }));
  const out = [];

  const pushCard = (url, srvLabel) => {
    if (!url || !/^https?:\/\//i.test(url)) return;
    const desc = `\u29c9 ${data.title} |\n ${epLine}\n \u2318 Huangguo \u2317 Original \u2022 ${srvLabel}`;
    out.push({
      name: '\u25a5 720 \u25a5',
      title: desc,
      description: desc,
      quality: '720',
      url,
      _src: 'Huangguo',
      _srv: srvLabel,
      bingeGroup: `hg|${data.dramaId}|${srvLabel}`,
      behaviorHints: {
        notWebReady: false,
        isBingeable: true,
        filename: `huangguo-${data.dramaId}-e${data.epNum}.mp4`,
        proxyHeaders: {
          request: {
            'User-Agent': UA,
            Referer: `${BASE_URL}/en/`,
          },
        },
      },
      headers: {
        'User-Agent': UA,
        Referer: `${BASE_URL}/en/`,
      },
      ...(subs.length ? { subtitles: subs } : {}),
    });
  };

  pushCard(data.src, 'Primary');
  if (data.backupSrc && data.backupSrc !== data.src) {
    pushCard(data.backupSrc, 'Backup');
  }
  return out;
}

async function getSubtitles(rawId, season = 1, ep = 1, timeoutMs = 8000) {
  const data = await resolveEpisode(rawId, season, ep, timeoutMs).catch(() => null);
  if (!data || !Array.isArray(data.subtitles)) return [];
  return data.subtitles.map((s) => ({ id: s.id, lang: s.lang, url: s.url }));
}

module.exports = {
  CATEGORIES,
  getCatalog,
  getMeta,
  getStreams,
  getSubtitles,
  parseCatalogCards,
  parseDramaAndPlayerFromHtml,
  normLang,
};
