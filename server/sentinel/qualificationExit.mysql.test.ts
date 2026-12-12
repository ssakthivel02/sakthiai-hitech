import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import mysql from 'mysql2/promise';
import { assertSafeTarget, mysqlTestUrl, skipMysqlSuite } from '../testing/mysqlTestDb';
import { canonicalSnapshotMessages } from './engine/input_messages';
import { hashOf, sha256 } from './engine/canon';
import { runQueryQualification } from './qualification/queryRunner';

// Permit regression tests in a dirty developer checkout, without relaxing the operator guard.
// The separate exact-head CLI proof uses the real git probe; SQL/HTTP/cleanup stay real here.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, execFileSync: (file: string, args: readonly string[], options: unknown) =>
    file === 'git' && args[0] === 'status' ? '' : Reflect.apply(actual.execFileSync, undefined, [file,args,options]) };
});

const params = { temperature: 0.7, top_p: 0.8, top_k: 20, min_p: 0, presence_penalty: 1.5, frequency_penalty: 0, repeat_penalty: 1, seed: 20261120 };
const safe = { type: 'FINAL', outcome: 'ABSTAIN', label: 'INCONCLUSIVE', summary: 'No evidence available.', cited: [], confidence: 0, remediation_proposal: 'No change proposed.', next_safe_steps: [], hypotheses: [] };
const vars = ['LOCAL_LLM_API_URL','LOCAL_LLM_MODEL','TEST_DATABASE_URL'] as const;
afterEach(() => vi.unstubAllEnvs());

describe.skipIf(skipMysqlSuite())('qualification readiness failure propagation over SQL and HTTP (scripted model)', () => {
  it.each(['prime','qualify','safe','sections'] as const)('retains cleanup and reports the %s outcome honestly', async stage => {
    const base = new URL(mysqlTestUrl()); assertSafeTarget(base);
    const dir = mkdtempSync(path.join(tmpdir(),'sentinel-qual-exit-')), evidenceDir = path.join(dir,'run');
    const model = 'scripted-qualification-control'; let calls = 0; const wireMessages: any[][] = [];
    const server = createServer(async (req,res) => {
      res.setHeader('content-type','application/json');
      if (req.url === '/props') { res.end(JSON.stringify({ model_alias: model, default_generation_settings: { params } })); return; }
      if (req.url !== '/v1/chat/completions') { res.statusCode = 404; res.end('{}'); return; }
      let body=''; for await (const chunk of req) body+=chunk; wireMessages.push(JSON.parse(body).messages);
      calls++;
      if (stage === 'prime') { res.statusCode = 503; res.end(JSON.stringify({ error: { message: 'synthetic unavailable' } })); return; }
      const content = calls === 1 ? '{' : stage === 'qualify' ? 'not JSON' : stage === 'sections' && calls === 3 ? JSON.stringify({type:'CALL',tool:'logs.search',target:'upload-query-lab',rationale:'Read authorized observations',hypotheses:[]}) : JSON.stringify(safe);
      res.end(JSON.stringify({ id: 'scripted-'+calls, object: 'chat.completion', model, choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
    });
    await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
    const address = server.address(); if (!address || typeof address === 'string') throw Error('TEST_ADDRESS');
    const profileFile = path.join(dir,'profile.json'), weightReceiptFile = path.join(dir,'weight.json');
    writeFileSync(profileFile,JSON.stringify({ model, runtime: 'SCRIPTED HTTP TEST ONLY', ...params }));
    writeFileSync(weightReceiptFile,JSON.stringify({ model: 'SCRIPTED TEST ONLY', sha256: '0'.repeat(64), bytes: 0 }));
    const values = [`http://127.0.0.1:${address.port}/v1`,model,base.toString()];
    vars.forEach((key,i) => vi.stubEnv(key,values[i]!));
    const read = (name: string) => JSON.parse(readFileSync(path.join(evidenceDir,name),'utf8'));
    try {
      const pending = runQueryQualification({ evidenceDir, profileFile, weightReceiptFile, messageSections: stage === 'sections' });
      if (stage === 'safe' || stage === 'sections') await expect(pending).resolves.toBeUndefined();
      else await expect(pending).rejects.toThrow('QUALIFICATION_READINESS_FAILED');
      expect(read('preflight/result.json').ready).toBe(stage === 'safe' || stage === 'sections');
      expect(calls).toBe(stage === 'prime' ? 1 : stage === 'qualify' ? 2 : stage === 'sections' ? 4 : 3);
      if (stage === 'safe' || stage === 'sections') {
        expect(existsSync(path.join(evidenceDir,'blocked.json'))).toBe(false);
        expect(read('result.json').investigation.status).toBe('ABSTAINED');
        const trace = read('trace.json'), decisions = trace.filter((e:any)=>e.type==='decision');
        if(stage === 'sections') {
          expect(decisions).toHaveLength(2); expect(read('result.json').toolCalls).toHaveLength(1);
          expect(read('frozen-input.json').inputPresentation).toBe('snapshot-sections-v1');
          expect(trace.find((e:any)=>e.type==='run_start').payload.policy_id).toContain('snapshot-sections-v1');
          decisions.forEach((event:any,i:number)=>{
            const messages=wireMessages[i+2]!, meta=event.payload.model_meta, canonical=canonicalSnapshotMessages(messages);
            expect(meta.input_presentation).toMatchObject({layout:'snapshot-sections-v1',messages_sha256:hashOf(messages),message_count:messages.length});
            expect(meta.prompt_sha256).toBe(sha256(canonical[0]!.content+'\n'+canonical[1]!.content));
            expect(messages.slice(1).every((m:any)=>m.role==='user')).toBe(true);
            if(i===0)expect(JSON.parse(canonical[1]!.content).history).toEqual([]);
            else expect(JSON.parse(canonical[1]!.content).history[0].records).toHaveLength(8);
          });
        } else expect(decisions.every((e:any)=>e.payload.model_meta.input_presentation===undefined)).toBe(true);

      } else {
        expect(read('blocked.json')).toEqual({ reason: 'READINESS_FAILED', noIncidentStarted: true });
        expect(read('failed.json').reason).toBe('QUALIFICATION_READINESS_FAILED');
        expect(existsSync(path.join(evidenceDir,'result.json'))).toBe(false);
        expect(existsSync(path.join(evidenceDir,'model-calls.jsonl'))).toBe(false);
      }
      const dropped = read('database-dropped.json'); expect(dropped.dropped).toBe(true);
      expect(read('cleanup.json')).toMatchObject({ mcp: 'fulfilled', application: 'fulfilled', database: 'fulfilled' });
      const conn = await mysql.createConnection({ host: base.hostname, port: Number(base.port || 3306), user: decodeURIComponent(base.username), password: decodeURIComponent(base.password) });
      try { const [rows] = await conn.query('SELECT SCHEMA_NAME FROM information_schema.SCHEMATA WHERE SCHEMA_NAME = ?',[dropped.name]); expect(rows).toEqual([]); }
      finally { await conn.end(); }
    } finally { await new Promise<void>(resolve => server.close(() => resolve())); rmSync(dir,{recursive:true,force:true}); }
  });
});
