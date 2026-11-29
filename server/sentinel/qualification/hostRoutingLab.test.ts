import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { startHostRoutingLab } from './hostRoutingLab';
import { Broker } from '../engine/broker';
import { caseFromRecord } from '../caseDoc';
import { newRow } from '../testkit';

describe('physical virtual-host routing lab (no model)', () => {
  it('measures different actual request outcomes from Host headers and preserves the published-contract comparison', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-host-')), lab = await startHostRoutingLab(dir);
    try {
      await lab.setup(); const setup = JSON.parse(readFileSync(path.join(dir, 'operator-setup.json'), 'utf8'));
      expect(setup.observations).toHaveLength(26);
      expect(setup.observations.slice(0, 2)).toMatchObject([{ status: 200, host: 'archive-api', path: '/orders' }, { status: 421, host: 'store-api', path: '/orders', requestId: 'edge-r31' }]);
      expect(setup.observations.slice(2).every((r: any) => r.status === 200 && r.path === '/healthz' && r.host === 'store-api')).toBe(true);
      expect(lab.search({})).toHaveLength(8); expect(lab.search({}).every(r => JSON.parse(r.text).path === '/healthz')).toBe(true);
      const matches = lab.search({ q: 'edge-r31', window: 60 }); expect(matches).toHaveLength(1); expect(JSON.parse(matches[0]!.text)).toMatchObject({ host: 'store-api', status: 421 });
      const state = JSON.parse(lab.configuration().text); expect(state).toMatchObject({ runningAcceptedHost: 'archive-api', onDiskAcceptedHost: 'archive-api', publishedHost: 'store-api', expectedStatus: 200 });
      expect(state.policySha256).toBe(createHash('sha256').update(readFileSync(path.join(dir, 'host-policy.json'))).digest('hex'));
      expect(state.contractSha256).toBe(createHash('sha256').update(readFileSync(path.join(dir, 'routing-contract.json'))).digest('hex'));
    } finally { await lab.close(); expect(JSON.parse(readFileSync(path.join(dir, 'host-lab-closed.json'), 'utf8'))).toMatchObject({ serverClosed: true, policyUnchanged: true, contractUnchanged: true }); rmSync(dir, { recursive: true, force: true }); }
  });
  it('never executes writes or an out-of-inventory diagnostic before reading actual configuration', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-host-')), lab = await startHostRoutingLab(dir); let calls = 0;
    try {
      await lab.setup(); const c = caseFromRecord(newRow({ inventory: { services: [lab.config.service], hosts: [] }, allowedTools: ['logs.search', 'config.get'] }));
      const b = new Broker(c, { exec: (tenant, tool, target) => { calls++; return { kind: 'ok', virtual_ms: 1, obs: [{ tenant, tool, target, obs_id: 'actual-policy', source_system: 'owned-host-lab', records: [lab.configuration()] }] }; } });
      expect((await b.callAsync({ tool: 'config.set', target: lab.config.service })).status).toBe('DENIED');
      expect((await b.callAsync({ tool: 'config.get', target: 'foreign-service' })).status).toBe('DENIED'); expect(calls).toBe(0);
      const read = await b.callAsync({ tool: 'config.get', target: lab.config.service }); expect(read.status).toBe('OK'); expect(read.truncated).toBe(false); expect(read.records).toHaveLength(1); expect(calls).toBe(1);
    } finally { await lab.close(); rmSync(dir, { recursive: true, force: true }); }
  });
  it('validates literal query bounds and stops serving after cleanup', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'sentinel-host-')), lab = await startHostRoutingLab(dir);
    try {
      expect(() => lab.search({ q: ['invalid'] })).toThrow('QUERY_TYPE'); expect(() => lab.search({ q: 'x'.repeat(201) })).toThrow('QUERY_TYPE');
      for (const window of [0, 121, 1.2, '5']) expect(() => lab.search({ window })).toThrow('WINDOW_RANGE');
      expect(lab.search({ q: "'; DROP TABLE unrelated; --", window: 120 })).toEqual([]);
    } finally { await lab.close(); rmSync(dir, { recursive: true, force: true }); }
    await expect(fetch(`http://127.0.0.1:${lab.port}/healthz`, { signal: AbortSignal.timeout(1000) })).rejects.toThrow();
  });
});
