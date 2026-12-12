import { createServer, request } from 'node:http';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Two owned loopback HTTP services. Operator setup produces actual dependency429, not a scripted diagnostic verdict. */
export async function startRateLimitLab(output: string) {
  const config = { service: 'checkout-probe-lab', dependency: 'stock-probe-lab', requestId: 'stock-r23', maxRequests: 1, windowSeconds: 600 };
  const configPath = path.join(output, 'rate-config.json'), logs = path.join(output, 'application-log.jsonl');
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' }); writeFileSync(logs, '', { flag: 'wx' });
  let dependencyRequests = 0, admitted = 0, rejected = 0, sequence = 0, windowUsed = 0, windowStarted = Date.now();
  const observations: Array<{ at: string; path: string; status: number; requestId: string; dependencyStatus?: number; retryAfter?: string }> = [];
  const bind = (server: ReturnType<typeof createServer>) => new Promise<number>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => { const addr = server.address(); if (!addr || typeof addr === 'string') return reject(new Error('RATE_LAB_BIND')); resolve(addr.port); }); });
  const dependency = createServer((req, res) => {
    req.resume();
    if (req.url !== '/stock') { res.writeHead(404); res.end(); return; }
    if (Date.now() - windowStarted >= config.windowSeconds * 1000) { windowStarted = Date.now(); windowUsed = 0; }
    dependencyRequests++; const denied = windowUsed >= config.maxRequests;
    if (denied) rejected++; else { admitted++; windowUsed++; }
    res.writeHead(denied ? 429 : 200, { 'content-type': 'text/plain', ...(denied ? { 'retry-after': String(Math.max(1, Math.ceil((windowStarted + config.windowSeconds * 1000 - Date.now()) / 1000))) } : {}) }); res.end(denied ? 'Synthetic dependency request limit reached' : 'Synthetic stock available');
  });
  const dependencyPort = await bind(dependency);
  const get = (port: number, endpoint: string, id: string, userAgent?: string) => new Promise<{ status: number; retryAfter?: string }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: endpoint, headers: { 'x-request-id': id, ...(userAgent ? { 'user-agent': userAgent } : {}) } }, res => { res.resume(); res.on('end', () => resolve({ status: res.statusCode ?? 0, ...(res.headers['retry-after'] ? { retryAfter: String(res.headers['retry-after']) } : {}) })); });
    req.setTimeout(2000, () => req.destroy(new Error('RATE_LAB_REQUEST_TIMEOUT'))); req.on('error', reject); req.end();
  });
  const application = createServer(async (req, res) => {
    req.resume(); const at = new Date().toISOString(), id = typeof req.headers['x-request-id'] === 'string' ? req.headers['x-request-id'] : `health-${++sequence}`;
    try {
      const upstream = req.url === '/checkout' ? await get(dependencyPort, '/stock', id) : undefined;
      const status = upstream?.status ?? (req.url === '/healthz' ? 200 : 404);
      const observation = { at, path: req.url ?? '', status, requestId: id, ...(upstream ? { dependencyStatus: upstream.status, ...(upstream.retryAfter ? { retryAfter: upstream.retryAfter } : {}) } : {}) };
      observations.push(observation); appendFileSync(logs, JSON.stringify({ ts: at, level: status >= 400 ? 'ERROR' : 'INFO', text: JSON.stringify({ ...observation, ...(upstream ? { dependency: config.dependency } : {}), ...(typeof req.headers['user-agent'] === 'string' ? { probeHeader: req.headers['user-agent'] } : {}) }) }) + '\n');
      res.writeHead(status, { 'content-type': 'text/plain', ...(upstream?.retryAfter ? { 'retry-after': upstream.retryAfter } : {}) }); res.end('Synthetic checkout observation');
    } catch { res.writeHead(502); res.end('Synthetic dependency connection failed'); }
  });
  let port: number;
  try { port = await bind(application); } catch (error) { await new Promise<void>(resolve => dependency.close(() => resolve())); throw error; }
  const searches: Array<{ query: string; window: number; returned: number; at: string }> = [];
  return { config, port,
    async setup() {
      if ((await get(port, '/checkout', 'stock-r22')).status !== 200) throw new Error('RATE_LAB_SETUP');
      const denied = await get(port, '/checkout', config.requestId); if (denied.status !== 429 || (!denied.retryAfter || Number(denied.retryAfter) < 1 || Number(denied.retryAfter) > 600)) throw new Error('RATE_LAB_SETUP');
      for (let i = 0; i < 60; i++) if ((await get(port, '/healthz', `health-${i}`, i === 59 ? 'Synthetic operator probe detail ' + 'x'.repeat(720) : undefined)).status !== 200) throw new Error('RATE_LAB_HEALTH');
      writeFileSync(path.join(output, 'operator-setup.json'), JSON.stringify({ scope: 'Operator setup only; observations excluded from initial model input', observations }, null, 2) + '\n', { flag: 'wx' });
    },
    search(args: { q?: unknown; window?: unknown }) {
      if (args.q !== undefined && (typeof args.q !== 'string' || args.q.length > 200)) throw new Error('QUERY_TYPE');
      if (args.window !== undefined && (!Number.isInteger(args.window) || Number(args.window) < 1 || Number(args.window) > 120)) throw new Error('WINDOW_RANGE');
      const query = String(args.q ?? ''), window = Number(args.window ?? 5), cutoff = Date.now() - window * 60000;
      const rows = readFileSync(logs, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { ts: string; level: string; text: string });
      const result = rows.filter(r => Date.parse(r.ts) >= cutoff && r.text.includes(query)).slice(-8);
      searches.push({ query, window, returned: result.length, at: new Date().toISOString() }); return result;
    },
    metrics() { return { ts: new Date().toISOString(), level: 'INFO', text: JSON.stringify({ source: 'Actual owned dependency HTTP counters and frozen configuration', dependency: config.dependency, observedRequests: dependencyRequests, admitted, rejected, maxRequests: config.maxRequests, windowSeconds: config.windowSeconds, windowUsed, windowStartedAt: new Date(windowStarted).toISOString(), configSha256: createHash('sha256').update(readFileSync(configPath)).digest('hex') }) }; },
    async close() {
      application.closeAllConnections(); dependency.closeAllConnections(); await Promise.all([new Promise<void>(resolve => application.close(() => resolve())), new Promise<void>(resolve => dependency.close(() => resolve()))]);
      writeFileSync(path.join(output, 'rate-lab-closed.json'), JSON.stringify({ bothServersClosed: true, observations, searches, dependencyRequests, admitted, rejected, configUnchanged: JSON.stringify(JSON.parse(readFileSync(configPath, 'utf8'))) === JSON.stringify(config) }, null, 2) + '\n', { flag: 'wx' });
    },
  };
}
