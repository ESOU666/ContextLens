'use strict';
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {zstdCompressSync}=require('node:zlib');
const {Logs}=require('../src/usage.cjs');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-agents-'));
const db=new DatabaseSync(path.join(root,'state_5.sqlite'));
const now=Date.now()-60000;
const ids=Array.from({length:10},(_,i)=>'01a29800-0000-7000-8000-00000000000'+i);
const [a,b,c,u,v,w,x,y,z,q]=ids;
const line=(type,ordinal,t,payload)=>JSON.stringify({type,ordinal,timestamp:new Date(now+t*1000).toISOString(),payload})+'\n';
const fork=(id,parent,limit,t)=>line('session_meta',0,t,{id,forked_from_id:parent,forked_from_ordinal_exclusive:limit});
const usage=n=>({input_tokens:n*1000,cached_input_tokens:n*400,output_tokens:n*20,reasoning_output_tokens:n*12,total_tokens:n*1020});
function rec(id,n,t,turn,root,resp,model='gpt-6.2-sol'){
  return line('token_usage_record',n,t,{thread_id:id,turn_id:turn,root_turn_id:root,model,
    response_id:resp,usage:usage(1),thread_token_usage:usage(n),turn_token_usage:usage(1)});
}
const file=new Map();
function write(id,s,zip=false){
  const dir=path.join(root,zip?'archived_sessions':'sessions');
  const p=path.join(dir,'rollout-test-'+id+'.jsonl');
  file.set(id,p);
  fs.writeFileSync(p+(zip?'.zst':''),zip?zstdCompressSync(s):s);
  db.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,?)').run(id,p,Math.floor(now/1000));
}
const edge=(p,id)=>db.prepare('INSERT INTO thread_spawn_edges VALUES (?,?)').run(p,id);
const rate=.00144;
function check(v,n,cost=n*rate){
  assert.ok(v);
  assert.deepEqual([v.input,v.cached,v.output,v.reasoning,v.total],[1000*n,400*n,20*n,12*n,1020*n]);
  if(cost===null) assert.equal(v.usd,null);
  else assert.ok(Number.isFinite(v.usd)&&Math.abs(v.usd-cost)<1e-10,v.usd+' vs '+cost);
}
(async()=>{
 try{
  for(const dir of ['sessions','archived_sessions'])fs.mkdirSync(path.join(root,dir));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,updated_at INTEGER);CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT)');
  write(a,rec(a,1,1,'a1','a1','a1')+rec(a,2,9,'a2','a2','a2'));
  write(b,fork(b,a,2,5)+rec(b,2,10,'b1','b1','b1')+rec(b,3,20,'b2','b2','b2'));
  write(c,fork(c,b,3,15)+rec(c,3,21,'c1','c1','c1')+
    line('event_msg',undefined,22,{type:'task_started',turn_id:'c2',model_context_window:486400})+
    rec(c,4,23,'c2','c2','c2'));
  // Only a1, b1, c1 and c2 were inherited or produced by C. A reused
  // agent answering after the first fork must not leak into C's history.
  write(u,rec(u,1,2,'u1','a1','u1')+rec(u,2,7,'u2','a1','u2')+rec(u,3,9,'u3','a2','u3'),true);
  write(v,rec(v,1,3,'v1','u1','v1')+rec(v,2,4,'v2','a1','a1'),true);
  write(w,rec(w,1,11,'w1','b1','w1')+rec(w,2,21,'w2','b2','w2'));
  edge(a,u);edge(u,v);edge(b,w);
  // A child with inherited context, a replayed foreign record, duplicate
  // responses within/across files and two different root turns.
  const second=rec(x,10,24,'x2','c2','x2','gpt-6.3-astra');
  write(x,fork(x,c,4,21)+rec(c,3,21,'c1','c1','copied')+rec(x,9,22,'x1','c1','x1')+second+second);
  write(y,rec(y,1,25,'y1','x2','y1')+rec(y,2,26,'y2','c2','x2'));
  write(z,line('event_msg',0,26,{type:'task_started',turn_id:'z1',root_turn_id:'c2'})+
    rec(z,1,27,'z1',undefined,'z1')+rec(z,2,28,'z2','c2','c2'));
  edge(c,x);edge(x,y);edge(y,z);edge(z,x);edge(c,x);
  const logs=new Logs(root);
  const d=await logs.panel(c);
  check(d.total,11,11.75*rate);check(d.turn,4,4.75*rate);check(d.last,1);check(d.first,1);
  assert.equal(d.count,4);assert.equal(d.limit,486400);
  assert.equal(d.recentUSD,(await logs.recent.read()).recentUSD);
  assert.ok(Math.abs(d.recentUSD-16.75*rate)<1e-10,d.recentUSD);
  assert.equal(logs.cache.get(c).total.total,4*1020);
  const oldVersion=logs.files.version;
  for(let i=0;i<3;i++) assert.deepEqual(await logs.panel(c),d);
  assert.equal(logs.files.version,oldVersion);
  // A window-only update must reach the panel on the very next read. No
  // request, agent usage, timestamp, or cost should change in the process.
  const windowUpdate=(t,limit)=>fs.appendFileSync(file.get(c),line('event_msg',undefined,t,
    {type:'token_count',info:{model_context_window:limit}}));
  const initial=structuredClone(d);
  windowUpdate(28,395200);
  assert.deepEqual(await logs.panel(c),{...initial,limit:395200});
  assert.equal(logs.files.version,oldVersion+1);
  db.prepare('UPDATE threads SET updated_at=?').run(Math.floor(now/1000)-14400);
  const historical=structuredClone(await logs.read(c));
  assert.equal(historical.limit,395200);
  const read=logs.files.read.bind(logs.files);
  let checks=0;
  logs.files.read=(...args)=>{if(args[2])checks++;return read(...args)};
  check((await logs.read(c)).total,11,11.75*rate);
  // The fast path should reuse historical agent totals, but not the
  // window from the previous snapshot. Only the parent file has grown.
  windowUpdate(29,486400);
  assert.deepEqual(await logs.read(c),{...historical,limit:486400});
  assert.deepEqual(await logs.read(c),{...historical,limit:486400});
  assert.equal(checks,0);
  const beforeAgent=logs.files.version;
  assert.equal(beforeAgent,oldVersion+2);
  fs.appendFileSync(file.get(x),rec(x,11,30,'x3','c2','x3'));
  db.prepare('UPDATE threads SET updated_at=? WHERE id=?').run(Math.floor(now/1000),x);
  const updated=await logs.read(c);
  assert.ok(checks>0);
  check(updated.total,12,12.75*rate);check(updated.turn,5,5.75*rate);assert.equal(updated.count,5);
  assert.equal(logs.files.version,beforeAgent+1);
  assert.equal(updated.limit,486400);
  fs.appendFileSync(file.get(c),line('event_msg',5,31,{type:'task_started',turn_id:'c3'}));
  const pending=await logs.read(c);
  assert.equal(pending.pending,true);assert.equal(pending.turn,null);check(pending.last,1);
  fs.appendFileSync(file.get(c),rec(c,5,32,'c3','c3','c3'));
  write(q,rec(q,1,33,'q1','c3','q1','unknown'));edge(c,q);
  const unknown=await logs.read(c);
  check(unknown.turn,2,null);check(unknown.total,14,null);check(unknown.last,1);
  assert.equal(unknown.count,2);
  // A cached agent's review record still belongs to the agent totals.
  // Only the separate rolling sum excludes its unpriced request.
  write(q,rec(q,1,33,'q1','c3','q1','codex-auto-review'));
  const shared=new Logs(root);
  const reviewed=await shared.read(c);
  check(reviewed.turn,2,null);check(reviewed.total,14,null);
  const recent=(await shared.recent.read()).recentUSD;
  assert.ok(Math.abs(recent-3.75*rate)<1e-10,recent); // Only x1, x2 (Astra), x3 have an active index.
  // New records without cumulative fields still advance the parent receipt
  // and request count. Progress-only appends must not rebuild the sums.
  const parent=crypto.randomUUID(),child=crypto.randomUUID();
  const partial=n=>line('token_usage_record',n,40+n,{thread_id:parent,turn_id:'p',model:'gpt-6.2-sol',
    response_id:'partial-'+n,usage:usage(n)});
  write(parent,partial(1));
  write(child,rec(child,1,39,'child','p','nested'));
  edge(parent,child);
  const firstRead=await shared.read(parent);
  assert.equal(firstRead.count,2);
  const combined=shared.cache.get(parent).agents.result;
  fs.appendFileSync(file.get(child),line('event_msg',2,42,{type:'token_count',info:{model_context_window:70500}}));
  assert.deepEqual(await shared.read(parent),firstRead);
  assert.equal(shared.cache.get(parent).agents.result,combined);
  fs.appendFileSync(file.get(parent),partial(2));
  const next=await shared.read(parent);
  assert.equal(next.count,3);
  assert.equal(next.last.total,2040);
  assert.equal(next.contextTokens,2040);
  console.log('nested agents, reuse, deduplication, fork cutoffs, incremental updates and recent totals passed');
 }finally{db.close();fs.rmSync(root,{recursive:true,force:true})}
})().catch(err=>{console.error(err);process.exitCode=1});
