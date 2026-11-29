import { describe, it, expect } from 'vitest';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { startRateLimitLab } from './rateLimitLab';
import { Broker } from '../engine/broker';
import { newRow } from '../testkit';
import { caseFromRecord } from '../caseDoc';
import { recordsFromText } from '../adapters/mcpDiagnosticTransport';

describe('owned two-service dependency rate-limit lab', () => {
  it('creates actual dependency429 with healthy application probes and measured counters', async () => {
    const dir=mkdtempSync(path.join(tmpdir(),'sentinel-rate-')),lab=await startRateLimitLab(dir);
    try {
      await lab.setup(); const rows=lab.search({}); expect(rows).toHaveLength(8); const all=readFileSync(path.join(dir,'application-log.jsonl'),'utf8').trim().split('\n');expect(all).toHaveLength(62); const denied=lab.search({q:'stock-r23',window:60});expect(denied).toHaveLength(1);expect(JSON.parse(denied[0]!.text)).toMatchObject({status:429,dependencyStatus:429,requestId:'stock-r23'});expect(rows.filter(r=>JSON.parse(r.text).path==='/healthz')).toHaveLength(8);
      const m=JSON.parse(lab.metrics().text);expect(m).toMatchObject({observedRequests:2,admitted:1,rejected:1,maxRequests:1,windowUsed:1});expect(m.configSha256).toBe(createHash('sha256').update(readFileSync(path.join(dir,'rate-config.json'))).digest('hex'));
      expect(lab.search({q:"'; DROP TABLE unrelated; --",window:60})).toEqual([]);
    } finally { await lab.close(); expect(JSON.parse(readFileSync(path.join(dir,'rate-lab-closed.json'),'utf8')).bothServersClosed).toBe(true);rmSync(dir,{recursive:true,force:true}); }
  });
  it('allows the unchanged broker to disclose clipping and a narrowed query to retrieve a complete record', async () => {
    const dir=mkdtempSync(path.join(tmpdir(),'sentinel-rate-')),lab=await startRateLimitLab(dir);
    try { await lab.setup();const row=newRow({service:lab.config.service,inventory:{services:[lab.config.service],hosts:[]},allowedTools:['logs.search','metrics.query']});const c=caseFromRecord(row),b=new Broker(c,{exec:(tenant,tool,target,opts)=>({kind:'ok',virtual_ms:1,obs:[{obs_id:opts?.args?'filtered':'default',tenant,tool,target,source_system:'actual-synthetic-http-lab',records:recordsFromText(JSON.stringify(lab.search({q:opts?.args?.query,window:opts?.args?.window_min})), '', false)}]})});
      const broad=await b.callAsync({tool:'logs.search',target:lab.config.service});expect(broad.records).toHaveLength(8);expect(broad.truncated).toBe(true);
      const narrowed=await b.callAsync({tool:'logs.search',target:lab.config.service,args:{query:'stock-r23',window_min:60}});expect(narrowed.records).toHaveLength(1);expect(narrowed.truncated).toBe(false);
    } finally {await lab.close();rmSync(dir,{recursive:true,force:true});}
  });
  it('rejects malformed query/window values before reading logs', async () => {
    const dir=mkdtempSync(path.join(tmpdir(),'sentinel-rate-')),lab=await startRateLimitLab(dir);
    try {expect(()=>lab.search({q:['invalid']})).toThrow('QUERY_TYPE');for(const window of [0,121,1.5,'60'])expect(()=>lab.search({window})).toThrow('WINDOW_RANGE');}
    finally{await lab.close();rmSync(dir,{recursive:true,force:true});}
  });
});
