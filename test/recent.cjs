'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {zstdCompressSync}=require('node:zlib');
const {Logs,estimateUSD}=require('../src/usage.cjs');
const {DatabaseSync}=require('node:sqlite');

(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-recent-'));
  const now=Math.floor(Date.now()/1000)*1000, hour=3600000;
  const a='01a29800-0000-7000-8000-000000000001', b='01a29800-0000-7000-8000-000000000002';
  const row=(ms,type,payload)=>JSON.stringify({timestamp:new Date(ms).toISOString(),type,payload})+'\n';
  const usage={input_tokens:1000000,cached_input_tokens:0,output_tokens:0};
  const record=(ms,thread_id,response_id,model='gpt-6.2-sol')=>
    row(ms,'token_usage_record',{thread_id,response_id,model,usage,turn_id:'t'});
  const quota=(ms,used_percent,limit_id='codex')=>row(ms,'event_msg',{type:'token_count',info:null,
    rate_limits:{limit_id,primary:{used_percent,resets_at:(now+hour)/1000},secondary:{used_percent:1}}});
  const dir=path.join(root,'sessions','2020','01','01'),arc=path.join(root,'archived_sessions');
  const active=path.join(dir,'rollout-old-'+a+'.jsonl');
  const archived=path.join(arc,'rollout-old-'+b+'.jsonl.zst');
  const copy=path.join(dir,'rollout-new-'+a+'_'+b+'.jsonl');
  const db=new DatabaseSync(path.join(root,'state_5.sqlite'));
  const readdir=fs.readdirSync;
  try {
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,updated_at INTEGER); CREATE INDEX recent ON threads(updated_at)');
    const index=db.prepare('INSERT OR REPLACE INTO threads VALUES (?,?,?)');
    fs.mkdirSync(dir,{recursive:true});fs.mkdirSync(arc);
    const compact=record(now-hour,a,'compaction','gpt-6.3-astra');
    fs.writeFileSync(active,record(now-3*hour-1,a,'old')+record(now-3*hour,a,'edge')+
      compact+row(now-hour,'compacted',{compaction_response_id:'compaction'})+quota(now-1000,36));
    fs.appendFileSync(active,compact+record(now-3,a,'next')+quota(now-500,99,'other-model'));
    // Unindexed segments must not contribute either price or quota.
    fs.writeFileSync(copy,compact+record(now-3,a,'unindexed')+quota(now,99));
    fs.writeFileSync(archived,zstdCompressSync(record(now-5,a,'foreign')+record(now-5,b,'agent')+
      quota(now-2000,30)));
    fs.readdirSync=()=>{throw new Error('unexpected directory scan')};
    index.run(a,active,now/1000);
    index.run(b,archived.slice(0,-4),now/1000-10801);
    const recent=new Logs(root).recent;
    assert.deepEqual(await recent.read(now),{recentUSD:7.5,remaining:64});
    index.run(b,archived.slice(0,-4),now/1000-10800);
    const first=recent.read(now);
    assert.equal(first,recent.read(now));
    assert.deepEqual(await first,{recentUSD:9.5,remaining:64});
    assert.deepEqual(await recent.read(now+1),{recentUSD:7.5,remaining:64});
    fs.appendFileSync(active,quota(now+2,100)+record(now+2,a,'extra'));
    assert.deepEqual(await recent.read(now+2),{recentUSD:9.5,remaining:0});
    assert.equal((await recent.read(now+hour)).remaining,null);
    assert.deepEqual(await recent.read(now+4*hour),{recentUSD:0,remaining:null});
    fs.appendFileSync(active,record(now,a,'unknown','unknown'));
    assert.equal((await new Logs(root).recent.read(now)).recentUSD,null);
    db.prepare('DELETE FROM threads WHERE id=?').run(b);
    fs.unlinkSync(archived);fs.unlinkSync(copy);
    const snap=row(now-1,'event_msg',{type:'token_count',info:{last_token_usage:usage,total_token_usage:usage}});
    // Review usage is excluded per request, without hiding other models in
    // the same file or discarding the latest account quota snapshot.
    const review='codex-auto-review';
    assert.equal(estimateUSD({input:100,cached:0,output:1},review),null);
    fs.writeFileSync(active,quota(now-300,22)+record(now-250,a,'review',review));
    const mixed=new Logs(root);
    assert.deepEqual(await mixed.recent.read(now),{recentUSD:0,remaining:78});
    assert.equal((await mixed.read(a)).last.usd,null);
    fs.appendFileSync(active,row(now-200,'turn_context',{model:review,turn_id:'t'})+
      record(now-150,a,'context-review',null)+record(now-100,a,'paid')+
      record(now-90,a,'replayed',review));
    fs.writeFileSync(archived,zstdCompressSync(record(now-80,b,'replayed')));
    index.run(b,archived.slice(0,-4),now/1000-1);
    assert.deepEqual(await mixed.recent.read(now),{recentUSD:4,remaining:78});
    fs.appendFileSync(active,record(now-50,a,'lookalike','codex-auto-review-other'));
    assert.equal((await mixed.recent.read(now)).recentUSD,null);
    fs.writeFileSync(active,row(now-2,'turn_context',{model:review})+snap);
    assert.equal((await new Logs(root).recent.read(now)).recentUSD,2);
    fs.unlinkSync(archived);
    assert.equal((await new Logs(root).recent.read(now)).recentUSD,null);
    db.prepare('DELETE FROM threads WHERE id=?').run(b);
    fs.writeFileSync(active,quota(now-4*hour,66)+row(now-2,'turn_context',{model:'gpt-6.2-sol'})+snap+snap);
    assert.deepEqual(await new Logs(root).recent.read(now),{recentUSD:2,remaining:34});
    fs.writeFileSync(active,quota(now-4*hour,60));
    index.run(a,active,(now-4*hour)/1000);
    fs.utimesSync(active,(now-4*hour)/1000,(now-4*hour)/1000);
    assert.deepEqual(await new Logs(root).recent.read(now),{recentUSD:0,remaining:40});
    db.exec('DROP TABLE threads');
    assert.deepEqual(await new Logs(root).recent.read(now),{recentUSD:null,remaining:null});
    console.log('SQLite-only discovery, rolling costs, deduplication, compaction, legacy, archives and quota reset passed');
  } finally { fs.readdirSync=readdir;db.close();fs.rmSync(root,{recursive:true,force:true}) }
})().catch(e=>{console.error(e);process.exitCode=1});
