'use strict';

const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const tls = require('node:tls');
const zlib = require('node:zlib');

const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/157.0.0.0 Safari/537.36';

// Global cross-pool semaphore so cno/vega/fli never trigger egress burst drops (socket hang up / socks5 eof)
const MAX_GLOBAL_PROXY_SLOTS = 72;
let _activeGlobalSlots = 0;
const _globalSlotQueue = [];
function acquireGlobalProxySlot() {
  if (_activeGlobalSlots < MAX_GLOBAL_PROXY_SLOTS) {
    _activeGlobalSlots += 1;
    return Promise.resolve();
  }
  return new Promise((resolve) => _globalSlotQueue.push(resolve));
}
function releaseGlobalProxySlot() {
  const next = _globalSlotQueue.shift();
  if (next) next();
  else _activeGlobalSlots = Math.max(0, _activeGlobalSlots - 1);
}
async function withGlobalProxySlot(fn) {
  await acquireGlobalProxySlot();
  try {
    return await fn();
  } finally {
    releaseGlobalProxySlot();
  }
}

const _globalActivePx = new Map();
function getGlobalPxActive(px) {
  return _globalActivePx.get(px) || 0;
}
function incGlobalPxActive(px) {
  _globalActivePx.set(px, (_globalActivePx.get(px) || 0) + 1);
}
function decGlobalPxActive(px) {
  const n = (_globalActivePx.get(px) || 0) - 1;
  if (n <= 0) _globalActivePx.delete(px);
  else _globalActivePx.set(px, n);
}

const BASE_SEED_PROXIES = [
  '103.237.102.191:11111',
  '176.111.37.5:39811',
  '203.86.122.227:3128',
  '193.124.33.31:2052',
  '45.155.226.177:3128',
  '185.191.239.248:3128',
  '144.124.251.24:10465',
  '144.124.251.24:10552',
  '185.166.24.221:1981',
  '70.61.188.34:3128',
  '185.238.236.226:58080',
  '185.238.238.21:58080',
  '185.238.238.165:58080',
  '185.238.238.49:58080',
  '50.238.106.26:3128',
  '216.125.18.67:3128',
  '113.11.179.69:8080',
  '103.158.28.130:8080',
  '49.156.44.117:8080',
  '90.156.160.234:3128',
  'socks5://5.255.117.127:1080',
  'socks5://5.255.99.75:1080',
  'socks5://79.137.207.45:1080',
  'socks5://195.14.112.144:1080',
  'socks5://171.25.158.95:1080',
  'socks5://45.74.31.47:5692',
  'socks5://45.74.31.47:5856',
  'socks5://171.253.91.148:1100',
  'socks5://183.106.215.208:1080',
  'socks5://121.169.46.116:1090',
];

function canonPx(px) {
  const s = String(px || '').trim();
  if (!s || s === 'direct' || s.startsWith('socks5://')) return s;
  return s.replace(/^https?:\/\//i, '');
}

function parseProxySpec(px) {
  const s = String(px || '').trim();
  if (s.startsWith('socks5://')) {
    const [host, portStr] = s.slice(9).split(':');
    return { type: 'socks5', host, port: parseInt(portStr, 10) };
  }
  const [host, portStr] = s.replace(/^https?:\/\//i, '').split(':');
  return { type: 'http', host, port: parseInt(portStr, 10) };
}

function parseHeaders(rawHead) {
  const lines = rawHead.split('\r\n');
  const statusLine = lines[0] || '';
  const m = /HTTP\/\S+\s+(\d+)/.exec(statusLine);
  const status = m ? parseInt(m[1], 10) : 0;
  const headers = Object.create(null);
  for (let i = 1; i < lines.length; i++) {
    const idx = lines[i].indexOf(':');
    if (idx <= 0) continue;
    const k = lines[i].slice(0, idx).trim().toLowerCase();
    const v = lines[i].slice(idx + 1).trim();
    if (!(k in headers)) headers[k] = v;
  }
  return { status, headers };
}

function decodeChunked(buf) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf('\r\n', i);
    if (nl < 0) break;
    const lenHex = buf.slice(i, nl).toString('utf8').split(';')[0].trim();
    const len = parseInt(lenHex, 16);
    if (!Number.isFinite(len) || len <= 0) break;
    const start = nl + 2;
    const end = Math.min(start + len, buf.length);
    out.push(buf.slice(start, end));
    i = end + 2;
  }
  return Buffer.concat(out);
}

function decompressBody(buf, encoding) {
  if (!encoding) return buf;
  const enc = encoding.toLowerCase();
  try {
    if (enc.includes('gzip')) return zlib.gunzipSync(buf);
    if (enc.includes('deflate')) return zlib.inflateSync(buf);
    if (enc.includes('br')) return zlib.brotliDecompressSync(buf);
  } catch {
    return buf;
  }
  return buf;
}

function normalizeOpts(opts) {
  if (!opts || typeof opts !== 'object') return { headers: {} };
  if ('headers' in opts || 'method' in opts || 'timeoutMs' in opts || 'headerTimeoutMs' in opts || 'maxBytes' in opts || 'strictMaxBytes' in opts || 'signal' in opts) {
    return { method: opts.method, timeoutMs: opts.timeoutMs, headerTimeoutMs: opts.headerTimeoutMs, maxBytes: opts.maxBytes, strictMaxBytes: Boolean(opts.strictMaxBytes), signal: opts.signal, headers: opts.headers || {} };
  }
  return { headers: opts };
}

function openTunnelSocket(px, hostname, port = 443, timeoutMs = 3500) {
  const spec = parseProxySpec(px);
  if (!spec.host || !spec.port) return Promise.reject(new Error('bad proxy'));

  if (spec.type === 'socks5') {
    return new Promise((resolve, reject) => {
      let settled = false;
      const sock = net.connect({ host: spec.host, port: spec.port });
      const done = (err, s) => {
        if (settled) return;
        settled = true;
        if (err) {
          try { sock.destroy(); } catch { /* ignore */ }
          reject(err);
        } else {
          sock.setTimeout(0);
          resolve(s);
        }
      };
      let stage = 0;
      let buf = Buffer.alloc(0);
      const onErr = (e) => done(e);
      const onClose = () => done(new Error('socks5 closed'));
      const onEnd = () => done(new Error('socks5 eof'));
      const onData = (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        if (stage === 0) {
          if (buf.length < 2) return;
          if (buf[0] !== 5 || buf[1] !== 0) return done(new Error('socks5 auth'));
          buf = buf.slice(2);
          stage = 1;
          const hb = Buffer.from(hostname, 'ascii');
          const req = Buffer.alloc(7 + hb.length);
          req[0] = 5; req[1] = 1; req[2] = 0; req[3] = 3; req[4] = hb.length;
          hb.copy(req, 5);
          req.writeUInt16BE(port, 5 + hb.length);
          sock.write(req);
        } else if (stage === 1) {
          if (buf.length < 4) return;
          if (buf[1] !== 0) return done(new Error(`socks5 rep ${buf[1]}`));
          const atyp = buf[3];
          const need = atyp === 1 ? 10 : atyp === 4 ? 22 : atyp === 3 ? (buf.length >= 5 ? 7 + buf[4] : 999) : 999;
          if (buf.length < need) return;
          sock.off('data', onData);
          sock.off('error', onErr);
          sock.off('close', onClose);
          sock.off('end', onEnd);
          done(null, sock);
        }
      };
      sock.setTimeout(timeoutMs, () => done(new Error('connect timeout')));
      sock.on('error', onErr);
      sock.once('close', onClose);
      sock.once('end', onEnd);
      sock.on('connect', () => sock.write(Buffer.from([5, 1, 0])));
      sock.on('data', onData);
    });
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (err, sock) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(sock);
    };
    const req = http.request({
      host: spec.host,
      port: spec.port,
      method: 'CONNECT',
      path: `${hostname}:${port}`,
      timeout: timeoutMs,
    });
    req.on('connect', (res, sock) => {
      req.setTimeout(0);
      sock.setTimeout(0);
      if (res.statusCode !== 200) {
        sock.destroy();
        return done(new Error(`CONNECT ${res.statusCode}`));
      }
      done(null, sock);
    });
    req.on('timeout', () => { req.destroy(); done(new Error('connect timeout')); });
    req.on('error', (e) => done(e));
    req.once('close', () => done(new Error('connect closed')));
    req.end();
  });
}

function connectProxyTls(px, hostname, port = 443, timeoutMs = 3500) {
  return openTunnelSocket(px, hostname, port, timeoutMs).then((sock) => new Promise((resolve, reject) => {
    let settled = false;
    let tlsSock = null;
    const onErr = (e) => done(e);
    const onSockClose = () => done(new Error('tunnel closed'));
    const onTlsClose = () => done(new Error('tls closed'));
    const done = (err, ts) => {
      if (settled) return;
      settled = true;
      sock.off('error', onErr);
      sock.off('close', onSockClose);
      if (tlsSock) {
        tlsSock.off('error', onErr);
        tlsSock.off('close', onTlsClose);
      }
      if (err) {
        try { if (tlsSock && !tlsSock.destroyed) tlsSock.destroy(); } catch {}
        try { if (!sock.destroyed) sock.destroy(); } catch {}
        reject(err);
      } else resolve(ts);
    };
    sock.on('error', onErr);
    sock.once('close', onSockClose);
    tlsSock = tls.connect({ socket: sock, servername: hostname, rejectUnauthorized: false }, () => {
      tlsSock.setTimeout(0);
      done(null, tlsSock);
    });
    tlsSock.on('error', onErr);
    tlsSock.once('close', onTlsClose);
    tlsSock.setTimeout(timeoutMs, () => { tlsSock.destroy(); done(new Error('tls handshake timeout')); });
  }));
}

function http1RequestOnSocket(sock, method, u, headers, timeoutMs = 4500, connectionHdr = 'keep-alive', ua = DEFAULT_UA, maxBytes = 4 * 1024 * 1024, strictMaxBytes = false, signal = null, headerTimeoutMs = 0) {
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      try { sock.destroy(); } catch {}
      return reject(new Error('aborted'));
    }
    let settled = false;
    const chunks = [];
    let headBuf = Buffer.alloc(0);
    let headEnd = -1;
    let parsedHead = null;
    let expectedLen = -1;
    let isChunked = false;
    let bodyLen = 0;
    let chunkTail = Buffer.alloc(0);
    let hdrTimer = null;

    const onTimeout = () => done(new Error('http timeout'));
    const onAbort = () => {
      try { sock.destroy(); } catch {}
      done(new Error('aborted'));
    };

    const cleanup = () => {
      if (hdrTimer) { clearTimeout(hdrTimer); hdrTimer = null; }
      sock.setTimeout(0);
      sock.off('timeout', onTimeout);
      sock.off('data', onData);
      sock.off('end', onEnd);
      sock.off('error', onErr);
      sock.off('close', onClose);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const done = (err, val) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) reject(err);
      else resolve(val);
    };

    const collectBody = () => {
      if (!chunks.length) return Buffer.alloc(0);
      if (chunks.length === 1) return chunks[0];
      return Buffer.concat(chunks);
    };

    const finalize = (rawBody, closeConn) => {
      const decBody = isChunked ? decodeChunked(rawBody) : rawBody;
      const body = decompressBody(decBody, parsedHead.headers['content-encoding']);
      done(null, { status: parsedHead.status, headers: parsedHead.headers, body, url: u.href, closeConn });
    };

    const onData = (chunk) => {
      if (headEnd < 0) {
        headBuf = Buffer.concat([headBuf, chunk]);
        headEnd = headBuf.indexOf('\r\n\r\n');
        if (headEnd < 0) {
          if (headBuf.length > 65536) {
            try { sock.destroy(); } catch {}
            return done(new Error('header too large'));
          }
          return;
        }
        if (hdrTimer) { clearTimeout(hdrTimer); hdrTimer = null; }
        parsedHead = parseHeaders(headBuf.slice(0, headEnd).toString('utf8'));
        isChunked = (parsedHead.headers['transfer-encoding'] || '').toLowerCase().includes('chunked');
        const cl = parsedHead.headers['content-length'];
        if (cl !== undefined) {
          const n = parseInt(cl, 10);
          if (Number.isFinite(n) && n >= 0) expectedLen = n;
        }
        if (strictMaxBytes && maxBytes > 0 && expectedLen > maxBytes) {
          try { sock.destroy(); } catch {}
          return done(new Error('exceeds maxBytes'));
        }
        if (method === 'HEAD' || parsedHead.status === 204 || parsedHead.status === 304) {
          return finalize(Buffer.alloc(0), (parsedHead.headers.connection || '').toLowerCase().includes('close'));
        }
        const initial = headBuf.slice(headEnd + 4);
        headBuf = Buffer.alloc(0);
        if (initial.length) {
          chunks.push(initial);
          bodyLen += initial.length;
          if (isChunked) chunkTail = initial.slice(-16);
        }
      } else {
        chunks.push(chunk);
        bodyLen += chunk.length;
        if (isChunked) {
          chunkTail = chunkTail.length ? Buffer.concat([chunkTail, chunk]).slice(-16) : chunk.slice(-16);
        }
      }

      if (expectedLen >= 0 && bodyLen >= expectedLen) {
        return finalize(collectBody().slice(0, expectedLen), (parsedHead.headers.connection || '').toLowerCase().includes('close'));
      }
      if (maxBytes > 0 && bodyLen >= maxBytes) {
        try { sock.destroy(); } catch {}
        if (strictMaxBytes) {
          if (bodyLen > maxBytes || (expectedLen >= 0 && expectedLen > maxBytes)) {
            return done(new Error('exceeds maxBytes'));
          }
        } else {
          return finalize(collectBody().slice(0, maxBytes), true);
        }
      }
      if (isChunked && (chunkTail.includes('\r\n0\r\n\r\n') || (bodyLen <= 16 && collectBody().equals(Buffer.from('0\r\n\r\n'))))) {
        return finalize(collectBody(), (parsedHead.headers.connection || '').toLowerCase().includes('close'));
      }
    };

    const finishOnEndOrClose = (fallbackErr) => {
      if (headEnd < 0 || !parsedHead) return done(new Error(fallbackErr));
      if (expectedLen >= 0 && bodyLen < expectedLen) {
        return done(new Error(`truncated body ${bodyLen}/${expectedLen}`));
      }
      if (isChunked && !chunkTail.includes('\r\n0\r\n\r\n') && !(bodyLen <= 16 && collectBody().equals(Buffer.from('0\r\n\r\n')))) {
        return done(new Error('truncated chunked body'));
      }
      finalize(collectBody(), true);
    };

    const onEnd = () => finishOnEndOrClose('empty response');
    const onErr = (e) => done(e);
    const onClose = () => finishOnEndOrClose('socket closed');

    sock.setTimeout(timeoutMs, onTimeout);
    if (headerTimeoutMs > 0) {
      hdrTimer = setTimeout(() => {
        if (headEnd < 0) {
          try { sock.destroy(); } catch {}
          done(new Error('header timeout'));
        }
      }, headerTimeoutMs);
    }
    sock.on('data', onData);
    sock.once('end', onEnd);
    sock.once('error', onErr);
    sock.once('close', onClose);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const reqHdrs = {
      'User-Agent': ua,
      Accept: '*/*',
      'Accept-Encoding': 'gzip, deflate',
      ...headers,
    };
    let raw = `${method} ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\n`;
    for (const [k, v] of Object.entries(reqHdrs)) {
      if (v !== undefined && v !== null) raw += `${k}: ${v}\r\n`;
    }
    raw += `Connection: ${connectionHdr}\r\n\r\n`;
    sock.write(raw);
  });
}

let _sharedFeedCache = { at: 0, list: [] };
let _sharedFeedPromise = null;
let _sharedLiveCache = { at: 0, list: [] };
let _sharedLivePromise = null;

function probeProxyTlsFast(px, host = 'cloudflare.com', port = 443, timeoutMs = 1350) {
  return openTunnelSocket(px, host, port, timeoutMs).then((sock) => new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      clearTimeout(t);
      try { sock.destroy(); } catch { /* ignore */ }
      resolve(ok);
    };
    const t = setTimeout(() => done(false), timeoutMs);
    const ts = tls.connect({ socket: sock, servername: host, rejectUnauthorized: false }, () => {
      try { ts.destroy(); } catch { /* ignore */ }
      done(true);
    });
    ts.once('error', () => done(false));
  })).catch(() => false);
}

async function fetchPublicProxyCandidates(extraSeedFiles = []) {
  const now = Date.now();
  const extra = [];
  for (const file of extraSeedFiles) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const keys = Array.isArray(raw) ? raw.map((x) => x && x.px).filter(Boolean) : Object.keys(raw || {});
      for (const k of keys) extra.push(canonPx(k));
    } catch { /* ignore */ }
  }

  if (_sharedFeedCache.list.length && now - _sharedFeedCache.at < 90 * 1000) {
    return [...new Set([...extra, ...BASE_SEED_PROXIES, ..._sharedFeedCache.list])];
  }
  if (_sharedFeedPromise) {
    const feed = await _sharedFeedPromise;
    return [...new Set([...extra, ...BASE_SEED_PROXIES, ...feed])];
  }

  _sharedFeedPromise = (async () => {
    const t1Socks5Urls = [
      'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/socks5.txt',
      'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/socks5.txt',
      'https://api.proxyscrape.com/v2/?request=displayproxies&protocol=socks5&timeout=4000&country=all',
      'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=socks5&proxy_format=ipport&format=text&timeout=5000',
      'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/socks5.txt',
      'https://raw.githubusercontent.com/prxchk/proxy-list/main/socks5.txt',
      'https://raw.githubusercontent.com/zloi-user/hideip.me/main/socks5.txt',
      'https://raw.githubusercontent.com/roosterkid/openproxylist/main/SOCKS5_RAW.txt',
      'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/socks5.txt',
      'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/socks5.txt',
      'https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/socks5.txt',
    ];
    const t1HttpUrls = [
      'https://raw.githubusercontent.com/proxmint/free-proxy-list/main/proxies/http.txt',
      'https://api.proxyscrape.com/v4/free-proxy-list/get?request=display_proxies&protocol=http&proxy_format=ipport&format=text&timeout=5000',
      'https://free-proxy-list.net/ssl-proxy.html',
      'https://free-proxy-list.net/',
      'https://raw.githubusercontent.com/monosans/proxy-list/main/proxies/http.txt',
      'https://raw.githubusercontent.com/prxchk/proxy-list/main/http.txt',
      'https://raw.githubusercontent.com/vakhov/fresh-proxy-list/master/http.txt',
      'https://raw.githubusercontent.com/zloi-user/hideip.me/main/http.txt',
      'https://raw.githubusercontent.com/Zaeem20/FREE_PROXIES_LIST/master/http.txt',
      'https://raw.githubusercontent.com/ALIILAPRO/Proxy/main/http.txt',
      'https://raw.githubusercontent.com/litportnet/free-proxy-list/live/proxies/http.txt',
      'https://raw.githubusercontent.com/Thordata/awesome-free-proxy-list/main/proxies/http.txt',
      'https://raw.githubusercontent.com/mmpx12/proxy-list/master/http.txt',
    ];
    const t2Socks5Urls = [
      'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/socks5.txt',
      'https://raw.githubusercontent.com/hookzof/socks5_list/master/proxy.txt',
      'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/socks5/data.txt',
      'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/socks5/data.txt',
    ];
    const t2HttpUrls = [
      'https://raw.githubusercontent.com/TheSpeedX/PROXY-List/master/http.txt',
      'https://raw.githubusercontent.com/proxifly/free-proxy-list/main/proxies/protocols/http/data.txt',
      'https://cdn.jsdelivr.net/gh/proxifly/free-proxy-list@main/proxies/protocols/http/data.txt',
    ];
    const seen = new Set();
    const t1Socks = [];
    const t1Http = [];
    const t2Socks = [];
    const t2Http = [];
    const rxIpPort = /\b(\d{1,3}(?:\.\d{1,3}){3}:\d{2,5})\b/g;
    const rxTdPair = /((?:\d{1,3}\.){3}\d{1,3})\s*<\/td>\s*<td[^>]*>\s*(\d{2,5})\b/g;
    const fetchList = async (u, prefix, dest) => {
      try {
        const r = await fetch(u, { signal: AbortSignal.timeout(4000) });
        if (!r.ok) return;
        const txt = await r.text();
        const addVal = (hp) => {
          const val = `${prefix}${hp}`;
          if (!seen.has(val)) {
            seen.add(val);
            dest.push(val);
          }
        };
        let m;
        rxIpPort.lastIndex = 0;
        while ((m = rxIpPort.exec(txt)) !== null) addVal(m[1]);
        if (txt.includes('<td')) {
          rxTdPair.lastIndex = 0;
          while ((m = rxTdPair.exec(txt)) !== null) {
            const p = Number(m[2]);
            if (p >= 20 && p <= 65535) addVal(`${m[1]}:${p}`);
          }
        }
      } catch { /* ignore */ }
    };
    await Promise.all([
      ...t1Socks5Urls.map((u) => fetchList(u, 'socks5://', t1Socks)),
      ...t1HttpUrls.map((u) => fetchList(u, '', t1Http)),
      ...t2Socks5Urls.map((u) => fetchList(u, 'socks5://', t2Socks)),
      ...t2HttpUrls.map((u) => fetchList(u, '', t2Http)),
    ]);
    const shuffle = (arr) => {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
    };
    shuffle(t1Socks);
    shuffle(t1Http);
    shuffle(t2Socks);
    shuffle(t2Http);
    const combined = [...t1Socks, ...t1Http, ...t2Socks, ...t2Http];
    _sharedFeedCache = { at: Date.now(), list: combined };
    return combined;
  })().finally(() => {
    _sharedFeedPromise = null;
  });

  const feed = await _sharedFeedPromise;
  return [...new Set([...extra, ...BASE_SEED_PROXIES, ...feed])];
}

async function getSharedLiveTlsCandidates(extraSeedFiles = [], scanLimit = 2200) {
  const now = Date.now();
  if (_sharedLiveCache.list.length >= 40 && now - _sharedLiveCache.at < 2 * 60 * 1000) {
    return _sharedLiveCache.list;
  }
  if (_sharedLivePromise) return _sharedLivePromise;

  _sharedLivePromise = (async () => {
    const raw = await fetchPublicProxyCandidates(extraSeedFiles);
    const sample = raw.slice(0, scanLimit);
    const live = [];
    let idx = 0;
    const workers = 48;
    await Promise.all(Array.from({ length: workers }, async () => {
      while (idx < sample.length && live.length < 260) {
        const px = sample[idx++];
        if (!px) continue;
        const t0 = Date.now();
        const ok = await probeProxyTlsFast(px, 'cloudflare.com', 443, 1350);
        if (ok) live.push({ px, ms: Date.now() - t0 });
      }
    }));
    live.sort((a, b) => a.ms - b.ms);
    const out = live.map((x) => x.px);
    if (out.length) _sharedLiveCache = { at: Date.now(), list: out };
    return out;
  })().finally(() => {
    _sharedLivePromise = null;
  });

  return _sharedLivePromise;
}

function createPool(config) {
  const {
    name,
    cacheFile,
    probeFn,
    seedFiles = [],
    alwaysProxy = true,
    maxGood = 60,
    targetGood = 24,
    keepMs = 24 * 60 * 60 * 1000,
    maxLatencyMs = 3400,
    defaultReferer = '',
    defaultOrigin = '',
    ua = DEFAULT_UA,
  } = config;

  const _good = []; // { px, ms, okAt, fails }
  const _cooldown = new Map(); // px -> untilTs
  const _hostGood = new Map(); // hostname -> Map<px, { ms, kbps, at }>
  const _hostBad = new Map();  // hostname -> Map<px, untilTs>
  const _waiters = [];
  const _sharedSessions = new Map();
  let _refreshing = null;
  let _lastRefresh = 0;
  let _rr = [...String(name || '')].reduce((a, c) => a + c.charCodeAt(0), 0) % 3;
  let _refreshTimer = null;

  function hostOf(u) {
    try { return new URL(u).hostname.toLowerCase(); } catch { return ''; }
  }

  function isHostBad(host, rawPx) {
    if (!host) return false;
    const m = _hostBad.get(host);
    if (!m) return false;
    const px = canonPx(rawPx);
    const until = m.get(px);
    if (!until) return false;
    if (Date.now() >= until) {
      m.delete(px);
      return false;
    }
    return true;
  }

  function markHostBad(host, rawPx, cooldownMs = 10 * 60 * 1000) {
    const px = canonPx(rawPx);
    if (!host || !px || px === 'direct') return;
    let m = _hostBad.get(host);
    if (!m) {
      m = new Map();
      _hostBad.set(host, m);
    }
    const gm = _hostGood.get(host);
    const hadGood = Boolean(gm && gm.has(px));
    const cd = (hadGood && cooldownMs > 30 * 1000) ? 20 * 1000 : cooldownMs;
    m.set(px, Date.now() + cd);
    if (cd >= 5 * 60 * 1000 && gm) gm.delete(px);
  }

  function recordHostGood(host, rawPx, ms, bytes = 0) {
    const px = canonPx(rawPx);
    if (!host || !px || px === 'direct') return;
    const bm = _hostBad.get(host);
    if (bm) bm.delete(px);
    let gm = _hostGood.get(host);
    if (!gm) {
      gm = new Map();
      _hostGood.set(host, gm);
    }
    const kbps = bytes >= 16384 ? Math.round((bytes / 1024) / Math.max(0.05, (ms || 500) / 1000)) : 0;
    const prev = gm.get(px);
    gm.set(px, {
      ms: ms || 500,
      kbps: kbps || (prev ? prev.kbps : 0),
      at: Date.now(),
    });
    if (gm.size > 30) {
      const oldest = gm.keys().next().value;
      gm.delete(oldest);
    }
  }

  function isCooledDown(rawPx) {
    const px = canonPx(rawPx);
    const until = _cooldown.get(px);
    if (!until) return false;
    if (Date.now() >= until) {
      _cooldown.delete(px);
      return false;
    }
    return true;
  }

  function sortGoodPool() {
    const score = (x) => (x.ms || 1500) + (x.fails || 0) * 650 + (/:4145$/.test(x.px) ? 350 : 0);
    _good.sort((a, b) => score(a) - score(b));
  }

  function notifyWaiters() {
    while (_waiters.length) {
      const fn = _waiters.shift();
      if (fn) fn();
    }
  }

  function mergeVerifiedFile() {
    try {
      const raw = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      const now = Date.now();
      const entries = Array.isArray(raw)
        ? raw.filter((x) => x && x.px).map((x) => [x.px, { ms: x.ms, ts: x.okAt || x.ts || now }])
        : Object.entries(raw || {});
      let added = 0;
      for (const [rawPx, item] of entries) {
        const px = canonPx(rawPx);
        if (!px || !item) continue;
        const okAt = Number(item.ts || item.okAt || 0);
        const ms = Number(item.ms) || 4000;
        const staleBootOk = okAt > 0 && _good.length < targetGood;
        if (!okAt || (!staleBootOk && now - okAt > keepMs) || ms > maxLatencyMs) continue;
        if (isCooledDown(px)) continue;
        const cur = _good.find((x) => x.px === px);
        if (!cur) {
          _good.push({ px, ms, okAt: staleBootOk ? now - Math.min(keepMs / 2, 300000) : okAt, fails: 0 });
          added++;
        } else if (okAt > cur.okAt) {
          cur.ms = Math.round(cur.ms * 0.4 + ms * 0.6);
          cur.okAt = okAt;
        }
      }
      sortGoodPool();
      if (_good.length > maxGood) _good.length = maxGood;
      if (_good.length >= targetGood) {
        const newest = _good.reduce((mx, x) => Math.max(mx, x.okAt || 0), 0);
        if (newest && Date.now() - newest < 15 * 60 * 1000) _lastRefresh = newest;
      }
      if (added) notifyWaiters();
      return added;
    } catch {
      return 0;
    }
  }

  function saveCachedPool() {
    try {
      let disk = {};
      try {
        const prev = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
        if (prev && typeof prev === 'object' && !Array.isArray(prev)) disk = prev;
      } catch { /* ignore */ }
      const now = Date.now();
      for (const x of _good.slice(0, maxGood)) {
        const prev = disk[x.px];
        if (!prev || x.okAt >= (prev.ts || prev.okAt || 0)) {
          disk[x.px] = {
            ms: x.ms,
            ts: x.okAt,
            ok: ((prev && prev.ok) || 0) + 1,
          };
        }
      }
      const kept = Object.entries(disk)
        .filter(([k, v]) => !isCooledDown(k) && v && (v.ts || v.okAt) && now - (v.ts || v.okAt) <= keepMs && (v.ms || 9999) <= maxLatencyMs)
        .sort((a, b) => (a[1].ms || 9999) - (b[1].ms || 9999))
        .slice(0, maxGood);
      fs.writeFileSync(`${cacheFile}.tmp`, JSON.stringify(Object.fromEntries(kept), null, 2));
      fs.renameSync(`${cacheFile}.tmp`, cacheFile);
    } catch { /* ignore */ }
  }

  function recordGoodProxy(rawPx, ms) {
    const px = canonPx(rawPx);
    if (!px || px === 'direct' || isCooledDown(px)) return;
    if (Number(ms) > maxLatencyMs) return;
    const idx = _good.findIndex((x) => x.px === px);
    const entry = { px, ms: ms || 500, okAt: Date.now(), fails: 0 };
    if (idx >= 0) _good[idx] = entry;
    else _good.push(entry);
    sortGoodPool();
    if (_good.length > maxGood) _good.length = maxGood;
    notifyWaiters();
  }

  function markBadProxy(rawPx, cooldownMs = 35 * 1000) {
    const px = canonPx(rawPx);
    if (!px || px === 'direct') return;
    const idx = _good.findIndex((x) => x.px === px);
    if (idx >= 0) {
      if (cooldownMs < 5 * 60 * 1000 && (_good[idx].fails || 0) < 2) {
        _good[idx].fails = (_good[idx].fails || 0) + 1;
        sortGoodPool();
        return;
      }
      _good.splice(idx, 1);
    }
    const effectiveCd = cooldownMs >= 5 * 60 * 1000 ? cooldownMs : Math.min(cooldownMs, 35 * 1000);
    if (effectiveCd > 0) _cooldown.set(px, Date.now() + effectiveCd);
  }

  async function requestOnceViaProxy(px, targetUrl, rawOpts = {}) {
    const opts = normalizeOpts(rawOpts);
    if (opts.signal && opts.signal.aborted) throw new Error('aborted');
    const u = new URL(targetUrl);
    const isHttps = u.protocol === 'https:';
    const port = u.port ? parseInt(u.port, 10) : (isHttps ? 443 : 80);
    const timeoutMs = opts.timeoutMs || 5000;
    const sock = isHttps
      ? await connectProxyTls(px, u.hostname, port, Math.min(timeoutMs, 3800))
      : await openTunnelSocket(px, u.hostname, port, Math.min(timeoutMs, 3800));
    try {
      return await http1RequestOnSocket(sock, opts.method || 'GET', u, opts.headers || {}, timeoutMs, 'close', ua, opts.maxBytes || 4 * 1024 * 1024, opts.strictMaxBytes, opts.signal, opts.headerTimeoutMs || 0);
    } finally {
      try { sock.destroy(); } catch { /* ignore */ }
    }
  }

  function createKeepAliveSession(px, originUrl, maxSockets = 4) {
    const u0 = new URL(originUrl);
    const hostname = u0.hostname;
    const port = u0.port ? parseInt(u0.port, 10) : (u0.protocol === 'https:' ? 443 : 80);
    const slots = [];
    const waiters = [];
    let closed = false;

    const destroySlot = (slot) => {
      const idx = slots.indexOf(slot);
      if (idx >= 0) slots.splice(idx, 1);
      try { if (slot.sock && !slot.sock.destroyed) slot.sock.destroy(); } catch { /* ignore */ }
    };

    const acquireSlot = async (timeoutMs = 3800) => {
      while (!closed) {
        for (let i = slots.length - 1; i >= 0; i--) {
          if (slots[i].sock && slots[i].sock.destroyed) slots.splice(i, 1);
        }
        const idle = slots.find((s) => !s.busy);
        if (idle) {
          idle.busy = true;
          try { if (idle.sock && idle.sock.ref) idle.sock.ref(); } catch { /* ignore */ }
          return idle;
        }
        if (slots.length < maxSockets) {
          const slot = { sock: null, busy: true, lastUsed: Date.now() };
          slots.push(slot);
          try {
            slot.sock = await withGlobalProxySlot(() => (u0.protocol === 'https:'
              ? connectProxyTls(px, hostname, port, Math.min(timeoutMs, 3600))
              : openTunnelSocket(px, hostname, port, Math.min(timeoutMs, 3600))));
            slot.sock.setTimeout(0);
            slot.sock.once('close', () => destroySlot(slot));
            slot.sock.once('error', () => destroySlot(slot));
            return slot;
          } catch (e) {
            destroySlot(slot);
            throw e;
          }
        }
        await new Promise((res, rej) => {
          let doneWait = false;
          const onWake = () => {
            if (doneWait) return;
            doneWait = true;
            clearTimeout(wt);
            res();
          };
          const wt = setTimeout(() => {
            if (doneWait) return;
            doneWait = true;
            const wi = waiters.indexOf(onWake);
            if (wi >= 0) waiters.splice(wi, 1);
            rej(new Error('session slot timeout'));
          }, Math.max(200, timeoutMs));
          waiters.push(onWake);
        });
      }
      throw new Error('session closed');
    };

    const releaseSlot = (slot, kill = false) => {
      slot.busy = false;
      slot.lastUsed = Date.now();
      if (kill) destroySlot(slot);
      else {
        try { if (slot.sock && slot.sock.unref) slot.sock.unref(); } catch { /* ignore */ }
      }
      const next = waiters.shift();
      if (next) next();
    };

    async function request(targetUrl, rawOpts = {}, maxRedirects = 3) {
      const opts = normalizeOpts(rawOpts);
      const timeoutMs = opts.timeoutMs || 5000;
      const reqDeadline = Date.now() + timeoutMs;
      let cur = targetUrl;
      for (let hop = 0; hop <= maxRedirects; hop++) {
        const remHop = reqDeadline - Date.now();
        if (remHop < 150) throw new Error('keepalive request timeout');
        const u = new URL(cur);
        if (u.origin !== u0.origin) {
          return fetchFollowPooled(px, cur, { ...rawOpts, timeoutMs: remHop }, maxRedirects - hop);
        }
        let res = null;
        let lastErr = null;
        for (let attempt = 0; attempt < 2; attempt++) {
          const remTry = reqDeadline - Date.now();
          if (attempt > 0 && remTry < 400) break;
          let slot;
          try {
            slot = await acquireSlot(remTry);
          } catch (e) {
            lastErr = e;
            break;
          }
          const remHttp = reqDeadline - Date.now();
          if (remHttp < 150) {
            releaseSlot(slot, true);
            lastErr = new Error('keepalive request timeout');
            break;
          }
          try {
            res = await http1RequestOnSocket(slot.sock, opts.method || 'GET', u, opts.headers || {}, remHttp, 'keep-alive', ua, opts.maxBytes || 8 * 1024 * 1024, opts.strictMaxBytes);
            releaseSlot(slot, res.closeConn);
            break;
          } catch (e) {
            releaseSlot(slot, true);
            lastErr = e;
          }
        }
        if (!res) throw (lastErr || new Error('keepalive request failed'));
        if (hop < maxRedirects && res.status >= 300 && res.status < 400 && res.headers.location) {
          cur = new URL(res.headers.location.trim(), cur).href;
          continue;
        }
        res.finalUrl = cur;
        return res;
      }
      throw new Error('too many redirects');
    }

    function close() {
      closed = true;
      while (waiters.length) {
        const w = waiters.shift();
        if (w) w();
      }
      for (const s of [...slots]) destroySlot(s);
    }

    return { px, request, close };
  }

  function getSharedSession(px, targetUrl) {
    const origin = new URL(targetUrl).origin;
    const key = `${px}|${origin}`;
    let entry = _sharedSessions.get(key);
    if (entry) {
      entry.at = Date.now();
      return entry.sess;
    }
    const sess = createKeepAliveSession(px, origin, 4);
    entry = { sess, at: Date.now() };
    _sharedSessions.set(key, entry);
    if (_sharedSessions.size > 160) {
      const oldestKey = _sharedSessions.keys().next().value;
      const old = _sharedSessions.get(oldestKey);
      _sharedSessions.delete(oldestKey);
      if (old && old.sess) old.sess.close();
    }
    return sess;
  }

  setInterval(() => {
    const now = Date.now();
    const cut = now - 20 * 1000;
    for (const [k, v] of _sharedSessions.entries()) {
      if (v.at < cut) {
        _sharedSessions.delete(k);
        try { v.sess.close(); } catch { /* ignore */ }
      }
    }
    for (const [px, until] of _cooldown.entries()) {
      if (now >= until) _cooldown.delete(px);
    }
    for (const [h, m] of _hostBad.entries()) {
      for (const [px, until] of m.entries()) {
        if (now >= until) m.delete(px);
      }
      if (!m.size) _hostBad.delete(h);
    }
    while (_hostGood.size > 80) _hostGood.delete(_hostGood.keys().next().value);
    while (_hostBad.size > 80) _hostBad.delete(_hostBad.keys().next().value);
  }, 20000).unref();

  async function fetchFollow(px, targetUrl, opts = {}, maxRedirects = 5) {
    let cur = targetUrl;
    for (let i = 0; i <= maxRedirects; i++) {
      const res = await requestOnceViaProxy(px, cur, opts);
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        cur = new URL(res.headers.location.trim(), cur).href;
        continue;
      }
      res.finalUrl = cur;
      return res;
    }
    throw new Error('too many redirects');
  }

  async function fetchFollowPooled(px, targetUrl, opts = {}, maxRedirects = 5) {
    let cur = targetUrl;
    for (let i = 0; i <= maxRedirects; i++) {
      const sess = getSharedSession(px, cur);
      const res = await sess.request(cur, opts, 0);
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        cur = new URL(res.headers.location.trim(), cur).href;
        continue;
      }
      res.finalUrl = cur;
      return res;
    }
    throw new Error('too many redirects');
  }

  async function openPipeHop(px, targetUrl, clientReqHeaders, maxRedirects = 5, reqMeta = {}) {
    let cur = targetUrl;
    const method = (clientReqHeaders && clientReqHeaders._method === 'HEAD') ? 'HEAD' : 'GET';
    const ref = reqMeta.referer || defaultReferer || '';
    const orig = reqMeta.origin || defaultOrigin || '';
    const rangeHdr = clientReqHeaders && (clientReqHeaders.range || clientReqHeaders.Range);

    for (let hop = 0; hop <= maxRedirects; hop++) {
      const u = new URL(cur);
      const isHttps = u.protocol === 'https:';
      const targetPort = u.port ? parseInt(u.port, 10) : (isHttps ? 443 : 80);
      const hopResult = await withGlobalProxySlot(async () => {
        const sock = await (isHttps
          ? connectProxyTls(px, u.hostname, targetPort, reqMeta.connectTimeoutMs || 2800)
          : openTunnelSocket(px, u.hostname, targetPort, reqMeta.connectTimeoutMs || 2800));

        return new Promise((resHop, rejHop) => {
          let settled = false;
          let handoff = false;
          const doneHop = (err, val) => {
            if (settled) return;
            settled = true;
            sock.removeListener('data', onData);
            sock.removeListener('end', onEnd);
            sock.removeListener('error', onErr);
            if (err && !handoff) { try { sock.destroy(); } catch {} }
            if (err) rejHop(err);
            else resHop(val);
          };

          let headerBuf = Buffer.alloc(0);
          const onData = (chunk) => {
            headerBuf = Buffer.concat([headerBuf, chunk]);
            const sep = headerBuf.indexOf('\r\n\r\n');
            if (sep < 0) return;
            const { status, headers } = parseHeaders(headerBuf.slice(0, sep).toString('utf8'));
            const rest = headerBuf.slice(sep + 4);
            if (status >= 300 && status < 400 && headers.location) {
              const redirectTo = new URL(headers.location.trim(), cur).href;
              try { sock.destroy(); } catch {}
              return cleanDoneHop(null, { redirectTo });
            }
            if (status >= 400) {
              try { sock.destroy(); } catch {}
              return cleanDoneHop(new Error(`upstream ${status}`));
            }
            handoff = true;
            sock.pause();
            sock.setTimeout(18000);
            cleanDoneHop(null, { sock, status: status || 200, headers, rest, method, px, targetHost: u.hostname.toLowerCase(), finalUrl: cur });
          };
          const onEnd = () => doneHop(new Error('empty response'));
          const onErr = (e) => doneHop(e);
          const onTimeout = () => doneHop(new Error('header timeout'));

          const cleanDoneHop = (err, val) => {
            sock.removeListener('timeout', onTimeout);
            return doneHop(err, val);
          };

          sock.setTimeout(reqMeta.headerTimeoutMs || 3800, onTimeout);
          sock.on('data', onData);
          sock.once('end', onEnd);
          sock.once('error', onErr);

          let raw = `${method} ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\nUser-Agent: ${ua}\r\nAccept: */*\r\n`;
          if (ref) raw += `Referer: ${ref}\r\n`;
          if (orig) raw += `Origin: ${orig}\r\n`;
          raw += `Accept-Encoding: identity\r\nConnection: close\r\n`;
          if (rangeHdr) raw += `Range: ${rangeHdr}\r\n`;
          sock.write(raw + '\r\n');
        });
      });

      if (hopResult.redirectTo) {
        cur = hopResult.redirectTo;
        continue;
      }
      return hopResult;
    }
    throw new Error('too many redirects');
  }

  function pumpOpenedHop(hop, clientRes, reqMeta = {}, skipClientHeaders = false) {
    return new Promise((resolve, reject) => {
      const { sock, status, headers, rest, method, px, targetHost } = hop;
      if (skipClientHeaders && status !== 206) {
        try { sock.destroy(); } catch {}
        return reject(new Error(`resume expected 206 got ${status}`));
      }
      const startedAt = Date.now();
      let done = false;
      let receivedBody = 0;
      let chunkDone = false;
      const chunked = (headers['transfer-encoding'] || '').toLowerCase().includes('chunked');
      let expectedLen = -1;
      if (!chunked && headers['content-length'] !== undefined) {
        const n = parseInt(headers['content-length'], 10);
        if (Number.isFinite(n) && n >= 0) expectedLen = n;
      }
      const finish = (err) => {
        if (done) return;
        done = true;
        if (err) {
          if (px) {
            if (targetHost) markHostBad(targetHost, px, 10 * 60 * 1000);
            else markBadProxy(px, 45 * 1000);
          }
          try { sock.destroy(); } catch {}
          const canResume = !chunked && method === 'GET' && expectedLen > 0 && receivedBody > 0 && receivedBody < expectedLen
            && String(headers['accept-ranges'] || '').toLowerCase() !== 'none'
            && !clientRes.writableEnded && !clientRes.destroyed;
          if (canResume) {
            return reject(Object.assign(err, { isResumable: true, receivedBody, expectedLen, finalUrl: hop.finalUrl }));
          }
          if (clientRes.headersSent && !clientRes.writableEnded) {
            try { clientRes.destroy(); } catch {}
          }
          return reject(err);
        }
        const dt = Math.max(1, Date.now() - startedAt);
        if (px && receivedBody >= 32768) {
          const kbps = (receivedBody / 1024) / (dt / 1000);
          if (kbps < 60) {
            if (targetHost) markHostBad(targetHost, px, 8 * 60 * 1000);
            else markBadProxy(px, 60 * 1000);
          } else {
            if (targetHost) recordHostGood(targetHost, px, dt, receivedBody);
            recordGoodProxy(px, dt);
          }
        } else if (px && targetHost) {
          recordHostGood(targetHost, px, dt, receivedBody);
        }
        if (!clientRes.writableEnded) clientRes.end();
        try { sock.destroy(); } catch {}
        resolve();
      };
      if (!skipClientHeaders) {
        const outHdrs = {};
        for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
          if (headers[k]) outHdrs[k] = headers[k];
        }
        if (reqMeta.forceContentType) outHdrs['content-type'] = reqMeta.forceContentType;
        else if (reqMeta.fixImageContentType && (!outHdrs['content-type'] || /^(?:image\/|application\/octet-stream)/i.test(outHdrs['content-type']))) {
          outHdrs['content-type'] = reqMeta.fixImageContentType;
        }
        outHdrs['access-control-allow-origin'] = '*';
        if (!clientRes.headersSent) clientRes.writeHead(status || 200, outHdrs);
      }
      if (method === 'HEAD') return finish();

      let chunkPending = Buffer.alloc(0);
      const writeBackpressure = (buf) => {
        if (clientRes.writableEnded || !buf || !buf.length) return;
        if (!clientRes.write(buf) && !sock.destroyed) {
          sock.pause();
          clientRes.once('drain', () => {
            if (!sock.destroyed) sock.resume();
          });
        }
      };

      const consumeChunk = (buf) => {
        if (!chunked) {
          writeBackpressure(buf);
          receivedBody += buf.length;
          if (expectedLen >= 0 && receivedBody >= expectedLen) return finish();
          return;
        }
        chunkPending = Buffer.concat([chunkPending, buf]);
        while (true) {
          const nl = chunkPending.indexOf('\r\n');
          if (nl < 0) break;
          const len = parseInt(chunkPending.slice(0, nl).toString('utf8').split(';')[0].trim(), 16);
          if (!Number.isFinite(len)) { chunkPending = Buffer.alloc(0); break; }
          if (len === 0) { chunkDone = true; return finish(); }
          if (chunkPending.length < nl + 2 + len + 2) break;
          const seg = chunkPending.slice(nl + 2, nl + 2 + len);
          writeBackpressure(seg);
          receivedBody += seg.length;
          chunkPending = chunkPending.slice(nl + 2 + len + 2);
        }
      };

      sock.setTimeout(15000, () => finish(new Error('stream timeout')));
      sock.on('data', consumeChunk);
      sock.once('end', () => {
        if (method !== 'HEAD' && expectedLen >= 0 && receivedBody < expectedLen) {
          return finish(new Error(`premature EOF ${receivedBody}/${expectedLen}`));
        }
        if (method !== 'HEAD' && chunked && !chunkDone) {
          return finish(new Error('premature chunked EOF'));
        }
        finish();
      });
      sock.once('error', (e) => finish(e));
      clientRes.once('close', () => finish());
      if (rest && rest.length) consumeChunk(rest);
      if (!done) {
        if (sock.readableEnded || sock.destroyed) {
          if (method !== 'HEAD' && expectedLen >= 0 && receivedBody < expectedLen) {
            finish(new Error(`premature EOF ${receivedBody}/${expectedLen}`));
          } else {
            finish();
          }
        } else {
          sock.resume();
        }
      }
    });
  }

  async function tryDirectPipe(targetUrl, clientReqHeaders, clientRes, reqMeta = {}) {
    const method = (clientReqHeaders && clientReqHeaders._method === 'HEAD') ? 'HEAD' : 'GET';
    const ref = reqMeta.referer || defaultReferer || '';
    const orig = reqMeta.origin || defaultOrigin || '';
    const rangeHdr = clientReqHeaders && (clientReqHeaders.range || clientReqHeaders.Range);
    const hdrs = { 'User-Agent': ua, Accept: '*/*' };
    if (ref) hdrs.Referer = ref;
    if (orig) hdrs.Origin = orig;
    if (rangeHdr) hdrs.Range = rangeHdr;
    const ctrl = new AbortController();
    const tmo = setTimeout(() => ctrl.abort(), reqMeta.directTimeoutMs || 1800);
    let r;
    try {
      r = await fetch(targetUrl, { method, headers: hdrs, redirect: 'follow', signal: ctrl.signal });
    } finally {
      clearTimeout(tmo);
    }
    if (!r || r.status >= 400) {
      try { if (r && r.body && r.body.cancel) await r.body.cancel(); } catch {}
      throw new Error(`direct ${r ? r.status : 'err'}`);
    }
    const outHdrs = {};
    for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) {
      const v = r.headers.get(k);
      if (v) outHdrs[k] = v;
    }
    if (reqMeta.forceContentType) outHdrs['content-type'] = reqMeta.forceContentType;
    else if (reqMeta.fixImageContentType && (!outHdrs['content-type'] || /^(?:image\/|application\/octet-stream)/i.test(outHdrs['content-type']))) {
      outHdrs['content-type'] = reqMeta.fixImageContentType;
    }
    outHdrs['access-control-allow-origin'] = '*';
    if (!clientRes.headersSent) clientRes.writeHead(r.status || 200, outHdrs);
    if (method === 'HEAD' || !r.body) {
      if (!clientRes.writableEnded) clientRes.end();
      return;
    }
    const reader = r.body.getReader();
    clientRes.once('close', () => { try { reader.cancel(); } catch {} });
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (clientRes.writableEnded) break;
      if (!clientRes.write(Buffer.from(value))) {
        await new Promise((res) => clientRes.once('drain', res));
      }
    }
    if (!clientRes.writableEnded) clientRes.end();
  }

  async function raceFetchBuffer(pxCandidates, targetUrl, reqMeta = {}) {
    const waveSize = reqMeta.waveSize || 4;
    const ref = reqMeta.referer || defaultReferer || '';
    const orig = reqMeta.origin || defaultOrigin || '';
    const hdrs = { Accept: '*/*' };
    if (ref) hdrs.Referer = ref;
    if (orig) hdrs.Origin = orig;
    const targetHost = hostOf(targetUrl);
    const maxBytes = reqMeta.maxBytes || 24 * 1024 * 1024;
    const outerSignal = reqMeta.signal || null;
    let sawOversize = false;
    const errs = [];
    for (let i = 0; i < pxCandidates.length; i += waveSize) {
      if (outerSignal && outerSignal.aborted) throw new Error('aborted');
      const batch = pxCandidates.slice(i, i + waveSize);
      const waveCtrl = new AbortController();
      const onOuterAbort = () => waveCtrl.abort();
      if (outerSignal) outerSignal.addEventListener('abort', onOuterAbort, { once: true });
      try {
        const won = await Promise.any(batch.map(async (px) => {
          const t0 = Date.now();
          incGlobalPxActive(px);
          try {
            const res = await fetchFollow(px, targetUrl, {
              headers: hdrs,
              timeoutMs: reqMeta.timeoutMs || 9500,
              headerTimeoutMs: reqMeta.headerTimeoutMs || 3800,
              maxBytes,
              strictMaxBytes: true,
              signal: waveCtrl.signal,
            }, 4);
            if (!res || res.status >= 400 || !res.body || !res.body.length) {
              throw new Error(`status ${res ? res.status : 0}`);
            }
            const dt = Math.max(1, Date.now() - t0);
            const kbps = (res.body.length / 1024) / (dt / 1000);
            const ct = res.headers['content-type'] || 'video/mp4';
            const fixedCt = (reqMeta.fixImageContentType && /^(?:image\/|application\/octet-stream)/i.test(ct))
              ? reqMeta.fixImageContentType
              : (reqMeta.forceContentType || ct);
            if (res.body.length >= 65536 && kbps < 60) {
              if (targetHost) markHostBad(targetHost, px, 6 * 60 * 1000);
            } else {
              if (targetHost) recordHostGood(targetHost, px, dt, res.body.length);
              if (dt <= maxLatencyMs) recordGoodProxy(px, dt);
            }
            return { px, status: res.status, contentType: fixedCt, body: res.body };
          } catch (e) {
            const msg = (e && e.message) || '';
            if (msg === 'aborted') throw e;
            if (msg === 'exceeds maxBytes') {
              sawOversize = true;
              throw e;
            }
            errs.push(`${px}:${msg}`);
            if (targetHost) {
              const isHardHostBlock = /status 403|status 401|status 429|empty response/i.test(msg);
              markHostBad(targetHost, px, isHardHostBlock ? 10 * 60 * 1000 : 20 * 1000);
            } else if (!/status 403|status 404/.test(msg)) {
              markBadProxy(px, 35 * 1000);
            }
            throw e;
          } finally {
            decGlobalPxActive(px);
          }
        }));
        waveCtrl.abort();
        if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
        return won;
      } catch {
        waveCtrl.abort();
        if (outerSignal) outerSignal.removeEventListener('abort', onOuterAbort);
        if (outerSignal && outerSignal.aborted) throw new Error('aborted');
        if (sawOversize) throw new Error('exceeds maxBytes');
      }
    }
    throw new Error(`${name}: fetch buffer failed (${errs.slice(0, 6).join(', ')})`);
  }

  async function racePipeFollow(pxCandidates, targetUrl, clientReqHeaders, clientRes, maxRedirects = 5, reqMeta = {}) {
    if (reqMeta.preferDirectFirst) {
      try {
        await tryDirectPipe(targetUrl, clientReqHeaders, clientRes, reqMeta);
        return;
      } catch { /* fall through to proxy pool if headers not sent */ }
      if (clientRes.headersSent || clientRes.writableEnded) return;
    }
    const targetHost = hostOf(targetUrl);
    const rawRange = String((clientReqHeaders && (clientReqHeaders.range || clientReqHeaders.Range)) || '');
    const rm = /^bytes=(\d+)-(\d*)$/i.exec(rawRange.trim());
    const origStart = rm ? parseInt(rm[1], 10) : 0;
    const origEnd = (rm && rm[2]) ? rm[2] : '';

    let curUrl = targetUrl;
    let curHdrs = clientReqHeaders;
    let totalSent = 0;
    let skipHeaders = false;
    const triedDead = new Set();

    for (let resumeAttempt = 0; resumeAttempt < 4; resumeAttempt++) {
      const poolList = pxCandidates.filter((p) => !triedDead.has(p));
      let lastErr = null;
      const errs = [];
      const waveSize = reqMeta.waveSize || 4;
      let wonHop = null;
      for (let i = 0; i < poolList.length; i += waveSize) {
        if (clientRes.writableEnded || clientRes.destroyed) return;
        const batch = poolList.slice(i, i + waveSize);
        let won = false;
        try {
          wonHop = await Promise.any(batch.map(async (px) => {
            try {
              const hop = await openPipeHop(px, curUrl, curHdrs, maxRedirects, reqMeta);
              if (won || clientRes.writableEnded || clientRes.destroyed) {
                try { hop.sock.destroy(); } catch {}
                throw new Error('race_lost');
              }
              won = true;
              return hop;
            } catch (e) {
              const msg = (e && e.message) || '';
              if (msg !== 'race_lost') {
                errs.push(`${px}:${msg}`);
                if (targetHost) {
                  const isHardHostBlock = /upstream 403|upstream 401|upstream 429|empty/i.test(msg);
                  markHostBad(targetHost, px, isHardHostBlock ? 10 * 60 * 1000 : 20 * 1000);
                } else if (!/^upstream 4(?:00|03|04|10)/.test(msg)) {
                  markBadProxy(px, 35 * 1000);
                }
              }
              throw e;
            }
          }));
          break;
        } catch (agg) {
          lastErr = (agg && agg.errors && agg.errors[0]) || agg;
        }
      }
      if (!wonHop) {
        if (skipHeaders && clientRes.headersSent && !clientRes.writableEnded) {
          try { clientRes.destroy(); } catch {}
        }
        throw (errs.length ? new Error(`${name}: ${errs.slice(0, 6).join(', ')}`) : (lastErr || new Error(`${name}: all proxy pipe attempts failed`)));
      }
      try {
        await pumpOpenedHop(wonHop, clientRes, reqMeta, skipHeaders);
        return;
      } catch (e) {
        if (e && e.isResumable && resumeAttempt < 3) {
          triedDead.add(wonHop.px);
          totalSent += e.receivedBody;
          if (e.finalUrl) curUrl = e.finalUrl;
          const nextStart = origStart + totalSent;
          curHdrs = { ...clientReqHeaders, range: origEnd ? `bytes=${nextStart}-${origEnd}` : `bytes=${nextStart}-` };
          delete curHdrs.Range;
          skipHeaders = true;
          continue;
        }
        if (clientRes.headersSent && !clientRes.writableEnded) {
          try { clientRes.destroy(); } catch {}
        }
        throw e;
      }
    }
  }

  function pipeFollow(px, targetUrl, clientReqHeaders, clientRes, maxRedirects = 5, reqMeta = {}) {
    return racePipeFollow([px], targetUrl, clientReqHeaders, clientRes, maxRedirects, reqMeta);
  }

  function getFastNodes(limit = 16) {
    const healthy = _good.filter((x) => !isCooledDown(x.px));
    if (!healthy.length) return [];
    const span = Math.min(healthy.length, 10);
    const n = Math.min(limit, healthy.length);
    const out = [];
    for (let i = 0; i < Math.min(n, span); i++) {
      out.push(healthy[(_rr + i) % span].px);
    }
    for (let i = span; i < n; i++) {
      out.push(healthy[i].px);
    }
    _rr = (_rr + 1) % span;
    return out;
  }

  function getFastNodesForHost(targetUrlOrHost, limit = 20, preferPx = null) {
    const host = targetUrlOrHost.includes('://') ? hostOf(targetUrlOrHost) : String(targetUrlOrHost || '').toLowerCase();
    const healthy = _good.filter((x) => !isCooledDown(x.px) && !isHostBad(host, x.px));
    const out = [];
    const gm = host ? _hostGood.get(host) : null;
    if (gm && gm.size) {
      const winners = [...gm.entries()]
        .filter(([px]) => !isCooledDown(px) && !isHostBad(host, px))
        .sort((a, b) => ((b[1].kbps || 0) - (a[1].kbps || 0)) || ((a[1].ms || 9999) - (b[1].ms || 9999)));
      for (const [px] of winners) {
        if (!out.includes(px)) out.push(px);
      }
    }
    if (preferPx && preferPx !== 'direct') {
      const cpx = canonPx(preferPx);
      if (!isCooledDown(cpx) && !isHostBad(host, cpx) && !out.includes(cpx)) out.push(cpx);
    }
    for (const x of healthy) {
      if (!out.includes(x.px)) out.push(x.px);
    }
    if (out.length < 6) {
      for (const px of getFastNodes(limit)) {
        if (!out.includes(px)) out.push(px);
      }
    }
    return out.slice(0, limit);
  }

  function getNextNode(excludeSet) {
    const healthy = _good.filter((x) => !isCooledDown(x.px) && (!excludeSet || !excludeSet.has(x.px)));
    if (!healthy.length) return null;
    const pick = healthy[_rr % healthy.length];
    _rr = (_rr + 1) % healthy.length;
    return pick.px;
  }

  async function waitForGood(timeoutMs = 3500) {
    if (_good.length > 0) return _good.length;
    if (!_refreshing) refreshPool(false).catch(() => {});
    await new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(done, timeoutMs);
      _waiters.push(done);
    });
    return _good.length;
  }

  async function fetchViaPool(targetUrl, rawOpts = {}, { hedges = 2, maxRetries = 6, preferPx = null, validate = null, pooled = true } = {}) {
    await waitForGood(3200);
    const targetHost = hostOf(targetUrl);
    const ordered = getFastNodesForHost(targetUrl, Math.max(maxRetries + 4, 16), preferPx);
    if (!ordered.length) throw new Error(`${name}: no verified proxy nodes available`);
    // Prefer proxies not currently busy on another pool/request to avoid per-proxy concurrency drops (socks5 eof)
    const idleFirst = [];
    const busyLater = [];
    for (const px of ordered) {
      if (px === preferPx || getGlobalPxActive(px) === 0) idleFirst.push(px);
      else busyLater.push(px);
    }
    const prioritized = [...idleFirst, ...busyLater];

    const tryNode = async (px) => {
      const t0 = Date.now();
      incGlobalPxActive(px);
      let res;
      try {
        res = pooled
          ? await fetchFollowPooled(px, targetUrl, rawOpts, 4)
          : await fetchFollow(px, targetUrl, rawOpts, 4);
      } catch (err) {
        const msg = (err && err.message) || '';
        if (targetHost) markHostBad(targetHost, px, /empty response|truncated/i.test(msg) ? 10 * 60 * 1000 : 25 * 1000);
        else markBadProxy(px, 3 * 60 * 1000);
        throw new Error(`${px}:${msg}`);
      } finally {
        decGlobalPxActive(px);
      }
      const bodyHead = res && res.body ? res.body.subarray(0, 400).toString('utf8') : '';
      const isAzenv = /REMOTE_ADDR\s*=|REQUEST_METHOD\s*=|REQUEST_URI\s*=/i.test(bodyHead);
      const valid = !isAzenv && (validate ? validate(res) : (res && res.status >= 200 && res.status < 400));
      if (!valid) {
        const status = res ? res.status : 0;
        if (isAzenv) {
          markBadProxy(px, 30 * 60 * 1000);
        } else if (status === 403 || status === 429 || status === 0) {
          if (targetHost) markHostBad(targetHost, px, 10 * 60 * 1000);
          else markBadProxy(px, 3 * 60 * 1000);
        } else if (status === 200 && targetHost) {
          markHostBad(targetHost, px, 2 * 60 * 1000);
        }
        throw new Error(`status ${isAzenv ? 'azenv' : (status || 'invalid')}`);
      }
      if (targetHost) recordHostGood(targetHost, px, Math.max(1, Date.now() - t0), res.body ? res.body.length : 0);
      return { ...res, px };
    };

    const capped = prioritized.slice(0, maxRetries);
    if (hedges > 1 && capped.length >= 2) {
      const errs = [];
      for (let i = 0; i < capped.length; i += hedges) {
        const batch = capped.slice(i, i + hedges);
        try {
          return await Promise.any(batch.map((px) => tryNode(px)));
        } catch (agg) {
          if (agg && Array.isArray(agg.errors)) {
            for (const e of agg.errors) errs.push(e && e.message);
          }
        }
      }
      throw new Error(`${name}: all proxy attempts failed (${errs.slice(0, 6).join(', ')})`);
    }

    let lastErr = null;
    for (const px of capped) {
      try {
        return await tryNode(px);
      } catch (e) {
        lastErr = e;
      }
    }
    throw (lastErr || new Error(`${name}: all proxy attempts failed`));
  }

  async function refreshPool(force = false) {
    if (_refreshing) return _refreshing;
    if (!force && Date.now() - _lastRefresh < 90 * 1000 && _good.length >= Math.min(20, targetGood)) {
      return poolStatus();
    }
    _refreshing = (async () => {
      const startGood = _good.length;
      const existing = _good.map((x) => x.px);
      const seedCandidates = [];
      for (const file of seedFiles) {
        try {
          const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
          const keys = Array.isArray(raw) ? raw.map((x) => x && x.px).filter(Boolean) : Object.keys(raw || {});
          for (const k of keys) seedCandidates.push(canonPx(k));
        } catch { /* ignore */ }
      }
      const stage1Live = await getSharedLiveTlsCandidates(seedFiles, 2200).catch(() => []);
      const candidates = [...new Set([...existing, ...seedCandidates, ...BASE_SEED_PROXIES, ...stage1Live])]
        .filter((px) => px && !isCooledDown(px));

      // Re-validate existing + seed nodes first, then Stage-2 probe TLS-screened live proxies
      const batchSize = 18;
      const maxProbes = _good.length >= targetGood ? 140 : 280;
      let probed = 0;

      for (let i = 0; i < candidates.length && probed < maxProbes; i += batchSize) {
        if (_good.length >= maxGood && i >= existing.length) break;
        const slice = candidates.slice(i, i + batchSize);
        probed += slice.length;
        await Promise.all(slice.map(async (px) => {
          const t0 = Date.now();
          try {
            const r = await probeFn(px, { fetchFollow, fetchFollowPooled, createKeepAliveSession });
            if (r && r.ok) {
              recordGoodProxy(px, r.ms || (Date.now() - t0));
            } else {
              if (r && r.cooldownMs) markBadProxy(px, r.cooldownMs);
              else if (existing.includes(px)) markBadProxy(px, 4 * 60 * 1000);
            }
          } catch {
            if (existing.includes(px)) markBadProxy(px, 4 * 60 * 1000);
          }
        }));
        if (_good.length > 0) saveCachedPool();
      }
      _lastRefresh = Date.now();
      saveCachedPool();
      return { ...poolStatus(), before: startGood, probed, stage1Live: stage1Live.length };
    })().finally(() => {
      _refreshing = null;
    });
    return _refreshing;
  }

  function startDaemon(intervalMs = 3 * 60 * 1000) {
    if (_refreshTimer) return;
    const scheduleNext = () => {
      const healthyN = _good.filter((x) => !isCooledDown(x.px)).length;
      const delay = healthyN < Math.min(20, targetGood) ? 25 * 1000 : intervalMs;
      _refreshTimer = setTimeout(() => {
        refreshPool(false).catch(() => {}).finally(scheduleNext);
      }, delay);
      if (_refreshTimer.unref) _refreshTimer.unref();
    };
    scheduleNext();
  }

  function poolStatus() {
    const healthy = _good.filter((x) => !isCooledDown(x.px));
    return {
      name,
      alwaysProxy,
      goodCount: healthy.length,
      coolingDown: _cooldown.size,
      topLatencyMs: healthy[0] ? healthy[0].ms : null,
      lastRefresh: _lastRefresh || null,
      refreshing: Boolean(_refreshing),
      nodes: healthy.slice(0, 8).map((x) => ({ px: x.px, ms: x.ms })),
    };
  }

  mergeVerifiedFile();

  return {
    name,
    alwaysProxy,
    canonPx,
    recordGoodProxy,
    markBadProxy,
    isCooledDown,
    getFastNodes,
    getFastNodesForHost,
    recordHostGood,
    markHostBad,
    getNextNode,
    waitForGood,
    fetchFollow,
    fetchFollowPooled,
    fetchViaPool,
    pipeFollow,
    racePipeFollow,
    raceFetchBuffer,
    refreshPool,
    startDaemon,
    poolStatus,
    createKeepAliveSession,
  };
}

module.exports = { createPool, canonPx, fetchPublicProxyCandidates, DEFAULT_UA };
