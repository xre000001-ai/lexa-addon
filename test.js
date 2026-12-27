'use strict';

const assert = require('node:assert/strict');
const { createServer, getPublicBaseUrl } = require('./server');
const { evalPassTxt, parseMasterVariants, buildSingleVariantMaster, rewriteCnoM3u8, cardsFromPlaylist } = require('./cno-source');
const { hiQuality, extractLangs, toDirectHostUrl } = require('./vega-source');
const { rewriteFliM3u8 } = require('./fli-source');
const hg = require('./huangguo-source');
const hm = require('./hentaimama-source');
const jg = require('./javguru-source');
const bk = require('./bikiniflix-source');
const mh = require('./movieshunt-source');
const md = require('./moviesdrive-source');
const { parseStremioId, resolveMetaFast } = require('./tmdb');

async function runUnitTests() {
  // 0. getPublicBaseUrl BeamUp normalization
  assert.equal(
    getPublicBaseUrl({ headers: { host: '293c2a7d7dd6-lexa', 'x-forwarded-proto': 'http' } }),
    'https://293c2a7d7dd6-lexa.baby-beamup.club'
  );
  assert.equal(
    getPublicBaseUrl({ headers: { host: '293c2a7d7dd6-lexa.baby-beamup.club', 'x-forwarded-proto': 'http' } }),
    'https://293c2a7d7dd6-lexa.baby-beamup.club'
  );
  assert.equal(
    getPublicBaseUrl({ headers: { host: 'evil.com<script>', 'x-forwarded-proto': 'javascript' } }),
    'http://evil.comscript'
  );
  assert.equal(parseStremioId('movie', '%E0%A4%A'), null);

  // 1. Cno pass.txt evaluator + variant parser + TYPE=AUDIO vmaster + m3u8 rewriter
  const tok = evalPassTxt('window.__cbTest("abc.123.xyz");', '__cbTest');
  assert.equal(tok, 'abc.123.xyz');

  const sampleMaster = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a1",NAME="Japanese",LANGUAGE="jpn",DEFAULT=YES,URI="/api/v/aud"',
    '#EXT-X-STREAM-INF:BANDWIDTH=16000000,RESOLUTION=3840x2160,CODECS="avc1.640033",VIDEO-RANGE=SDR,AUDIO="a1"',
    'https://v.lumenbox.top/v/test/3840x2160/index.m3u8',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080,CODECS="avc1.640028",VIDEO-RANGE=SDR,AUDIO="a1"',
    'https://v.lumenbox.top/v/test/1920x1080/index.m3u8',
  ].join('\n');
  const { variants, audioTracks } = parseMasterVariants(sampleMaster, 'https://dexter.pw/api/s/18/tv/95479/1/1?v=3');
  assert.equal(variants.length, 2);
  assert.equal(audioTracks.length, 1);
  assert.equal(variants[0].q, 2160);
  assert.equal(variants[1].q, 1080);

  const singleMaster = buildSingleVariantMaster(sampleMaster, 1080, 6000000);
  assert.ok(singleMaster.includes('#EXT-X-MEDIA:TYPE=AUDIO'));
  assert.ok(singleMaster.includes('1920x1080'));
  assert.ok(!singleMaster.includes('3840x2160'));

  const sampleChild = [
    '#EXTM3U',
    '#EXT-X-MAP:URI="https://v.lumenbox.top/v/test/3840x2160/init.webp"',
    '#EXTINF:6.006,',
    'https://v.lumenbox.top/v/test/3840x2160/seg-00001.webp',
  ].join('\n');
  const rewritten = rewriteCnoM3u8(sampleChild, 'https://v.lumenbox.top/v/test/3840x2160/index.m3u8', '127.0.0.1:8080', 'https://dexter.pw', 'http://127.0.0.1:7025');
  assert.ok(rewritten.includes('http://127.0.0.1:7025/cn-play/seg.mp4?t='), 'init.webp & seg-00001.webp should be proxied');

  // 2. VegaMovies quality, language & PixelDrain mapping
  assert.equal(hiQuality('Movie 4K HDR10'), 2160);
  assert.equal(hiQuality('Movie 720p Dual Audio'), 720);
  assert.equal(hiQuality('Movie 480p'), 480);
  assert.deepEqual(extractLangs('Dual Audio {Hindi-English-Tamil}'), ['Hindi', 'English', 'Tamil']);
  assert.equal(toDirectHostUrl('pixel', 'https://pixeldrain.dev/u/cL8mV4fK'), 'https://pixeldrain.dev/api/file/cL8mV4fK');

  // 3. Fli m3u8 rewriter
  const flRewritten = rewriteFliM3u8('#EXTM3U\n#EXT-X-MAP:URI="/f/init"', 'https://s.fli.cx/s/abc.m3u8', '127.0.0.1:8080', 'https://fli.cx', 'http://127.0.0.1:7025');
  assert.ok(flRewritten.includes('http://127.0.0.1:7025/fl-play/seg.mp4?t='), 'fli /f/ segment should be proxied');

  // 4. Cno cardsFromPlaylist uses meta.originalLanguage when track name missing
  const noAudioMaster = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:BANDWIDTH=6000000,RESOLUTION=1920x1080',
    'https://v.lumenbox.top/v/test/1920x1080/index.m3u8',
  ].join('\n');
  const koCards = cardsFromPlaylist({
    srvNum: 1,
    srvMeta: { label: 'Server 1', note: '' },
    masterText: noAudioMaster,
    masterUrl: 'https://dexter.pw/api/s/1/tv/93405/1/1',
    px: 'direct',
    origin: 'https://dexter.pw',
    meta: { title: 'Squid Game', year: 2021, tmdbId: '93405', isSeries: true, season: 1, episode: 1, epTitle: '', originalLanguage: 'Korean' },
    subtitles: [],
    publicBaseUrl: 'http://127.0.0.1:7025',
  });
  assert.equal(koCards[0]._lang, 'Korean');

  const squidMeta = await resolveMetaFast('series', 'tt10919420:1:1');
  assert.equal(squidMeta && squidMeta.originalLanguage, 'Korean');

  // 5. HuangguoAI unit checks (huangguoai.com/en/ HTML card parsing + AES cover decrypt)
  const hgSampleHtml = `<div class="hg-drama-card" data-track-item-id="10438" data-track-item-name="Wolf King"><div class="hg-drama-card__cover"><a class="hg-drama-card__cover-link" href="/en/video/10438/"><img src="/static/web/images/cover-placeholder.png" data-src="https://pic.hfdqcn.cn/upload_01/10438.jpg" alt="Wolf King" /></a><span class="hg-drama-card__score">9.1</span><span class="hg-drama-card__episode">Ep. 7</span></div><div class="hg-drama-card__body"><h3 class="hg-drama-card__title"><a href="/en/video/10438/">Wolf King</a></h3><div class="hg-drama-card__tags"><a class="hg-tag" href="/en/tag/qihuan/">Fantasy</a></div></div></div>`;
  const hgCards = hg.parseDramaCards(hgSampleHtml, 'http://127.0.0.1:7025');
  assert.equal(hgCards.length, 1);
  assert.equal(hgCards[0].id, 'hg:10438');
  assert.ok(hgCards[0].poster.startsWith('http://127.0.0.1:7025/hg/img/'));
  assert.equal(hgCards[0].name, 'Wolf King');
  const plainJpg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01]);
  assert.equal(hg.decryptCover(plainJpg).ct, 'image/jpeg');

  // 6. BikiniFlix, MoviesHunt, MoviesDrive, HentaiMama catalog/IMDb & JAV.guru unit checks
  const plainM3u = Buffer.from('#EXTM3U\n#EXTINF:6,\nseg.ts\n', 'utf8');
  assert.equal(bk.decodePngXorA5(plainM3u).toString('utf8'), plainM3u.toString('utf8'));
  const fakePng = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(2955, 0), Buffer.from(Buffer.from('#EXTM3U\n').map((b) => b ^ 0xa5))]);
  assert.equal(bk.decodePngXorA5(fakePng).toString('utf8'), '#EXTM3U\n');
  assert.ok(bk.rewriteBkM3u8('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000,RESOLUTION=1920x1080\nchild.m3u8', 'https://media.bikiniflix.xyz/asset/bikini1/m.m3u8', 'https://lexa.example', 'png-xor-a5').includes('https://lexa.example/bk-play/pl.m3u8?t='));

  assert.equal(mh.isForbidden10Gbps('Server : 10Gbps', 'https://pixel.hubcloud.mov/x'), true);
  assert.equal(md.isForbidden10Gbps('Download', 'https://gpdl.hubcloud.mov/x'), true);
  assert.equal(hm.sanitizeGenreLabel('Yandere/Psychopath'), 'Yandere & Psychopath');
  assert.ok(!hm.getGenres().some((g) => g.name.includes('/')));

  console.log('Unit tests passed!');
}

function assertPhoenixCardFormat(s, isSeries) {
  const lines = String(s.title || '').split('\n');
  assert.ok(/^\u25a5 (?:\d{3,4}|Auto) \u25a5$/.test(s.name), `Bad name badge: ${s.name}`);
  assert.ok(lines[0] && lines[0].startsWith('\u29c9 '), `Missing title line: ${s.title}`);
  if (isSeries) {
    assert.ok(lines[1] && lines[1].startsWith(' \u23e3 S'), `Missing episode line: ${s.title}`);
    assert.ok(lines[2] && lines[2].startsWith(' \u2318 '), `Missing source line: ${s.title}`);
  } else {
    assert.ok(lines[1] && lines[1].startsWith(' \u2318 '), `Missing source line: ${s.title}`);
  }
}

async function runLiveE2E() {
  const srv = createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const port = srv.address().port;
  const base = `http://127.0.0.1:${port}`;
  try {
    const h = await fetch(`${base}/_health`).then((r) => r.json());
    assert.equal(h.ok, 1);
    assert.equal(h.alwaysProxy, true);
    console.log('Health initial pools:', JSON.stringify({
      cno: h.pools.cno.goodCount,
      vega: h.pools.vega.goodCount,
      fli: h.pools.fli.goodCount,
    }));

    // 1. Test Inception (tt1375666) across ALL 6 movie sources: Cno, Vega, Fli, BikiniFlix, MoviesHunt, MoviesDrive!
    const mv = await fetch(`${base}/stream/movie/tt1375666.json?tmo=11000`).then((r) => r.json());
    const cnMv = mv.streams.filter((s) => s._lxSrc === 'cn');
    const vgMv = mv.streams.filter((s) => s._lxSrc === 'vg');
    const flMv = mv.streams.filter((s) => s._lxSrc === 'fl');
    const bkMv = mv.streams.filter((s) => s._lxSrc === 'bk');
    const mhMv = mv.streams.filter((s) => s._lxSrc === 'mh');
    const mdMv = mv.streams.filter((s) => s._lxSrc === 'md');
    console.log(`Inception streams -> total=${mv.streams.length}, cno=${cnMv.length}, vega=${vgMv.length}, fli=${flMv.length}, bk=${bkMv.length}, mh=${mhMv.length}, md=${mdMv.length}`);
    assert.ok(cnMv.length >= 3, 'Expected >= 3 Cno streams');
    assert.ok(vgMv.length >= 2, 'Expected >= 2 VegaMovies streams');
    assert.ok(flMv.length >= 2, 'Expected >= 2 Fli streams');
    assert.ok(bkMv.length >= 1, 'Expected >= 1 BikiniFlix stream');
    assert.ok(mhMv.length >= 1, 'Expected >= 1 MoviesHunt stream');
    const dkMd = await require('./moviesdrive-source').getMoviesDriveStreams({ title: 'The Dark Knight', year: '2008', imdbId: 'tt0468569', isSeries: false }, Date.now() + 9000);
    assert.ok(mdMv.length >= 1 || dkMd.length >= 1, 'Expected >= 1 MoviesDrive movie stream');
    assert.ok(!vgMv.some((s) => /10\s*gbps/i.test(String(s._srv || s.title || ''))), 'Expected no 10Gbps VegaMovies streams');
    assert.ok(!mhMv.some((s) => /10\s*gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(`${s.title} ${s.url}`)), 'Expected no 10Gbps MoviesHunt streams');
    assert.ok(!mdMv.some((s) => /10\s*gbps|pixel\.hubcloud|gpdl\.hubcloud|testzip\.php/i.test(`${s.title} ${s.url}`)), 'Expected no 10Gbps MoviesDrive streams');
    for (const s of mv.streams) assertPhoenixCardFormat(s, false);
    const bkM3u = await fetch(bkMv[0].url, { signal: AbortSignal.timeout(8000) }).then((r) => r.text());
    assert.ok(bkM3u.includes('#EXTM3U') && bkM3u.includes('/bk-play/'), 'Expected proxied /bk-play/ m3u8 playlist');

    // Verify Cno m3u8 + init segment playback via proxy!
    const cnFirst = cnMv[0];
    const m3uRes = await fetch(cnFirst.url, { signal: AbortSignal.timeout(10000) });
    assert.equal(m3uRes.status, 200);
    const m3uTxt = await m3uRes.text();
    assert.ok(m3uTxt.includes('#EXTM3U'), 'Expected valid Cno child m3u8');
    const initMatch = /URI="([^"]+)"/.exec(m3uTxt);
    assert.ok(initMatch, 'Expected rewritten #EXT-X-MAP URI');
    const segRes = await fetch(initMatch[1], { signal: AbortSignal.timeout(10000) });
    assert.equal(segRes.status, 200);
    const segBuf = Buffer.from(await segRes.arrayBuffer());
    assert.ok(segBuf.length > 100, 'Expected Cno fMP4 init segment bytes');
    console.log(`Cno live playback verified: ${cnFirst.quality}p init=${segBuf.length}B`);

    // Verify Fli m3u8 + segment + subtitle playback via proxy (graceful skip if s.fli.cx CDN is CF-challenged)
    const flFirst = flMv[0];
    const flM3uRes = await fetch(flFirst.url, { signal: AbortSignal.timeout(10000) });
    if (flM3uRes.status === 502) {
      console.log('[SKIP] Fli child CDN (s.fli.cx) currently CF-challenged (502)');
    } else {
      assert.equal(flM3uRes.status, 200);
      const flM3uTxt = await flM3uRes.text();
      assert.ok(flM3uTxt.includes('#EXTM3U'), 'Expected valid Fli child m3u8');
      const flSegMatch = /URI="([^"]+)"/.exec(flM3uTxt) || /^(http[^\s]+)$/m.exec(flM3uTxt);
      assert.ok(flSegMatch, 'Expected Fli segment URI');
      const flSegRes = await fetch(flSegMatch[1], { headers: { Range: 'bytes=0-511' }, signal: AbortSignal.timeout(10000) });
      assert.ok(flSegRes.status === 200 || flSegRes.status === 206, `Unexpected Fli seg status ${flSegRes.status}`);
      const flSegBuf = Buffer.from(await flSegRes.arrayBuffer());
      assert.ok(flSegBuf.length > 0, 'Expected Fli segment bytes');
      console.log(`Fli live playback verified: ${flFirst._srv} ${flFirst.quality}p bytes=${flSegBuf.length}`);
      if (flFirst.subtitles && flFirst.subtitles.length) {
        const fsubRes = await fetch(flFirst.subtitles[0].url, { signal: AbortSignal.timeout(10000) });
        assert.equal(fsubRes.status, 200);
        assert.ok((await fsubRes.text()).includes('WEBVTT'), 'Expected Fli WEBVTT subtitle');
        console.log(`Fli subtitle proxy verified (${flFirst.subtitles.length} tracks)`);
      }
    }

    // Verify VegaMovies MKV Range/stream playback via proxy (read first chunk cleanly even if server returns 200 full stream)
    const vgFirst = vgMv.find((s) => /FSLv2|PixelDrain/i.test(s._srv)) || vgMv[0];
    const vgAc = new AbortController();
    const vgT = setTimeout(() => vgAc.abort(), 15000);
    const vgRes = await fetch(vgFirst.url, { headers: { Range: 'bytes=0-511' }, signal: vgAc.signal });
    assert.ok(vgRes.status === 206 || vgRes.status === 200, `Unexpected Vega status ${vgRes.status}`);
    const reader = vgRes.body.getReader();
    const firstChunk = await reader.read();
    await reader.cancel().catch(() => {});
    clearTimeout(vgT);
    assert.ok(firstChunk.value && firstChunk.value.length > 0, 'Expected Vega stream bytes');
    console.log(`VegaMovies live playback verified: ${vgFirst._srv} ${vgFirst.quality}p status=${vgRes.status} bytes=${firstChunk.value.length}`);

    // 2. Test Anime: Jujutsu Kaisen S01E01 (tt12343534:1:1) — Cno servers 18/19/22/23 + Fli!
    const anime = await fetch(`${base}/stream/series/tt12343534:1:1.json?tmo=12000`, { signal: AbortSignal.timeout(15000) }).then((r) => r.json());
    const cnAni = anime.streams.filter((s) => s._lxSrc === 'cn');
    const flAni = anime.streams.filter((s) => s._lxSrc === 'fl');
    console.log(`JJK Anime S01E01 -> total=${anime.streams.length}, cno=${cnAni.length}, fli=${flAni.length}`);
    assert.ok(cnAni.length >= 4, 'Expected Cno anime servers (18/19/22/23)');
    assert.ok(cnAni.some((s) => /Server (?:18|22)/i.test(s._srv) && /Japanese/i.test(s._lang)), 'Expected Cno Server 18/22 Japanese Sub');
    assert.ok(cnAni.some((s) => /Server (?:19|23)/i.test(s._srv) && /English/i.test(s._lang)), 'Expected Cno Server 19/23 English Dub');
    for (const s of anime.streams) assertPhoenixCardFormat(s, true);

    // Verify Cno Server 18 (or 22) playlist + segment!
    const srv18 = cnAni.find((s) => /Server 18/i.test(s._srv));
    const srvJp = srv18 || cnAni.find((s) => /Japanese/i.test(s._lang));
    const vmRes = await fetch(srvJp.url, { signal: AbortSignal.timeout(10000) });
    assert.equal(vmRes.status, 200);
    const vmTxt = await vmRes.text();
    if (srv18) {
      assert.ok(vmTxt.includes('#EXT-X-MEDIA:TYPE=AUDIO'), 'Expected preserved #EXT-X-MEDIA:TYPE=AUDIO');
      const audUri = /TYPE=AUDIO[^\n]*URI="([^"]+)"/.exec(vmTxt);
      assert.ok(audUri, 'Expected proxied audio playlist URI');
      const audChild = await fetch(audUri[1], { signal: AbortSignal.timeout(10000) });
      assert.equal(audChild.status, 200);
      const audTxt = await audChild.text();
      assert.ok(audTxt.includes('#EXTM3U'), 'Expected valid audio child m3u8');
      const firstTs = /^(http[^\s]+)$/m.exec(audTxt);
      assert.ok(firstTs, 'Expected proxied audio segment URI');
      const tsRes = await fetch(firstTs[1], { headers: { Range: 'bytes=0-511' }, signal: AbortSignal.timeout(10000) });
      assert.ok(tsRes.status === 200 || tsRes.status === 206, `Unexpected anime ts status ${tsRes.status}`);
      console.log(`Cno Anime Server 18 playback (audio+video+ts) verified: status=${tsRes.status}`);
    } else {
      assert.ok(vmTxt.includes('#EXTM3U'), 'Expected valid Japanese m3u8');
      console.log(`Cno Anime Japanese playback (${srvJp._srv}) verified`);
    }

    // 3. Test Breaking Bad S01E01 (tt0903747:1:1) & Dark S01E01 (tt5753856:1:1 for VegaMovies TV)
    const tv = await fetch(`${base}/stream/series/tt0903747:1:1.json?tmo=9500`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json());
    const cnTv = tv.streams.filter((s) => s._lxSrc === 'cn');
    const vgTv = tv.streams.filter((s) => s._lxSrc === 'vg');
    const flTv = tv.streams.filter((s) => s._lxSrc === 'fl');
    const mdTv = tv.streams.filter((s) => s._lxSrc === 'md');
    console.log(`Breaking Bad S01E01 -> total=${tv.streams.length}, cno=${cnTv.length}, vega=${vgTv.length}, fli=${flTv.length}, md=${mdTv.length}`);
    assert.ok(cnTv.length >= 2, 'Expected Cno TV episode streams');
    assert.ok(flTv.length >= 2, 'Expected Fli TV episode streams');
    assert.ok(mdTv.length >= 1, 'Expected MoviesDrive TV episode streams');
    const vgCfg = Buffer.from(JSON.stringify({ cn: 0, vg: 1, fl: 0, bk: 0, mh: 0, md: 0, hg: 0, hm: 0, jg: 0 })).toString('base64url');
    const darkTv = await fetch(`${base}/cfg/${vgCfg}/stream/series/tt5753856:1:1.json?tmo=9500`, { signal: AbortSignal.timeout(12000) }).then((r) => r.json());
    const darkVg = darkTv.streams.filter((s) => s._lxSrc === 'vg');
    console.log(`Dark S01E01 VegaMovies -> ${darkVg.length}`);
    assert.ok(darkVg.length >= 1, 'Expected VegaMovies TV episode streams');
    assert.ok(!darkVg.some((s) => /10\s*gbps/i.test(String(s._srv || s.title || ''))), 'Expected no 10Gbps VegaMovies TV streams');
    for (const s of [...tv.streams, ...darkVg]) assertPhoenixCardFormat(s, true);

    // 4. Test Huangguo Drama (huangguoai.com/en/) catalog, rankings, meta, stream, and decrypted poster HTTP routes!
    const hgMan = await fetch(`${base}/manifest.json`).then((r) => r.json());
    assert.ok(hgMan.catalogs.some((c) => c.id === 'huangguo'), 'Manifest missing huangguo catalog');
    assert.ok(hgMan.catalogs.some((c) => c.id === 'hentaimama'), 'Manifest missing hentaimama catalog');
    const hgCat = await fetch(`${base}/catalog/series/huangguo/genre=Urban.json`).then((r) => r.json());
    assert.ok(Array.isArray(hgCat.metas) && hgCat.metas.length >= 40, `Expected >=40 Urban dramas (2 pages), got ${hgCat.metas.length}`);
    const hgHot = await fetch(`${base}/catalog/series/huangguo/genre=Hot%20Rankings.json`).then((r) => r.json());
    assert.ok(Array.isArray(hgHot.metas) && hgHot.metas.length >= 20, `Expected >=20 Hot Rankings dramas, got ${hgHot.metas.length}`);
    const hgSearch = await fetch(`${base}/catalog/series/huangguo/search=wolf.json`).then((r) => r.json());
    assert.ok(Array.isArray(hgSearch.metas) && hgSearch.metas.length >= 1, 'Expected search results for wolf');
    const sampleId = hgCat.metas[0].id;
    const hgMeta = await fetch(`${base}/meta/series/${encodeURIComponent(sampleId)}.json`).then((r) => r.json());
    assert.ok(hgMeta.meta && Array.isArray(hgMeta.meta.videos) && hgMeta.meta.videos.length >= 1, 'Expected episodes in huangguo meta');
    const imgRes = await fetch(hgMeta.meta.poster);
    assert.equal(imgRes.status, 200);
    const imgBuf = Buffer.from(await imgRes.arrayBuffer());
    assert.ok(imgBuf.length > 1000 && (imgBuf[0] === 0xff || imgBuf[0] === 0x89 || imgBuf.subarray(0, 4).toString('ascii') === 'RIFF'), 'Expected decrypted image bytes');
    const hgStr = await fetch(`${base}/stream/series/${encodeURIComponent(sampleId + ':1:1')}.json`).then((r) => r.json());
    assert.ok(Array.isArray(hgStr.streams) && hgStr.streams.length >= 1, 'Expected streams for huangguo ep 1');
    assertPhoenixCardFormat(hgStr.streams[0], true);
    const hgM3u8 = await fetch(hgStr.streams[0].url).then((r) => r.text());
    assert.ok(hgM3u8.includes('#EXTM3U'), 'Expected valid proxied m3u8 playlist');
    console.log(`Huangguo Drama E2E verified: urban=${hgCat.metas.length}, hot=${hgHot.metas.length}, search=${hgSearch.metas.length}, eps=${hgMeta.meta.videos.length}, streams=${hgStr.streams.length}, genres=${hgMan.catalogs[0].extra[0].options.length}`);

    // 5. Test HentaiMama (hentaimama.io) catalog, genre, search, meta, and live HLS/MP4 stream extraction!
    const hmCat = await fetch(`${base}/catalog/series/hentaimama/genre=Uncensored.json`).then((r) => r.json());
    assert.ok(Array.isArray(hmCat.metas) && hmCat.metas.length >= 15, `Expected >=15 Uncensored HentaiMama series, got ${hmCat.metas.length}`);
    const hmSearch = await fetch(`${base}/catalog/series/hentaimama/search=shitai.json`).then((r) => r.json());
    assert.ok(Array.isArray(hmSearch.metas) && hmSearch.metas.length >= 1, 'Expected HentaiMama search results');
    const hmId = hmSearch.metas[0].id;
    const hmMeta = await fetch(`${base}/meta/series/${encodeURIComponent(hmId)}.json`).then((r) => r.json());
    assert.ok(hmMeta.meta && Array.isArray(hmMeta.meta.videos) && hmMeta.meta.videos.length >= 1, 'Expected HentaiMama episode list');
    const hmStr = await fetch(`${base}/stream/series/${encodeURIComponent(hmMeta.meta.videos[0].id)}.json`).then((r) => r.json());
    assert.ok(Array.isArray(hmStr.streams) && hmStr.streams.length >= 1, 'Expected >=1 live HentaiMama stream');
    for (const s of hmStr.streams) assertPhoenixCardFormat(s, true);
    const hmHls = hmStr.streams.find((s) => /\.m3u8/i.test(s.url));
    if (hmHls) {
      const m3u = await fetch(hmHls.url, { headers: hmHls.headers || {} }).then((r) => r.text());
      assert.ok(m3u.includes('#EXTM3U'), 'Expected valid HentaiMama HLS playlist');
    }
    // Verify HentaiMama all 4 episodes + TMDB-style metadata on bonyuu-chan-wa-dashitai
    const hmBonMeta = await fetch(`${base}/meta/series/hm:bonyuu-chan-wa-dashitai.json`).then((r) => r.json());
    assert.ok(hmBonMeta.meta && hmBonMeta.meta.videos.length === 4, `Expected all 4 episodes for bonyuu-chan-wa-dashitai, got ${hmBonMeta.meta && hmBonMeta.meta.videos.length}`);
    assert.ok(hmBonMeta.meta.imdbRating, 'Expected TMDB-style imdbRating on HentaiMama meta');
    assert.ok(hmBonMeta.meta.videos[0].released, 'Expected episode released air date on HentaiMama meta');

    // Verify Huangguo ?page=N pagination returns unique items on Latest page 2
    const hgP1 = await fetch(`${base}/catalog/series/huangguo/genre=Latest.json`).then((r) => r.json());
    const hgP2 = await fetch(`${base}/catalog/series/huangguo/genre=Latest&skip=48.json`).then((r) => r.json());
    assert.ok(hgP1.metas.length >= 20 && hgP2.metas.length >= 20, 'Expected >=20 items on Huangguo Latest p1 & p2');
    assert.ok(!hgP2.metas.every((m) => hgP1.metas.some((x) => x.id === m.id)), 'Expected Huangguo page 2 to return distinct items');

    console.log(`HentaiMama E2E verified: uncensored=${hmCat.metas.length}, search=${hmSearch.metas.length}, eps=${hmMeta.meta.videos.length}, bonyuuEps=${hmBonMeta.meta.videos.length}, streams=${hmStr.streams.length}, genres=${hm.getGenres().length}`);

    // 6. Test JAV.guru (jav.guru) catalog, pagination, search, TMDB-style meta & live proxied HLS stream playback!
    assert.ok(hgMan.catalogs.some((c) => c.id === 'javguru'), 'Manifest missing javguru catalog');
    const jgP1 = await fetch(`${base}/catalog/movie/javguru/genre=Latest.json`).then((r) => r.json());
    const jgP2 = await fetch(`${base}/catalog/movie/javguru/genre=Latest&skip=24.json`).then((r) => r.json());
    assert.ok(Array.isArray(jgP1.metas) && jgP1.metas.length >= 20, `Expected >=20 JAV.guru p1 items, got ${jgP1.metas && jgP1.metas.length}`);
    assert.ok(Array.isArray(jgP2.metas) && jgP2.metas.length >= 20, `Expected >=20 JAV.guru p2 items, got ${jgP2.metas && jgP2.metas.length}`);
    assert.notEqual(jgP1.metas[0].id, jgP2.metas[0].id, 'Expected distinct JAV.guru page 2 items');
    const jgSub = await fetch(`${base}/catalog/movie/javguru/genre=English%20Subbed.json`).then((r) => r.json());
    assert.ok(jgSub.metas.length >= 15, 'Expected >=15 English Subbed JAV.guru items');
    const jgSearch = await fetch(`${base}/catalog/movie/javguru/search=JUR-931.json`).then((r) => r.json());
    assert.ok(jgSearch.metas.length >= 1, 'Expected JUR-931 search hit on JAV.guru');
    const jgMeta = await fetch(`${base}/meta/movie/jg:1091264.json`).then((r) => r.json());
    assert.ok(jgMeta.meta && jgMeta.meta.name.includes('JUR-931'), 'Expected JUR-931 in JAV.guru meta');
    assert.ok(Array.isArray(jgMeta.meta.cast) && jgMeta.meta.cast.length >= 1, 'Expected cast on JAV.guru meta');
    assert.ok(jgMeta.meta.released, 'Expected released ISO date on JAV.guru meta');
    const jgStr = await fetch(`${base}/stream/movie/jg:1091264.json?tmo=12000`).then((r) => r.json());
    assert.ok(Array.isArray(jgStr.streams) && jgStr.streams.length >= 1, 'Expected >=1 live JAV.guru stream');
    const jgM3u = await fetch(jgStr.streams[0].url, { signal: AbortSignal.timeout(10000) }).then((r) => r.text());
    assert.ok(jgM3u.includes('#EXTM3U') && jgM3u.includes('/jg-play/'), 'Expected proxied /jg-play/ m3u8 playlist');
    // Verify HentaiMama catalog compatibility & IMDb enrichment on Overflow
    const hmManEntry = hgMan.catalogs.find((c) => c.id === 'hentaimama');
    assert.ok(hmManEntry && hmManEntry.extra.every((e) => e.isRequired === false), 'HentaiMama catalog extras must set isRequired: false');
    assert.ok(!hmManEntry.extra[0].options.some((o) => o.includes('/')), 'HentaiMama genre options must not contain /');
    const hmResMeta = hgMan.resources.find((r) => r && r.name === 'meta');
    assert.ok(hmResMeta && !hmResMeta.idPrefixes.includes('tt') && !hmResMeta.idPrefixes.includes('tmdb'), 'Lexa meta resource must never declare tt/tmdb prefixes');
    const hmOvImdb = await hm.lookupImdbMetaForTitle('Overflow', '', 3500);
    assert.ok(hmOvImdb && hmOvImdb.imdb_id === 'tt1656707', `Expected Overflow IMDb tt1656707, got ${hmOvImdb && hmOvImdb.imdb_id}`);

    // Verify JAV.guru 4K post 998301 now returns streams (VO/LU/JK/DD)
    const jg4kStr = await fetch(`${base}/stream/movie/jg:998301.json?tmo=12000`).then((r) => r.json());
    assert.ok(Array.isArray(jg4kStr.streams) && jg4kStr.streams.length >= 1, 'Expected >=1 stream on JAV.guru 4K post 998301');
    console.log(`JAV.guru E2E verified: p1=${jgP1.metas.length}, p2=${jgP2.metas.length}, sub=${jgSub.metas.length}, streams=${jgStr.streams.length} (${jgStr.streams.map(s=>s._srv).join(',')}), 4k998301=${jg4kStr.streams.length}, genres=${jg.getGenres().length}`);

    // 7. Cycle 4: BikiniFlix fMP4 + ASS->VTT + MoviesDrive Season/Episode + MoviesHunt live verification
    const bk = require('./bikiniflix-source');
    const md = require('./moviesdrive-source');
    const fmp4Init = Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x35]);
    assert.equal(bk.detectSegmentContentType(fmp4Init, 'init.png'), 'video/mp4');
    assert.equal(bk.detectSegmentContentType(Buffer.from([0x47, 0x40, 0x00, 0x10, 0, 0, 0, 0]), 'seg.ts'), 'video/mp2t');
    const assVtt = bk.normalizeBkSubToVtt('[Script Info]\n[Events]\nDialogue: 0,0:00:01.20,0:00:03.50,Default,,0,0,0,,{\\i1}Hello\\NWorld');
    assert.ok(assVtt.startsWith('WEBVTT') && assVtt.includes('00:00:01.200 --> 00:00:03.500\nHello\nWorld'), `Bad ASS->VTT: ${assVtt}`);
    const bkRw = bk.rewriteBkM3u8('#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXTINF:4.0,\nseg0.m4s', 'https://media.bikiniflix.xyz/asset/a/pl.m3u8', base, 'png-xor-a5');
    assert.ok(bkRw.includes('/bk-play/seg.mp4?t='), 'Expected fMP4 EXT-X-MAP & .m4s to rewrite as seg.mp4');

    const epSlice = md.sliceEpisodeSection('<div>EP01 <a href="https://hubcloud.mov/a">A</a> EP05 <a href="https://hubcloud.mov/e5">E5</a> EP06</div>', 5);
    assert.ok(epSlice.includes('hubcloud.mov/e5') && !epSlice.includes('hubcloud.mov/a'), 'Expected strict EP05 slice');

    const bkMhMdCfg = Buffer.from(JSON.stringify({ cn: 0, vg: 0, fl: 0, bk: 1, mh: 1, md: 1 })).toString('base64url');
    const incNew = await fetch(`${base}/cfg/${bkMhMdCfg}/stream/movie/tt1375666.json?tmo=11000`, { signal: AbortSignal.timeout(14000) }).then((r) => r.json());
    const bkInc = incNew.streams.filter((s) => s._lxSrc === 'bk');
    const mhInc = incNew.streams.filter((s) => s._lxSrc === 'mh');
    const mdInc = incNew.streams.filter((s) => s._lxSrc === 'md');
    console.log(`Cycle 4 Lexa Inception -> bk=${bkInc.length}, mh=${mhInc.length}, md=${mdInc.length}`);
    assert.ok(bkInc.length >= 1, `Expected >=1 BikiniFlix stream on Inception, got ${bkInc.length}`);
    const bkMaster = await fetch(bkInc[0].url, { signal: AbortSignal.timeout(10000) }).then((r) => r.text());
    assert.ok(bkMaster.includes('#EXTM3U'), 'Expected valid BikiniFlix master m3u8');
    if (bkInc[0].subtitles && bkInc[0].subtitles.length) {
      const bSub = await fetch(bkInc[0].subtitles[0].url, { signal: AbortSignal.timeout(10000) }).then((r) => r.text());
      assert.ok(bSub.startsWith('WEBVTT'), 'Expected BikiniFlix subtitle normalized to WEBVTT');
    }
    assert.ok(md.getMoviesDriveStreams, 'Expected MoviesDrive export');
    const sgMd = await md.getMoviesDriveStreams({ title: 'Breaking Bad', year: '2008', imdbId: 'tt0903747', isSeries: true, season: 1, episode: 1 }, Date.now() + 9500);
    console.log(`Cycle 4 Lexa MoviesDrive Breaking Bad S01E01 -> md=${sgMd.length}`);
    assert.ok(sgMd.length >= 1, `Expected >=1 MoviesDrive stream on Breaking Bad S01E01, got ${sgMd.length}`);

    console.log('ALL LIVE E2E TESTS PASSED!');
  } finally {
    await new Promise((r) => srv.close(r));
  }
}

(async () => {
  await runUnitTests();
  await runLiveE2E();
  process.exit(0);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
