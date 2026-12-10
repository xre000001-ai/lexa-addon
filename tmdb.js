'use strict';

const TMDB_API = 'https://api.themoviedb.org/3';
const TMDB_KEY = process.env.TMDB_API_KEY || '307b7b8ef035c6aa336900aef4e203bd';
const CINEMETA_API = 'https://v3-cinemeta.strem.io/meta';

const _cache = new Map();
const _epCache = new Map();
const _inflight = new Map();
const _cineCache = new Map();
const _cineInflight = new Map();
const CACHE_TTL = 6 * 3600 * 1000;

const ISO_LANG_NAMES = {
  en: 'English', ja: 'Japanese', ko: 'Korean', hi: 'Hindi', bn: 'Bengali',
  es: 'Spanish', fr: 'French', de: 'German', zh: 'Chinese', cn: 'Chinese',
  ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada', mr: 'Marathi',
  pa: 'Punjabi', gu: 'Gujarati', ur: 'Urdu', ar: 'Arabic', tr: 'Turkish',
  ru: 'Russian', pt: 'Portuguese', it: 'Italian', th: 'Thai', id: 'Indonesian',
  vi: 'Vietnamese', tl: 'Tagalog', fa: 'Persian', pl: 'Polish', nl: 'Dutch',
  sv: 'Swedish', no: 'Norwegian', da: 'Danish', fi: 'Finnish', uk: 'Ukrainian',
};

function langNameFromIso(code) {
  const c = String(code || '').trim().toLowerCase().split(/[-_]/)[0];
  return ISO_LANG_NAMES[c] || '';
}

function trimMap(map, max = 500) {
  while (map.size >= max) map.delete(map.keys().next().value);
}

async function getJson(url, timeoutMs = 8000) {
  const maxAttempts = timeoutMs <= 2600 ? 2 : 3;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'Mozilla/5.0' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        console.log(`[tmdb] http ${res.status} ${url.split('?')[0]}`);
        return null;
      }
      return await res.json().catch(() => null);
    } catch (e) {
      if (attempt < maxAttempts - 1) {
        await new Promise((r) => setTimeout(r, 150 * (attempt + 1)));
        continue;
      }
      console.log(`[tmdb] err ${e && (e.name || e.message || e)} ${url.split('?')[0]}`);
      return null;
    }
  }
  return null;
}

async function getCinemetaJson(cineType, imdbId, timeoutMs = 1900) {
  if (!imdbId || !/^tt\d+/i.test(imdbId)) return null;
  const key = `${cineType}:${imdbId}`;
  const cached = _cineCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.data;
  const inflight = _cineInflight.get(key);
  if (inflight) return inflight;
  const p = getJson(`${CINEMETA_API}/${cineType}/${encodeURIComponent(imdbId)}.json`, timeoutMs)
    .then((data) => {
      if (data && data.meta) {
        trimMap(_cineCache, 400);
        _cineCache.set(key, { at: Date.now(), data });
      }
      return data;
    })
    .catch(() => null)
    .finally(() => {
      if (_cineInflight.get(key) === p) _cineInflight.delete(key);
    });
  _cineInflight.set(key, p);
  return p;
}

async function resolveEpTitle(tmdbId, imdbId, season, episode) {
  if (!season || !episode) return '';
  const epKey = `${tmdbId || imdbId}:${season}:${episode}`;
  const cached = _epCache.get(epKey);
  if (cached && Date.now() - cached.at < CACHE_TTL) return cached.title;

  let epTitle = '';
  if (tmdbId) {
    const epData = await getJson(
      `${TMDB_API}/tv/${tmdbId}/season/${season}/episode/${episode}?api_key=${TMDB_KEY}`,
      1200
    ).catch(() => null);
    if (epData && epData.name) epTitle = String(epData.name).trim();
  }
  if (!epTitle && imdbId && /^tt\d+/i.test(imdbId)) {
    const c = await getCinemetaJson('series', imdbId, 1500);
    const vid = c && c.meta && Array.isArray(c.meta.videos)
      ? c.meta.videos.find((v) => Number(v.season) === Number(season) && Number(v.episode) === Number(episode))
      : null;
    if (vid && (vid.title || vid.name)) epTitle = String(vid.title || vid.name).trim();
  }
  if (epTitle) {
    trimMap(_epCache, 800);
    _epCache.set(epKey, { at: Date.now(), title: epTitle });
  }
  return epTitle;
}

function parseStremioId(type, rawId) {
  let idStr = '';
  try {
    idStr = decodeURIComponent(String(rawId || '')).trim();
  } catch {
    return null;
  }
  const isSeries = type === 'series' || type === 'tv';
  const parts = idStr.split(':');
  const tmdbMatch = /^tmdb(\d+)$/i.exec(parts[0]);
  if (parts[0] === 'tmdb' && parts[1]) {
    return {
      tmdbId: parts[1],
      imdbId: null,
      isSeries,
      season: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
      episode: isSeries && parts[3] ? parseInt(parts[3], 10) : null,
    };
  }
  if (tmdbMatch) {
    return {
      tmdbId: tmdbMatch[1],
      imdbId: null,
      isSeries,
      season: isSeries && parts[1] ? parseInt(parts[1], 10) : null,
      episode: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
    };
  }
  if (/^tt\d+/i.test(parts[0])) {
    return {
      tmdbId: null,
      imdbId: parts[0],
      isSeries,
      season: isSeries && parts[1] ? parseInt(parts[1], 10) : null,
      episode: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
    };
  }
  if (/^\d+$/.test(parts[0])) {
    return {
      tmdbId: parts[0],
      imdbId: null,
      isSeries,
      season: isSeries && parts[1] ? parseInt(parts[1], 10) : null,
      episode: isSeries && parts[2] ? parseInt(parts[2], 10) : null,
    };
  }
  return null;
}

function detectIsAnimation(tmdbObj, cineMeta) {
  if (tmdbObj) {
    if (Array.isArray(tmdbObj.genre_ids) && tmdbObj.genre_ids.length) {
      return tmdbObj.genre_ids.includes(16);
    }
    if (Array.isArray(tmdbObj.genres) && tmdbObj.genres.length) {
      return tmdbObj.genres.some((g) => g && (g.id === 16 || /animation/i.test(String(g.name || ''))));
    }
  }
  if (cineMeta && Array.isArray(cineMeta.genres) && cineMeta.genres.length) {
    return cineMeta.genres.some((g) => /animation|anime/i.test(String(g || '')));
  }
  return null;
}

function seasonsFromCinemeta(videos) {
  if (!Array.isArray(videos) || !videos.length) return [];
  const counts = new Map();
  for (const v of videos) {
    const s = Number(v && v.season);
    const e = Number(v && v.episode);
    if (!Number.isFinite(s) || s <= 0 || !Number.isFinite(e) || e <= 0) continue;
    counts.set(s, (counts.get(s) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([season_number, episode_count]) => ({ season_number, episode_count }));
}

function seasonsFromTmdb(tmdbData) {
  if (!tmdbData || !Array.isArray(tmdbData.seasons)) return [];
  return tmdbData.seasons
    .filter((s) => s && Number(s.season_number) > 0 && Number(s.episode_count) > 0)
    .map((s) => ({ season_number: Number(s.season_number), episode_count: Number(s.episode_count) }))
    .sort((a, b) => a.season_number - b.season_number);
}

async function resolveMeta(type, rawId) {
  const parsed = parseStremioId(type, rawId);
  if (!parsed) return null;
  if (parsed.isSeries && (!parsed.season || !parsed.episode)) return null;

  const inflightKey = `${parsed.isSeries ? 'tv' : 'movie'}:${parsed.tmdbId || parsed.imdbId}:${parsed.season || 0}:${parsed.episode || 0}`;
  const existing = _inflight.get(inflightKey);
  if (existing) return existing;

  const job = (async () => {
    const earlyEpP = parsed.isSeries
      ? resolveEpTitle(parsed.tmdbId, parsed.imdbId, parsed.season, parsed.episode).catch(() => '')
      : Promise.resolve('');

    const cacheKey = `${parsed.isSeries ? 'tv' : 'movie'}:${parsed.tmdbId || parsed.imdbId}`;
    const cached = _cache.get(cacheKey);
    let base = cached && Date.now() - cached.at < CACHE_TTL ? cached.data : null;

    if (!base) {
      let tmdbId = parsed.tmdbId;
      let imdbId = parsed.imdbId;

      if (!tmdbId && imdbId) {
        const [find, cineEarly] = await Promise.all([
          getJson(
            `${TMDB_API}/find/${encodeURIComponent(imdbId)}?api_key=${TMDB_KEY}&external_source=imdb_id`,
            2000
          ).catch(() => null),
          getCinemetaJson(parsed.isSeries ? 'series' : 'movie', imdbId, 1900),
        ]);
        if (find) {
          const list = parsed.isSeries ? find.tv_results : find.movie_results;
          const hit = (list && list[0]) || (find.movie_results && find.movie_results[0]) || (find.tv_results && find.tv_results[0]);
          if (hit && hit.id) tmdbId = String(hit.id);
          if (hit && (hit.title || hit.name)) {
            const title = hit.title || hit.name || '';
            const originalTitle = hit.original_title || hit.original_name || title;
            const date = hit.release_date || hit.first_air_date || '';
            const names = [];
            for (const n of [title, originalTitle]) {
              if (n && !names.includes(n)) names.push(n);
            }
            const cineMeta = cineEarly && cineEarly.meta ? cineEarly.meta : null;
            base = {
              tmdbId: String(hit.id),
              imdbId,
              title,
              originalTitle,
              originalLanguage: langNameFromIso(hit.original_language),
              names,
              year: parseInt(date.slice(0, 4), 10) || parseInt(String((cineMeta && (cineMeta.releaseInfo || cineMeta.year)) || '').slice(0, 4), 10) || null,
              runtime: parsed.isSeries
                ? (parseInt(cineMeta && cineMeta.runtime, 10) || 45)
                : (parseInt(cineMeta && cineMeta.runtime, 10) || null),
              isAnimation: detectIsAnimation(hit, cineMeta),
              seasons: parsed.isSeries && cineMeta ? seasonsFromCinemeta(cineMeta.videos) : [],
            };
            if (parsed.isSeries && cineMeta && Array.isArray(cineMeta.videos)) {
              const vid = cineMeta.videos.find((v) => Number(v.season) === Number(parsed.season) && Number(v.episode) === Number(parsed.episode));
              if (vid && (vid.title || vid.name)) {
                trimMap(_epCache, 800);
                _epCache.set(`${tmdbId || imdbId}:${parsed.season}:${parsed.episode}`, { at: Date.now(), title: String(vid.title || vid.name).trim() });
              }
            }
          }
        }
        if (!base && cineEarly && cineEarly.meta && cineEarly.meta.name) {
          const cineData = cineEarly.meta;
          const yr = parseInt(String(cineData.releaseInfo || cineData.year || '').slice(0, 4), 10) || null;
          base = {
            tmdbId: tmdbId || null,
            imdbId: imdbId || cineData.imdb_id || '',
            title: cineData.name,
            originalTitle: cineData.name,
            names: [cineData.name],
            year: yr,
            runtime: parsed.isSeries ? 45 : (parseInt(cineData.runtime, 10) || null),
            isAnimation: detectIsAnimation(null, cineData),
            seasons: parsed.isSeries ? seasonsFromCinemeta(cineData.videos) : [],
          };
          if (parsed.isSeries && Array.isArray(cineData.videos)) {
            const vid = cineData.videos.find((v) => Number(v.season) === Number(parsed.season) && Number(v.episode) === Number(parsed.episode));
            if (vid && (vid.title || vid.name)) {
              trimMap(_epCache, 800);
              _epCache.set(`${tmdbId || imdbId}:${parsed.season}:${parsed.episode}`, { at: Date.now(), title: String(vid.title || vid.name).trim() });
            }
          }
        }
      }

      if (!base) {
        let tmdbData = null;
        if (tmdbId) {
          const path = parsed.isSeries
            ? `/tv/${tmdbId}?api_key=${TMDB_KEY}&append_to_response=external_ids`
            : `/movie/${tmdbId}?api_key=${TMDB_KEY}`;
          tmdbData = await getJson(`${TMDB_API}${path}`, 2000).catch(() => null);
        }

        let cineData = null;
        if ((!tmdbData || (!tmdbData.title && !tmdbData.name)) && imdbId) {
          const cineType = parsed.isSeries ? 'series' : 'movie';
          const c = await getCinemetaJson(cineType, imdbId, 2000);
          cineData = c && c.meta ? c.meta : null;
        }

        if (tmdbData && (tmdbData.title || tmdbData.name)) {
          const title = tmdbData.title || tmdbData.name || '';
          const originalTitle = tmdbData.original_title || tmdbData.original_name || title;
          const date = tmdbData.release_date || tmdbData.first_air_date || '';
          const names = [];
          for (const n of [title, originalTitle, cineData && cineData.name]) {
            if (n && !names.includes(n)) names.push(n);
          }
          base = {
            tmdbId: String(tmdbData.id || tmdbId),
            imdbId: imdbId || tmdbData.imdb_id || (tmdbData.external_ids && tmdbData.external_ids.imdb_id) || '',
            title,
            originalTitle,
            originalLanguage: langNameFromIso(tmdbData.original_language),
            names,
            year: parseInt(date.slice(0, 4), 10) || null,
            runtime: parsed.isSeries
              ? ((tmdbData.episode_run_time && tmdbData.episode_run_time[0]) || 45)
              : (tmdbData.runtime || null),
            isAnimation: detectIsAnimation(tmdbData, cineData),
            seasons: parsed.isSeries ? seasonsFromTmdb(tmdbData) : [],
          };
        } else if (cineData && cineData.name) {
          const yr = parseInt(String(cineData.releaseInfo || cineData.year || '').slice(0, 4), 10) || null;
          base = {
            tmdbId: tmdbId || null,
            imdbId: imdbId || cineData.imdb_id || '',
            title: cineData.name,
            originalTitle: cineData.name,
            names: [cineData.name],
            year: yr,
            runtime: parsed.isSeries ? 45 : (parseInt(cineData.runtime, 10) || null),
            isAnimation: detectIsAnimation(null, cineData),
            seasons: parsed.isSeries ? seasonsFromCinemeta(cineData.videos) : [],
          };
        }
      }

      if (base && parsed.isSeries && !base.seasons.length && base.tmdbId) {
        const tvFull = await getJson(`${TMDB_API}/tv/${base.tmdbId}?api_key=${TMDB_KEY}`, 1200).catch(() => null);
        if (tvFull) base.seasons = seasonsFromTmdb(tvFull);
      }

      if (base) {
        trimMap(_cache, 500);
        _cache.set(cacheKey, { at: Date.now(), data: base });
      }
    }

    if (!base) return null;
    let epTitle = await earlyEpP;
    if (!epTitle && parsed.isSeries) {
      const cachedEp = _epCache.get(`${base.tmdbId || base.imdbId}:${parsed.season}:${parsed.episode}`);
      if (cachedEp && Date.now() - cachedEp.at < CACHE_TTL) epTitle = cachedEp.title;
      else if (base.tmdbId && !parsed.tmdbId) {
        epTitle = await resolveEpTitle(base.tmdbId, base.imdbId, parsed.season, parsed.episode).catch(() => '');
      }
    }
    return {
      ...base,
      isSeries: parsed.isSeries,
      season: parsed.season,
      episode: parsed.episode,
      epTitle,
    };
  })().finally(() => {
    if (_inflight.get(inflightKey) === job) _inflight.delete(inflightKey);
  });

  _inflight.set(inflightKey, job);
  return job;
}

async function resolveMetaFast(type, rawId) {
  const parsed = parseStremioId(type, rawId);
  if (!parsed) return null;
  if (parsed.isSeries && (!parsed.season || !parsed.episode)) return null;

  const cacheKey = `${parsed.isSeries ? 'tv' : 'movie'}:${parsed.tmdbId || parsed.imdbId}`;
  const cached = _cache.get(cacheKey);
  if (cached && Date.now() - cached.at < CACHE_TTL) {
    const base = cached.data;
    const epKey = `${base.tmdbId || base.imdbId}:${parsed.season}:${parsed.episode}`;
    const cachedEp = parsed.isSeries ? _epCache.get(epKey) : null;
    if (!parsed.isSeries || (cachedEp && Date.now() - cachedEp.at < CACHE_TTL)) {
      return {
        ...base,
        isSeries: parsed.isSeries,
        season: parsed.season,
        episode: parsed.episode,
        epTitle: cachedEp ? cachedEp.title : '',
        _enrichP: Promise.resolve(),
      };
    }
    const metaObj = {
      ...base,
      isSeries: parsed.isSeries,
      season: parsed.season,
      episode: parsed.episode,
      epTitle: '',
    };
    metaObj._enrichP = resolveEpTitle(base.tmdbId, base.imdbId, parsed.season, parsed.episode)
      .then((epT) => { if (epT) metaObj.epTitle = epT; })
      .catch(() => {});
    return metaObj;
  }

  // Cold cache with IMDb ID: return as soon as EITHER TMDB /find OR Cinemeta answers (~120ms)
  // while continuing epTitle / seasons enrichment in background.
  if (!parsed.tmdbId && parsed.imdbId) {
    const tmdbFindP = getJson(
      `${TMDB_API}/find/${encodeURIComponent(parsed.imdbId)}?api_key=${TMDB_KEY}&external_source=imdb_id`,
      2600
    ).catch(() => null);
    const cineP = getCinemetaJson(parsed.isSeries ? 'series' : 'movie', parsed.imdbId, 2600).catch(() => null);

    let metaObj = null;
    const tryFromTmdb = (find) => {
      if (!find) return null;
      const list = parsed.isSeries ? find.tv_results : find.movie_results;
      const hit = (list && list[0]) || (find.movie_results && find.movie_results[0]) || (find.tv_results && find.tv_results[0]);
      if (!hit || (!hit.title && !hit.name)) return null;
      const title = hit.title || hit.name || '';
      const originalTitle = hit.original_title || hit.original_name || title;
      const date = hit.release_date || hit.first_air_date || '';
      const names = [];
      for (const n of [title, originalTitle]) if (n && !names.includes(n)) names.push(n);
      return {
        tmdbId: String(hit.id),
        imdbId: parsed.imdbId,
        title,
        originalTitle,
        originalLanguage: langNameFromIso(hit.original_language),
        names,
        year: parseInt(date.slice(0, 4), 10) || null,
        runtime: parsed.isSeries ? 45 : null,
        isAnimation: detectIsAnimation(hit, null),
        seasons: [],
        isSeries: parsed.isSeries,
        season: parsed.season,
        episode: parsed.episode,
        epTitle: '',
      };
    };
    const tryFromCine = (cine) => {
      const c = cine && cine.meta;
      if (!c || !c.name) return null;
      const yr = parseInt(String(c.releaseInfo || c.year || '').slice(0, 4), 10) || null;
      let epTitle = '';
      if (parsed.isSeries && Array.isArray(c.videos)) {
        const vid = c.videos.find((v) => Number(v.season) === Number(parsed.season) && Number(v.episode) === Number(parsed.episode));
        if (vid && (vid.title || vid.name)) epTitle = String(vid.title || vid.name).trim();
      }
      return {
        tmdbId: null,
        imdbId: parsed.imdbId || c.imdb_id || '',
        title: c.name,
        originalTitle: c.name,
        names: [c.name],
        year: yr,
        runtime: parsed.isSeries ? 45 : (parseInt(c.runtime, 10) || null),
        isAnimation: detectIsAnimation(null, c),
        seasons: parsed.isSeries ? seasonsFromCinemeta(c.videos) : [],
        isSeries: parsed.isSeries,
        season: parsed.season,
        episode: parsed.episode,
        epTitle,
      };
    };

    const fastHit = await new Promise((resolve) => {
      let settled = false;
      let tmdbDone = false;
      let cineDone = false;
      let tmdbMeta = null;
      let cineMeta = null;
      let graceTimer = null;

      const finishMerged = () => {
        if (settled) return;
        settled = true;
        if (graceTimer) clearTimeout(graceTimer);
        if (tmdbMeta && cineMeta) {
          const mergedNames = [...tmdbMeta.names];
          for (const n of cineMeta.names) if (n && !mergedNames.includes(n)) mergedNames.push(n);
          resolve({
            ...tmdbMeta,
            names: mergedNames,
            year: tmdbMeta.year || cineMeta.year,
            runtime: cineMeta.runtime || tmdbMeta.runtime,
            isAnimation: tmdbMeta.isAnimation !== null ? tmdbMeta.isAnimation : cineMeta.isAnimation,
            seasons: cineMeta.seasons && cineMeta.seasons.length ? cineMeta.seasons : tmdbMeta.seasons,
            epTitle: cineMeta.epTitle || tmdbMeta.epTitle,
          });
          return;
        }
        resolve(tmdbMeta || cineMeta || null);
      };

      tmdbFindP.then((f) => {
        tmdbDone = true;
        tmdbMeta = tryFromTmdb(f);
        if (cineDone || (tmdbMeta && !parsed.isSeries)) {
          if (cineDone) return finishMerged();
          // Give Cinemeta 60ms to attach alt name/runtime/seasons
          if (!graceTimer) graceTimer = setTimeout(finishMerged, 60);
          return;
        }
        if (tmdbMeta) {
          // Wait up to 90ms for Cinemeta seasons/epTitle/alt name
          if (!graceTimer) graceTimer = setTimeout(finishMerged, 90);
        } else if (cineDone) {
          finishMerged();
        }
      });

      cineP.then((c) => {
        cineDone = true;
        cineMeta = tryFromCine(c);
        if (tmdbDone) return finishMerged();
        if (cineMeta) {
          // Give TMDB /find up to 240ms to attach official TMDB title, tmdbId & animation genre
          if (!graceTimer) graceTimer = setTimeout(finishMerged, 240);
        }
      });
    });

    if (fastHit) {
      metaObj = fastHit;
      metaObj._tmdbP = tmdbFindP.then((f) => {
        const tm = tryFromTmdb(f);
        if (tm) {
          if (tm.tmdbId && !metaObj.tmdbId) metaObj.tmdbId = tm.tmdbId;
          if (tm.originalLanguage && !metaObj.originalLanguage) metaObj.originalLanguage = tm.originalLanguage;
          if (tm.isAnimation !== null && metaObj.isAnimation === null) metaObj.isAnimation = tm.isAnimation;
          if (tm.year && !metaObj.year) metaObj.year = tm.year;
          for (const n of tm.names || []) if (n && !metaObj.names.includes(n)) metaObj.names.push(n);
        }
        return metaObj;
      }).catch(() => metaObj);
      metaObj._enrichP = resolveMeta(type, rawId).then((full) => {
        if (!full) return;
        if (full.tmdbId && !metaObj.tmdbId) metaObj.tmdbId = full.tmdbId;
        if (full.originalLanguage && !metaObj.originalLanguage) metaObj.originalLanguage = full.originalLanguage;
        if (full.year && !metaObj.year) metaObj.year = full.year;
        if (full.runtime) metaObj.runtime = full.runtime;
        if (full.isAnimation !== null && metaObj.isAnimation === null) metaObj.isAnimation = full.isAnimation;
        if (Array.isArray(full.names)) {
          for (const n of full.names) if (n && !metaObj.names.includes(n)) metaObj.names.push(n);
        }
        if (full.originalTitle && metaObj.originalTitle === metaObj.title) metaObj.originalTitle = full.originalTitle;
        if (Array.isArray(full.seasons) && full.seasons.length && !metaObj.seasons.length) metaObj.seasons = full.seasons;
        if (full.epTitle && !metaObj.epTitle) metaObj.epTitle = full.epTitle;
      }).catch(() => {});
      return metaObj;
    }
  }

  const full = await resolveMeta(type, rawId);
  if (full) full._enrichP = Promise.resolve();
  return full;
}

module.exports = { resolveMeta, resolveMetaFast, parseStremioId };
