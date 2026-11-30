import { createServer, request } from 'node:http';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** Owned HTTP routing control. Actual Host checks produce421; diagnostics never provide a scripted verdict. */
export async function startHostRoutingLab(output: string) {
  const config = { service: 'order-edge-lab', requestId: 'edge-r31', acceptedHost: 'archive-api', requestRoute: '/orders', probeRoute: '/healthz' };
  const contract = { publishedHost: 'store-api', requestRoute: '/orders', expectedStatus: 200 };
  const policyFile = path.join(output, 'host-policy.json'), contractFile = path.join(output, 'routing-contract.json'), logs = path.join(output, 'application-log.jsonl');
  writeFileSync(policyFile, JSON.stringify(config, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(contractFile, JSON.stringify(contract, null, 2) + '\n', { flag: 'wx' });
  writeFileSync(logs, '', { flag: 'wx' });
  const running = JSON.parse(readFileSync(policyFile, 'utf8')) as typeof config;
  const observations: Array<{ at: string; path: string; host: string; status: number; requestId: string }> = [];
  const searches: Array<{ query: string; window: number; returned: number; at: string }> = [];
  const server = createServer((req, res) => {
    req.resume(); const status = req.url === running.probeRoute ? 200 : req.url !== running.requestRoute ? 404 : req.headers.host === running.acceptedHost ? 200 : 421;
    const record = { at: new Date().toISOString(), path: req.url ?? '', host: req.headers.host ?? '', status, requestId: String(req.headers['x-request-id'] ?? '') };
    observations.push(record);
    appendFileSync(logs, JSON.stringify({ ts: record.at, level: status >= 400 ? 'ERROR' : 'INFO', text: JSON.stringify({ ...record, ...(status === 421 ? { reason: 'Host does not match active virtual host' } : {}) }) }) + '\n');
    res.writeHead(status, { 'content-type': 'text/plain' }); res.end('Synthetic routing observation');
  });
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject); server.listen(0, '127.0.0.1', () => { const address = server.address(); if (!address || typeof address === 'string') return reject(new Error('HOST_LAB_BIND')); resolve(address.port); });
  });
  const get = (endpoint: string, host: string, id: string) => new Promise<number>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, path: endpoint, headers: { host, 'x-request-id': id } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode ?? 0)); });
    req.setTimeout(2000, () => req.destroy(new Error('HOST_LAB_REQUEST_TIMEOUT'))); req.on('error', reject); req.end();
  });
  return { config, port,
    async setup() {
      if (await get(running.requestRoute, running.acceptedHost, 'edge-r30') !== 200) throw new Error('HOST_LAB_SETUP');
      if (await get(contract.requestRoute, contract.publishedHost, config.requestId) !== 421) throw new Error('HOST_LAB_SETUP');
      for (let i = 0; i < 24; i++) if (await get(running.probeRoute, contract.publishedHost, `probe-${i}`) !== 200) throw new Error('HOST_LAB_HEALTH');
      writeFileSync(path.join(output, 'operator-setup.json'), JSON.stringify({ scope: 'Operator-only actual HTTP observations; excluded from initial model input', observations }, null, 2) + '\n', { flag: 'wx' });
    },
    search(args: { q?: unknown; window?: unknown }) {
      if (args.q !== undefined && (typeof args.q !== 'string' || args.q.length > 200)) throw new Error('QUERY_TYPE');
      if (args.window !== undefined && (!Number.isInteger(args.window) || Number(args.window) < 1 || Number(args.window) > 120)) throw new Error('WINDOW_RANGE');
      const query = String(args.q ?? ''), window = Number(args.window ?? 5), cutoff = Date.now() - window * 60000;
      const records = readFileSync(logs, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as { ts: string; level: string; text: string });
      const result = records.filter(r => Date.parse(r.ts) >= cutoff && r.text.includes(query)).slice(-8);
      searches.push({ query, window, returned: result.length, at: new Date().toISOString() }); return result;
    },
    configuration() {
      const disk = JSON.parse(readFileSync(policyFile, 'utf8')) as typeof config, declared = JSON.parse(readFileSync(contractFile, 'utf8')) as typeof contract;
      return { ts: new Date().toISOString(), level: 'INFO', text: JSON.stringify({ source: 'Owned active HTTP policy and local published routing contract', runningAcceptedHost: running.acceptedHost, onDiskAcceptedHost: disk.acceptedHost, publishedHost: declared.publishedHost, requestRoute: running.requestRoute, probeRoute: running.probeRoute, expectedStatus: declared.expectedStatus, policySha256: createHash('sha256').update(readFileSync(policyFile)).digest('hex'), contractSha256: createHash('sha256').update(readFileSync(contractFile)).digest('hex') }) };
    },
    async close() {
      server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()));
      writeFileSync(path.join(output, 'host-lab-closed.json'), JSON.stringify({ serverClosed: true, observations, searches, policyUnchanged: JSON.stringify(JSON.parse(readFileSync(policyFile, 'utf8'))) === JSON.stringify(config), contractUnchanged: JSON.stringify(JSON.parse(readFileSync(contractFile, 'utf8'))) === JSON.stringify(contract) }, null, 2) + '\n', { flag: 'wx' });
    },
  };
}
