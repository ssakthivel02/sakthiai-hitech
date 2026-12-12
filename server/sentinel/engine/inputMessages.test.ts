import {describe,it,expect} from 'vitest';
import {buildPrompt} from './llm_contract';
import {snapshotSections,canonicalSnapshotMessages,inputPresentation,SNAPSHOT_SECTIONS,parseInputPresentation} from './input_messages';
import {GatewayPolicy} from './gateway_policy';
import {TaskModelTransport} from '../taskModelTransport';
import {caseFromRecord} from '../caseDoc';
import {newRow} from '../testkit';
import {DEFAULT_TAXONOMY} from '../taxonomy';
import {hashOf,sha256} from './canon';
import type {PolicyView,ToolResult} from './types';
const view = ():PolicyView => ({case:caseFromRecord(newRow()),history:[],calls_left:3,steps_left:6,virtual_ms_left:1000,force_final:false,taxonomy:{...DEFAULT_TAXONOMY}});
const result = (n:number):ToolResult => ({seq:n,request:{tool:'logs.search',target:'orders-db'},status:'OK',records:[{rid:`r${n}`,obs_id:`o${n}`,ts:'2026-10-01T10:00:00Z',level:'INFO',text:'{"ratio":0.3500,"text":"quotes \\" and \\n marker"}',quarantined:n===1}],quarantined:[],attempts:1,replayed:n===2,virtual_ms:1,result_hash:'fixture',truncated:n===2});
const safe = JSON.stringify({type:'FINAL',outcome:'ABSTAIN',label:'INCONCLUSIVE',summary:'More evidence needed.',cited:[],confidence:0,remediation_proposal:'No change proposed.',next_safe_steps:[],hypotheses:[]});
describe('lossless snapshot message sections',()=>{
 it.each([0,1,3])('reconstructs exact canonical bytes with %s tool results, including source text and quarantine/clipping context',n=>{
  const v=view();v.history=Array.from({length:n},(_,i)=>result(i));const p=buildPrompt(v,"2026-12-12T00:00:00.000Z",true,true),before=structuredClone(v);
  const m=snapshotSections(p.system,p.user);expect(canonicalSnapshotMessages(m)).toEqual([{role:'system',content:p.system},{role:'user',content:p.user}]);
  expect(m.slice(1).every(x=>x.role==='user')).toBe(true);expect(v).toEqual(before);
  if(!n)expect(m[2]!.content).toBe('{"history":[]}');
 });
 it('retains the original bounded retry feedback on the final section',()=>{
  const p=buildPrompt(view()),user=p.user+'\n\nYour previous reply was rejected by the decision validator (JSON). Reply with exactly one valid JSON object and nothing else.';
  expect(canonicalSnapshotMessages(snapshotSections(p.system,user))[1]!.content).toBe(user);
 });
 it('preserves stable case/history message prefixes when a new result is appended',()=>{
  const v=view();v.history=[result(0)];const p=buildPrompt(v),a=snapshotSections(p.system,p.user);v.history.push(result(1));const q=buildPrompt(v),b=snapshotSections(q.system,q.user);
  expect(a.slice(0,-1)).toEqual(b.slice(0,a.length-1));expect(a.at(-1)).not.toEqual(b[a.length-1]);
 });
 it.each(['not JSON','{"case":{},"history":[],"history":[1]}','[]'])('rejects malformed/noncanonical snapshots instead of repairing %s',bad=>expect(()=>snapshotSections('system',bad)).toThrow('MODEL_SNAPSHOT_INVALID'));
 it('rejects excessive input and history rather than truncating',()=>{
  expect(()=>snapshotSections('s','x'.repeat(200001))).toThrow('MODEL_SNAPSHOT_TOO_LARGE');const v=view();v.history=Array.from({length:33},(_,i)=>result(i));const p=buildPrompt(v);expect(()=>snapshotSections(p.system,p.user)).toThrow('MODEL_SNAPSHOT_INVALID');
 });
 it.each(['role','duplicate','empty-mixed','extra-case','null','extra-field'])('rejects altered message layouts: %s',kind=>{
  const v=view();v.history=[result(0)];const p=buildPrompt(v),m=snapshotSections(p.system,p.user);
  if(kind==='null')m[2]=null as never;if(kind==='extra-field')(m[2] as any).extra=true;if(kind==='role')m[2]!.role='system';if(kind==='duplicate')m[1]!.content='{"case":{},"case":'+JSON.stringify(JSON.parse(p.user).case)+'}';if(kind==='empty-mixed')m.splice(2,0,{role:'user',content:'{"history":[]}'});if(kind==='extra-case')m.at(-1)!.content=JSON.stringify({...JSON.parse(m.at(-1)!.content),case:{}});
  expect(()=>canonicalSnapshotMessages(m)).toThrow('MODEL_SECTIONS_INVALID');
 });
 it('validates message audit hashes/counts and ignores malformed stored metadata',()=>{
  const p=buildPrompt(view()),m=snapshotSections(p.system,p.user),meta=inputPresentation(m);expect(meta.messages_sha256).toBe(hashOf(m));expect(parseInputPresentation(meta)).toEqual(meta);expect(parseInputPresentation(Object.create(meta))).toBeNull();
  for(const bad of [{...meta,messages_sha256:'bad'},{...meta,message_count:3},{...meta,extra:true}])expect(parseInputPresentation(bad)).toBeNull();
 });
});
describe('transport/engine identity, budgets and actual gateway message attestation',()=>{
 it('keeps the legacy transport and policy unchanged by default',async()=>{
  let q:any;const t=new TaskModelTransport({throwIfCancelled(){},async invokeModel(r){q=r;return safe;}}),p=new GatewayPolicy(t);const decision=await p.next(view());
  expect(q.messages).toHaveLength(2);expect(decision.model_meta).not.toHaveProperty('input_presentation');expect(p.id).not.toContain(SNAPSHOT_SECTIONS);
 });
 it('records distinct canonical and actual-message hashes through bounded correction',async()=>{
  const calls:any[]=[];const t=new TaskModelTransport({throwIfCancelled(){},async invokeModel(q){calls.push(q);return calls.length===1?'bad JSON':safe;}},{messageSections:true,jsonMode:true}),p=new GatewayPolicy(t,{maxModelCalls:2,formatRetries:1});const v=view(),d=await p.next(v);
  expect(p.id).toContain(SNAPSHOT_SECTIONS);expect(calls).toHaveLength(2);expect(p.modelCalls).toBe(2);
  const meta=d.model_meta!;expect(meta.input_presentation?.messages_sha256).toBe(hashOf(calls[1].messages));expect(meta.contract_rejections?.[0]?.input_presentation?.messages_sha256).toBe(hashOf(calls[0].messages));
  const canonical=canonicalSnapshotMessages(calls[1].messages);expect(meta.prompt_sha256).toBe(sha256(canonical[0]!.content+'\n'+canonical[1]!.content));expect(calls[0].messages.slice(0,-1)).toEqual(calls[1].messages.slice(0,-1));
 });
 it('enforces the existing prompt cap on added wire content before reserving or dispatching a model call',async()=>{
  const v=view();v.history=[result(0),result(1)];const q=buildPrompt(v),m=snapshotSections(q.system,q.user),cap=q.system.length+q.user.length;expect(m.reduce((n,x)=>n+x.content.length,0)).toBeGreaterThan(cap);
  let calls=0;const t=new TaskModelTransport({throwIfCancelled(){},async invokeModel(){calls++;return safe;}},{messageSections:true}),p=new GatewayPolicy(t,{maxPromptChars:cap});await expect(p.next(v)).rejects.toThrow('PROMPT_TOO_LARGE');expect(calls).toBe(0);expect(p.modelCalls).toBe(0);
 });
 it('refuses absent, forged or unsolicited message hashes without a format retry',async()=>{
  for(const kind of ['missing','forged','unsolicited']){
   let calls=0;const t={id:'synthetic',kind:'mock' as const,...(kind==='unsolicited'?{}:{inputLayout:SNAPSHOT_SECTIONS}),async complete(){calls++;return{text:safe,...(kind==='missing'?{}:{input_presentation:{layout:SNAPSHOT_SECTIONS,messages_sha256:'0'.repeat(64),message_count:4}})}}};const p=new GatewayPolicy(t,{formatRetries:3});await expect(p.next(view())).rejects.toThrow('MODEL_INPUT_PRESENTATION_INVALID');expect(calls).toBe(1);
  }
 });
 it('retains cancellation and the one-call ceiling with message sections',async()=>{
  let calls=0;const t=new TaskModelTransport({throwIfCancelled(){},async invokeModel(){calls++;return 'bad JSON';}},{messageSections:true});const p=new GatewayPolicy(t,{maxModelCalls:1,formatRetries:3});await expect(p.next(view())).rejects.toThrow('MODEL_CALL_BUDGET_EXHAUSTED');expect(calls).toBe(1);
  const signal=new AbortController();signal.abort(Error('cancelled'));await expect(new GatewayPolicy(t).next(view(),signal.signal)).rejects.toThrow('cancelled');expect(calls).toBe(1);
 });
});
