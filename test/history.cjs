'use strict';
const {Logs}=require('../src/usage.cjs');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os'),assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {zstdCompressSync}=require('node:zlib');
(async()=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-history-'));
  const db=new DatabaseSync(path.join(root,'state_5.sqlite'));
  try{
    const id='01a29800-0000-7000-8000-000000000001',alt='01a29800-0000-7000-8000-000000000002';
    const dir=path.join(root,'sessions','2026','12','21');fs.mkdirSync(dir,{recursive:true});
    const archive=path.join(root,'archived_sessions');fs.mkdirSync(archive);
    const base=path.join(dir,'rollout-old-'+id+'.jsonl');
    const active=path.join(archive,'rollout-new-'+id+'_'+alt+'.jsonl');
    db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT)');
    db.prepare('INSERT INTO threads VALUES (?,?)').run(id,active);
    const legacy=(n)=>{
      const usage={input_tokens:n,cached_input_tokens:40,output_tokens:20,reasoning_output_tokens:3};
      return JSON.stringify({type:'event_msg',payload:{type:'token_count',info:{
        last_token_usage:usage,total_token_usage:usage,model_context_window:272000
      }}})+'\n';
    };
    fs.writeFileSync(base,legacy(111));
    const zipped=Buffer.concat([zstdCompressSync('x'.repeat(470000)+'\n'),zstdCompressSync(legacy(222))]);
    fs.writeFileSync(active+'.zst',zipped);
    const reader=new Logs(root);
    const a=reader.read(id);
    assert.equal(a,reader.read(id));
    const res=await a;
    assert.equal(res.last.input,222);
    assert.equal(res.limit,272000);
    assert.equal(res.total.total,242);
    assert.equal(res.total.usd,undefined);
    assert.equal(await reader.read(alt),null);
    assert.deepEqual(fs.readFileSync(active+'.zst'),zipped);
    fs.writeFileSync(active,legacy(333));
    assert.equal((await reader.read(id)).last.input,333);
    fs.writeFileSync(active,legacy(444),{flag:'a'});
    assert.equal((await reader.read(id)).last.input,444);
    fs.unlinkSync(active);fs.unlinkSync(active+'.zst');fs.renameSync(base,base+'.bak');
    fs.writeFileSync(base+'.zst',zstdCompressSync(legacy(555)));
    assert.equal((await reader.read(id)).last.input,555);
    console.log('compressed, segmented, archived, legacy and resumed logs passed');
  }finally{db.close();fs.rmSync(root,{recursive:true})}
})().catch(err=>{console.error(err);process.exitCode=1});
