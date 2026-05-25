const http = require('http');
const ROUTERS = (process.env.ROUTERS || 'http://172.17.0.1:11400,http://172.17.0.1:11599').split(',');
const PORT = parseInt(process.env.PORT || '8700');
const DISCOVERY_INTERVAL = parseInt(process.env.DISCOVERY_INTERVAL || '60000');
const PROBE_INTERVAL = parseInt(process.env.PROBE_INTERVAL || '300000');
const PROBE_TIMEOUT = parseInt(process.env.PROBE_TIMEOUT || '8000');
const PROBE_SPACING = parseInt(process.env.PROBE_SPACING || '10000');
const EMBED_PATTERNS = /nomic|bge|bert|embed/i;
const CB_THRESHOLD = 3;
const CB_BACKOFF = 1800000;

let catalog = {};
let discoveryRan = false;

function httpGet(urlStr, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.get({ hostname: u.hostname, port: u.port, path: u.pathname, timeout }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d) }); } catch(e) { resolve({ status: res.statusCode, body: d }); } });
    });
    req.on('error', e => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
}

function httpPost(urlStr, body, timeout) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const data = JSON.stringify(body);
    const req = http.request({ hostname: u.hostname, port: u.port, path: u.pathname, method: 'POST', timeout,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(d) }); } catch(e) { resolve({ status: res.statusCode, body: d }); } });
    });
    req.on('error', e => reject(e));
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.end(data);
  });
}

async function discover() {
  const seen = {};
  for (const base of ROUTERS) {
    try {
      const r = await httpGet(base + '/v1/models', 5000);
      if (r.status === 200 && r.body && r.body.data) {
        for (const m of r.body.data) {
          if (!m.id) continue;
          if (!seen[m.id]) seen[m.id] = { id: m.id, routers: [], port: m.port || null, isEmbed: EMBED_PATTERNS.test(m.id), probeStatus: 'unknown', probeReason: null, probedAt: null, cbFails: 0, cbBackoffUntil: 0 };
          seen[m.id].routers.push(base);
          if (m.port) seen[m.id].port = m.port;
        }
      }
    } catch (e) { console.error('[discover] ' + base + ': ' + e.message); }
  }
  for (const id of Object.keys(seen)) {
    if (catalog[id]) { seen[id].probeStatus = catalog[id].probeStatus; seen[id].probeReason = catalog[id].probeReason; seen[id].probedAt = catalog[id].probedAt; seen[id].cbFails = catalog[id].cbFails; seen[id].cbBackoffUntil = catalog[id].cbBackoffUntil; }
  }
  // Guardrail 2: preserve stale entries from unreachable routers
  for (const id of Object.keys(catalog)) { if (!seen[id]) { seen[id] = catalog[id]; seen[id].probeReason = (seen[id].probeReason || '') + ' (stale-discovery)'; } }
  catalog = seen;
  discoveryRan = true;
  console.log('[discover] found ' + Object.keys(catalog).length + ' models across ' + ROUTERS.length + ' routers');
}

async function probeOne(id, entry) {
  const now = Date.now();
  if (entry.cbBackoffUntil > now) return;
  const router = entry.routers[0];
  if (!router) { entry.probeStatus = 'unavailable'; entry.probeReason = 'no_router'; entry.probedAt = now; return; }
  try {
    let r;
    if (entry.isEmbed) {
      r = await httpPost(router + '/v1/embeddings', { model: id, input: 'test' }, PROBE_TIMEOUT);
    } else {
      r = await httpPost(router + '/v1/chat/completions', { model: id, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false }, PROBE_TIMEOUT);
    }
    if (r.status === 200) {
      entry.probeStatus = 'ready'; entry.probeReason = null; entry.cbFails = 0;
    } else if (r.status === 400 && r.body && typeof r.body === 'object' && JSON.stringify(r.body).includes('chat_template')) {
      entry.probeStatus = 'degraded'; entry.probeReason = 'chat_template_missing'; entry.cbFails = 0;
    } else if (r.status === 502) {
      entry.cbFails++;
      entry.probeStatus = entry.cbFails >= CB_THRESHOLD ? 'unavailable' : 'degraded';
      entry.probeReason = (r.body && typeof r.body === 'object' && r.body.error) ? String(r.body.error).slice(0, 200) : 'upstream_502';
      if (entry.cbFails >= CB_THRESHOLD) entry.cbBackoffUntil = now + CB_BACKOFF;
    } else {
      entry.probeStatus = 'degraded'; entry.probeReason = 'status_' + r.status;
    }
  } catch (e) {
    entry.cbFails++;
    entry.probeStatus = entry.cbFails >= CB_THRESHOLD ? 'unavailable' : 'degraded';
    entry.probeReason = e.message;
    if (entry.cbFails >= CB_THRESHOLD) entry.cbBackoffUntil = now + CB_BACKOFF;
  }
  entry.probedAt = now;
}

async function probeAll() {
  const ids = Object.keys(catalog);
  for (const id of ids) {
    await probeOne(id, catalog[id]);
    await new Promise(r => setTimeout(r, PROBE_SPACING));
  }
  const summary = ids.map(id => id + '=' + catalog[id].probeStatus).join(', ');
  console.log('[probeAll] ' + summary);
}

function buildResponse() {
  const data = Object.values(catalog).map(e => ({
    id: e.id, object: 'model', created: 1700000000, owned_by: 'riven',
    permission: [], root: e.id, parent: null,
    'x-status': e.probeStatus, 'x-routers': e.routers, 'x-reason': e.probeReason,
    'x-last-probe': e.probedAt ? new Date(e.probedAt).toISOString() : null,
    'x-capabilities': e.isEmbed ? ['embeddings'] : (e.probeReason === 'chat_template_missing' ? ['text_completion'] : ['chat']),
    'x-port': e.port
  }));
  return { object: 'list', data };
}

const server = http.createServer((req, res) => {
  if (req.url === '/catalog' || req.url === '/v1/models') {
    const body = JSON.stringify(buildResponse());
    res.writeHead(200, { 'content-type': 'application/json', 'x-riven-catalog': 'v1' });
    res.end(body);
  } else if (req.url === '/healthz') {
    res.writeHead(discoveryRan ? 200 : 503);
    res.end(discoveryRan ? 'ok' : 'not_ready');
  } else {
    res.writeHead(404); res.end('not found');
  }
});

server.listen(PORT, () => {
  console.log('[riven-catalog] listening on ' + PORT);
  discover().then(() => probeAll());
  setInterval(() => discover(), DISCOVERY_INTERVAL);
  setInterval(() => probeAll(), PROBE_INTERVAL);
});
