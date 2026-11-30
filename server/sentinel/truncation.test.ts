import { describe, expect, it } from 'vitest';
import { Broker } from './engine/broker';
import { caseFromRecord } from './caseDoc';
import { newRow } from './testkit';
import { McpDiagnosticTransport } from './adapters/mcpDiagnosticTransport';
import { buildPrompt } from './engine/llm_contract';
import { hashOf } from './engine/canon';
import { toolResultFromEvent } from './replay';
import { DEFAULT_TAXONOMY } from './taxonomy';
import type { ToolResult } from './engine/types';
import type { NormalizedResult } from '../connectors/mcp';
const doc = () => caseFromRecord(newRow());
const record = (text = 'observed') => ({ ts: '2026-10-01T09:59:00Z', level: 'INFO', text });
const cid = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

describe('diagnostic clipping disclosure', () => {
  it.each([{ count: 50, size: 600, clipped: false }, { count: 51, size: 30, clipped: true }, { count: 1, size: 601, clipped: true }, { count: 1, size: 600, clipped: false }])('records broker bounds without changing limits: %j', async ({count,size,clipped}) => {
    const c = doc(), broker = new Broker(c, { exec: () => ({ kind: 'ok', virtual_ms: 1, obs: [{ obs_id: 'clip', tool: 'logs.search', target: 'orders-db', tenant: c.tenant, source_system: 'synthetic', records: Array.from({ length: count }, () => record('x'.repeat(size))) }] }) });
    const result = await broker.callAsync({ tool: 'logs.search', target: 'orders-db' });
    expect((result as any).truncated).toBe(clipped); expect(result.records).toHaveLength(Math.min(count,50)); expect(result.records.every(r=>r.text.length<=612)).toBe(true);
  });
  it.each(['json','lines'])('records adapter record clipping even without an upstream byte-truncation flag: %s', async format => {
    const text = format === 'json' ? JSON.stringify(Array.from({length:201},()=>record())) : Array.from({length:201},()=> '2026-10-01T09:59:00Z INFO observed').join('\n');
    const normalized: NormalizedResult = { kind:'tool',text,isError:false,truncated:false,ignoredNonTextParts:0,provenance:{connectorId:cid,connectorName:'synthetic',serverName:null,serverVersion:null,endpointOrigin:'http://127.0.0.1',kind:'tool',name:'read_logs',retrievedAt:'2026-10-01T10:00:00Z',responseBytes:text.length,truncated:false} };
    const transport = new McpDiagnosticTransport({service:{callTool:async()=>normalized},workspaceId:7,tenant:doc().tenant,bindings:[{tool:'logs.search',connectorId:cid,mcpTool:'read_logs',targetParam:'service'}]});
    const result = await transport.exec(doc().tenant,'logs.search','orders-db');
    expect(result.kind).toBe('ok'); expect((result as any).truncated).toBe(true);
  });
});

describe('clipping metadata integrity and historical compatibility', () => {
  const make = (flag?: boolean, empty = false) => {
    const c = doc(); return new Broker(c, { exec: () => ({ kind: 'ok', virtual_ms: 1, ...(flag !== undefined ? { truncated: flag } : {}), obs: empty ? [] : [{ obs_id: 'disclosure', tenant: c.tenant, tool: 'logs.search', target: 'orders-db', source_system: 'synthetic', records: [record()] }] }) });
  };
  const request = { tool: 'logs.search', target: 'orders-db' };
  const promptFlag = (result: ToolResult) => JSON.parse(buildPrompt({ case:doc(),history:[result],taxonomy:DEFAULT_TAXONOMY,calls_left:2,steps_left:3,virtual_ms_left:1000,force_final:false }).user).history[0].truncated;
  it.each([false,true])('retains upstream clipping even when no records are available: empty=%s', async empty => {
    const result = await make(true,empty).callAsync(request); expect(result.truncated).toBe(true); expect(result.status).toBe(empty?'NO_DATA':'OK'); expect(promptFlag(result)).toBe(true);
  });
  it('carries known clipping through event replay, broker restore, model history and cached reads', async () => {
    const broker=make(true),first=await broker.callAsync(request),replay=await broker.callAsync(request);expect(replay.replayed).toBe(true);expect(replay.truncated).toBe(true);
    const reconstructed=toolResultFromEvent({payload:first},0);expect(reconstructed).toEqual(first);
    const restored=make();restored.restore([reconstructed,replay]);expect(restored.results).toHaveLength(2);expect(promptFlag(reconstructed)).toBe(true);
  });
  it('restores historical records without manufacturing an unclipped claim or changing their hash', async () => {
    const result=await make().callAsync(request);delete result.truncated;result.result_hash=hashOf({...result,result_hash:undefined});const reconstructed=toolResultFromEvent({payload:result},0);expect(reconstructed).toEqual(result);make().restore([reconstructed]);expect(promptFlag(reconstructed)).toBeNull();
  });
  it('rejects an invalid flag from a transport before accepting evidence', async () => {
    const c=doc(),broker=new Broker(c,{exec:()=>({kind:'ok',virtual_ms:1,obs:[],truncated:'false'} as any)});expect(await broker.callAsync(request)).toMatchObject({status:'ERROR',error:'ADAPTER_CONTRACT_VIOLATION'});
  });
  it('rejects replay metadata changes even if the attacker recomputes its result hash', async () => {
    const b=make(true),first=await b.callAsync(request),replay=structuredClone(await b.callAsync(request));replay.truncated=false;replay.result_hash=hashOf({...replay,result_hash:undefined});expect(()=>make().restore([first,replay])).toThrow('REPLAY_MISMATCH');
  });
  it('rejects malformed recorded flags with an otherwise matching hash', async () => {
    const result=await make().callAsync(request);(result as any).truncated='false';result.result_hash=hashOf({...result,result_hash:undefined});expect(()=>make().restore([result])).toThrow('TRUNCATION_FLAG');
  });
});
