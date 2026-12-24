'use strict';
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {zstdCompressSync}=require('node:zlib');
const {Logs}=require('../src/usage.cjs');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-branches-'));
const db=new DatabaseSync(path.join(root,'state_5.sqlite'));
const ids=Array.from({length:6},(_,i)=>'01a29800-0000-7000-8000-00000000000'+i);
const [a,b,c,d,e,f]=ids;
const now=Math.floor(Date.now()/1000);
const line=(ordinal,type,payload)=>JSON.stringify({timestamp:new Date(now*1000).toISOString(),ordinal,type,payload})+'\n';
const fork=(id,parent,boundary)=>line(0,'session_meta',{id,forked_from_id:parent,forked_from_ordinal_exclusive:boundary});
const usage=n=>({input_tokens:n*1e6,cached_input_tokens:0,output_tokens:0});
const record=(id,n,model='gpt-6.2-sol',tier='default',ordinal=n)=>line(ordinal,'token_usage_record',{
  thread_id:id,turn_id:'turn'+n,response_id:id+'-'+n,usage:usage(1),thread_token_usage:usage(n),
  turn_token_usage:usage(1),model,service_tier:tier
});
const near=(a,b)=>assert.ok(Number.isFinite(a)&&Math.abs(a-b)<1e-8,a+' vs '+b);
(async()=>{
  try {
    const dir=path.join(root,'sessions','2026','12','21');
    fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(path.join(root,'archived_sessions'));
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,updated_at INTEGER)');
    function write(id,text,{zip=false,split=false,archived=false}={}){
      const p=path.join(archived?path.join(root,'archived_sessions'):dir,
        'rollout-'+(split?'02':'01')+'-'+id+(split?'_'+f:'')+'.jsonl');
      db.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,?)').run(id,p,now);
      fs.writeFileSync(p+(zip?'.zst':''),zip?zstdCompressSync(text):text);
      return p;
    }
    // Parent includes a later turn at a different price. Its old segment
    // and the child's segment both have discarded tails.
    write(a,record(a,1)+record(a,2,'gpt-6.3-astra','fast')+record(a,3,'gpt-6-astra'),{zip:true,archived:true});
    const parent=write(a,record(a,3,'gpt-5.5')+record(a,4,'gpt-6-astra'),{split:true,archived:true});
    write(b,fork(b,a,4)+record(b,4)+record(b,5,'gpt-6-astra'),{zip:true});
    write(b,fork(b,a,4)+record(b,5,'gpt-5.5')+record(b,6,'gpt-6-astra'),{split:true});
    const child=write(c,fork(c,b,6)+record(b,5)+record(c,6)+record(c,6));
    const logs=new Logs(root);
    const inherited=2+7.2+5+2+5;
    let result=await logs.read(c);
    near(result.total.usd,inherited+2);
    near(result.turn.usd,2);near(result.last.usd,2);
    assert.equal(result.total.total,6e6);
    fs.appendFileSync(parent,record(a,5));
    fs.appendFileSync(child,record(c,7,'gpt-6.3-astra'));
    const resolve=logs.history.priorCost;
    let calls=0;
    logs.history.priorCost=async function(s){calls++;return resolve.call(this,s)};
    result=await logs.read(c);
    near(result.total.usd,inherited+2+3.6);near(result.turn.usd,3.6);
    assert.equal(calls,0);
    near((await new Logs(root).read(c)).total.usd,inherited+2+3.6);
    // The time window counts only actual indexed requests, never inherited sums.
    near((await logs.recent.read()).recentUSD,5+10+2+5+10+2+3.6);
    write(d,fork(d,a,3)+record(d,3));
    near((await logs.read(d)).total.usd,2+7.2+2);
    write(e,fork(e,a,3)+record(e,4)); // checkpoint after the fork
    assert.equal((await logs.read(e)).total.usd,null);
    write(f,fork(f,f,10)+record(f,2)); // cycle
    assert.equal((await logs.read(f)).total.usd,null);
    // A fork with replayed history starting at zero already includes the prefix.
    write(f,fork(f,a,3)+record(f,1)+record(f,2));
    near((await new Logs(root).read(f)).total.usd,4);
    console.log('multi-level branches, checkpoints, parent appends, cache and independent recent costs passed');
  } finally {db.close();fs.rmSync(root,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});
