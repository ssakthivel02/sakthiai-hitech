import { createServer, request } from 'node:http';
import { appendFileSync, readFileSync, statSync, statfsSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';

/** Small synthetic application quota, NOT a host disk-full experiment. No external service or secrets. */
export async function startQueryLab(output: string) {
  const payload = path.join(output, 'synthetic-payload.bin'), logs = path.join(output, 'application-log.jsonl');
  const config = { service: 'upload-query-lab', quotaBytes: 16_384, requestId: 'upload-r17', scope: 'Synthetic application quota; no customer data' };
  writeFileSync(path.join(output, 'application-config.json'), JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(payload, Buffer.alloc(config.quotaBytes, 65), { flag: 'wx' });
  writeFileSync(logs, '', { flag: 'wx' });
  let sequence = 0;
  const events: Array<{ at: string; method: string; path: string; status: number }> = [];
  const server = createServer((req, res) => {
    const at = new Date().toISOString(), id = req.headers['x-lab-request-id'] ?? `health-${++sequence}`;
    const denied = req.method === 'PUT' && req.url === '/upload' && statSync(payload).size + 1 > config.quotaBytes;
    const status = denied ? 507 : req.method === 'GET' && req.url === '/healthz' ? 200 : 404;
    const text = JSON.stringify({ request_id: id, method: req.method, path: req.url, status, ...(denied ? { error: 'Application storage quota exceeded; host storage is a separate resource' } : {}) });
    appendFileSync(logs, JSON.stringify({ ts: at, level: denied ? 'ERROR' : 'INFO', text }) + '\n');
    events.push({ at, method: req.method ?? '', path: req.url ?? '', status });
    req.resume(); res.writeHead(status, { 'content-type': 'text/plain' }); res.end(denied ? 'Upload denied by application quota' : 'Synthetic service ready');
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  const address = server.address(); if (!address || typeof address === 'string') throw new Error('QUERY_LAB_BIND');
  const perform = (method: string, endpoint: string, requestId?: string) => new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: address.port, method, path: endpoint, ...(requestId ? { headers: { 'x-lab-request-id': requestId } } : {}) }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.setTimeout(2000, () => req.destroy(new Error('QUERY_LAB_TIMEOUT'))); req.on('error', reject); req.end();
  });
  const setup = async () => {
    if (await perform('PUT', '/upload', config.requestId) !== 507) throw new Error('QUERY_LAB_SETUP');
    for (let n = 0; n < 32; n++) if (await perform('GET', '/healthz') !== 200) throw new Error('QUERY_LAB_HEALTH');
    writeFileSync(path.join(output, 'operator-setup.json'), JSON.stringify({ requests: events, note: 'Operator setup only; not included in initial model input' }, null, 2) + '\n', { flag: 'wx' });
  };
  const searches: Array<{ query: string; window: number; returned: number; at: string }> = [];
  const search = (args: { q?: unknown; window?: unknown }) => {
    if (args.q !== undefined && (typeof args.q !== 'string' || args.q.length > 200)) throw new Error('QUERY_TYPE');
    if (args.window !== undefined && (!Number.isInteger(args.window) || Number(args.window) < 1 || Number(args.window) > 120)) throw new Error('WINDOW_RANGE');
    const query = typeof args.q === 'string' ? args.q : '', window = Number(args.window ?? 5), cutoff = Date.now() - window * 60_000;
    const rows = readFileSync(logs, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { ts: string; level: string; text: string });
    const found = rows.filter(row => Date.parse(row.ts) >= cutoff && row.text.includes(query)).slice(-8);
    searches.push({ query, window, returned: found.length, at: new Date().toISOString() });
    return found;
  };
  const metrics = () => ({ ts: new Date().toISOString(), level: 'INFO', text: JSON.stringify({ origin: 'actual-synthetic-file-size-and-config', usedBytes: statSync(payload).size, applicationQuotaBytes: config.quotaBytes, hostAvailableBytes: statfsSync(output).bavail * statfsSync(output).bsize, configSha256: createHash('sha256').update(readFileSync(path.join(output, 'application-config.json'))).digest('hex') }) });
  return { setup, search, metrics, config, port: address.port, async close() {
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
    writeFileSync(path.join(output, 'query-lab-closed.json'), JSON.stringify({ closed: true, loopback: true, operatorRequests: events, diagnosticSearches: searches, payloadBytesAfter: statSync(payload).size, quotaBytes: config.quotaBytes, applicationConfigUnchanged: JSON.parse(readFileSync(path.join(output, 'application-config.json'), 'utf8')).quotaBytes === config.quotaBytes }, null, 2) + '\n');
  } };
}
