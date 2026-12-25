'use strict';
const {Logs,estimateUSD}=require('../src/usage.cjs');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {zstdCompressSync}=require('node:zlib');
const near=(a,b)=>assert.ok(Number.isFinite(a) && Math.abs(a-b)<1e-10, a+' vs '+b);
for(const [model,expected] of [
  ['gpt-5-codex',[1.25,.125,10]],['gpt-5.1-codex-max',[1.25,.125,10]],
  ['gpt-5.1-codex-mini',[.25,.025,2]],['gpt-5.2-codex',[1.75,.175,14]],
  ['gpt-5.4-2026-03-05',[2.5,.25,15]],['gpt-5.4-mini',[.75,.075,4.5]],
  ['gpt-5.4-nano',[.2,.02,1.25]],['gpt-5.5',[5,.5,30]],
  ['gpt-6.1-sol-high',[2,.10,10]],['gpt-6.3-astra',[3.5,.175,17.5]]
]){
  [[1e6,0,0],[1e6,1e6,0],[0,0,1e6]].forEach(([input,cached,output],i)=>
    near(estimateUSD({input,cached,output},model),expected[i]));
}
assert.equal(estimateUSD({input:1e6,cached:0,output:0},'gpt-5.4-future'),null);
const id='01a29800-0000-7000-8000-000000000001',other='01a29800-0000-7000-8000-000000000002';
const line=(type,payload)=>JSON.stringify({type,payload})+'\n';
const event=(type,p)=>line('event_msg',{type,...p});
const start=(turn_id,model)=>event('task_started',{turn_id})+line('turn_context',{turn_id,model});
const usage=n=>({input_tokens:n*100000,cached_input_tokens:n*40000,output_tokens:n*1000,reasoning_output_tokens:100*n,total_tokens:n*101000});
const legacy=(n,v=usage(1))=>event('token_count',{info:{last_token_usage:v,total_token_usage:usage(n)}});
const rec=(n,model,turn_id='r')=>line('token_usage_record',{thread_id:id,turn_id,model,response_id:'resp'+n,usage:usage(1),turn_token_usage:usage(1),thread_token_usage:usage(n)});
const fork=line('session_meta',{id,forked_from_id:other});
const empty={input_tokens:0,output_tokens:0,cached_input_tokens:0,total_tokens:12850};
(async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-old-'));
 try{
  const dir=path.join(root,'sessions','2026','12','21');fs.mkdirSync(dir,{recursive:true});
  const f=path.join(dir,'rollout-01-'+id+'.jsonl');
  const read=()=>new Logs(root).read(id);
  const a=.09,b=.175,c=.0525;
  const text=start('a','gpt-5-codex')+legacy(1)+legacy(1)+legacy(2)+start('b','gpt-5.4')+legacy(2)+legacy(3);
  fs.writeFileSync(f,text);
  let d=await read();
  near(d.last.usd,b);near(d.turn.usd,b);near(d.total.usd,2*a+b);
  assert.equal(d.count,1);
  fs.appendFileSync(f,start('r','gpt-5.4-mini')+rec(4,undefined)+legacy(4));
  d=await read();near(d.total.usd,2*a+b+c);near(d.last.usd,c);
  fs.writeFileSync(f,fork+legacy(16,empty)+legacy(20,empty)+start('a','gpt-5.4')+legacy(20,empty)+legacy(21));
  d=await read();assert.equal(d.total.usd,null);near(d.turn.usd,b);
  const parent=path.join(dir,'rollout-00-'+other+'.jsonl');
  fs.writeFileSync(parent,start('p','gpt-5-codex')+legacy(1)+legacy(20,empty)+legacy(21));
  d=await read();near(d.total.usd,20*a+b);near(d.turn.usd,b);
  fs.writeFileSync(f,start('a','gpt-5.4')+legacy(1)+legacy(3,empty));
  d=await read();near(d.total.usd,3*b);assert.equal(d.last.usd,undefined);assert.equal(d.count,null);
  fs.writeFileSync(f,rec(1,'gpt-5-codex')+rec(2,'gpt-5.4')+rec(3,'gpt-5.5'));
  const newer=path.join(dir,'rollout-02-'+id+'_'+other+'.jsonl.zst');
  fs.writeFileSync(newer,zstdCompressSync(rec(3,'gpt-5.4-mini')));
  d=await read();near(d.total.usd,a+b+c);near(d.last.usd,c);
  fs.writeFileSync(newer,zstdCompressSync(rec(7,'gpt-5.4-mini')));
  assert.equal((await read()).total.usd,null);
  fs.unlinkSync(newer);fs.writeFileSync(f,fork+rec(11,'gpt-5.4'));
  d=await read();assert.equal(d.total.usd,null);near(d.last.usd,b);
  fs.writeFileSync(parent,start('p','gpt-5-codex')+legacy(1)+legacy(10,empty)+legacy(11));
  d=await read();near(d.total.usd,10*a+b);
  console.log('archived prices, duplicate snapshots, switched models, split files and forks passed');
 }finally{fs.rmSync(root,{recursive:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
