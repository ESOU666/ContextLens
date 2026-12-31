'use strict';
// Receipts for suggestions. Never write to a rollout or to Codex's index.
const fs=require('node:fs'),path=require('node:path');
const {createHash,randomUUID}=require('node:crypto');
const {uuid,estimateUSD,plus}=require('../usage.cjs');
const {slug}=require('./sampler.cjs');
const hash=id=>createHash('sha256').update(id).digest('hex').slice(0,32);
const count=n=>Number.isSafeInteger(n)&&n>=0&&n<=0x7fffffff;
const price=r=>estimateUSD(r,r.model,r.tier);
function metrics(r){
  const {input,cached,output,reasoning}=r;
  return {input,cached,output,reasoning,total:input+output,usd:price(r)};
}
function accounting(directory,logs,{clock=Date.now}={}){
  const file=path.join(directory,'input-usage.sqlite');
  let db,statements,latest;
  const fallback=new Map();
  function open(write=false){
    if(statements)return statements;
    if(!write&&!fs.existsSync(file))return;
    if(write)fs.mkdirSync(directory,{recursive:true,mode:0o700});
    if(!fs.lstatSync(directory).isDirectory())throw Error('directory');
    const fd=fs.openSync(file,fs.constants.O_RDWR|fs.constants.O_NOFOLLOW|(write?fs.constants.O_CREAT:0),0o600);
    try{
      const st=fs.fstatSync(fd);
      if(!st.isFile()||st.nlink!==1||st.uid!==process.getuid()||(st.mode&0o077))throw Error('file');
    }finally{fs.closeSync(fd)}
    const {DatabaseSync}=require('node:sqlite');
    db=new DatabaseSync(file,{timeout:80});
    try{
      db.exec(`PRAGMA trusted_schema=OFF;
        CREATE TABLE IF NOT EXISTS requests(
          key TEXT PRIMARY KEY, stamp INTEGER, owner TEXT, turn TEXT, model TEXT, tier TEXT,
          input INTEGER,cached INTEGER,output INTEGER,reasoning INTEGER
        ) STRICT;
        CREATE INDEX IF NOT EXISTS by_time ON requests(stamp);
        CREATE INDEX IF NOT EXISTS by_owner ON requests(owner,stamp);
        CREATE TABLE IF NOT EXISTS snapshot(id INTEGER PRIMARY KEY, stamp INTEGER, used REAL, expires INTEGER) STRICT;`);
      statements={
        add:db.prepare('INSERT OR IGNORE INTO requests VALUES(?,?,?,?,?,?,?,?,?,?)'),
        recent:db.prepare('SELECT * FROM requests WHERE stamp BETWEEN ? AND ?'),
        thread:db.prepare('SELECT * FROM requests WHERE owner=? AND stamp<=? ORDER BY stamp,rowid'),
        snapshot:db.prepare('SELECT stamp,used,expires FROM snapshot WHERE id=1'),
        save:db.prepare('INSERT INTO snapshot VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET stamp=excluded.stamp,used=excluded.used,expires=excluded.expires WHERE excluded.stamp>=stamp')
      };
      return statements;
    }catch(e){db.close();db=null;throw e}
  }
  async function record(event){
    const {id,turn,model,usage:u}=event??{};
    if(!u||!slug(model)||typeof id!=='string'||!uuid.test(id)||!slug(turn)||
       !count(u.input)||!count(u.output)||(!u.input&&!u.output))return null;
    const stamp=clock();
    const cached=count(u.cached)&&u.cached<=u.input?u.cached:null;
    const reasoning=count(u.reasoning)&&u.reasoning<=u.output?u.reasoning:null;
    const key=typeof event.key==='string'&&/^[\w.:@+-]{1,256}$/.test(event.key)?event.key:'input:'+randomUUID();
    let tier=event.tier;
    if(tier==null&&logs){
      try{tier=await logs.serviceTier(id,turn)}catch{}
    }
    tier=tier==null?'default':slug(tier)?tier:'unknown';
    const r={key,stamp,owner:hash(id),turn:hash(turn),model,tier,input:u.input,cached,output:u.output,reasoning};
    try{
      open(true).add.run(key,stamp,r.owner,r.turn,model,tier,r.input,cached,r.output,reasoning);
    }catch{
      // A read-only or busy database must not lose the generated text.
      if(!fallback.has(key))fallback.set(key,r);
      if(fallback.size>1024)fallback.delete(fallback.keys().next().value);
    }
    return price(r);
  }
  // Keep only the primary bucket's numeric values. A read that was started
  // earlier must never overwrite a newer account snapshot or cross a reset.
  function limit(value){
    const now=clock(),{usedPercent:used,resetsAt,windowDurationMins,stamp=now}=value??{};
    if(!Number.isFinite(used)||used<0||used>100||!Number.isSafeInteger(stamp)||
       stamp>now||stamp<now-30000||stamp<(latest?.stamp??0))return;
    if(resetsAt!=null&&!Number.isSafeInteger(resetsAt))return;
    const duration=count(windowDurationMins)&&windowDurationMins>0?windowDurationMins:180;
    const expires=resetsAt==null?stamp+duration*60000:resetsAt*1000;
    if(!Number.isSafeInteger(expires)||expires<=now)return;
    latest={stamp,used,expires};
    try{open(true).save.run(stamp,used,expires)}catch{}
  }
  function recent(since,now){
    let rows=[],q=latest;
    try{
      const sql=open(),saved=sql?.snapshot.get();
      if(saved&&(!q||saved.stamp>=q.stamp))q=saved;
      if(sql)rows=sql.recent.all(since,now);
    }catch{}
    for(const r of fallback.values())if(r.stamp>=since&&r.stamp<=now)rows.push(r);
    const quota=q&&q.stamp<=now&&q.expires>now?{...q,remaining:Math.round(100-q.used)}:null;
    return {records:rows.map(r=>({key:r.key,usd:price(r)})),quota};
  }
  function merge(id,data,state){
    if(!uuid.test(id))return data;
    const owner=hash(id),now=clock(),turn=state?.turnId&&hash(state.turnId);
    let rows=[];
    try{rows=open()?.thread.all(owner,now)??[]}catch{}
    for(const r of fallback.values())if(r.owner===owner&&r.stamp<=now)rows.push(r);
    if(!rows.length)return data;
    const seen=new Set();
    const out={...data,contextTokens:data.contextTokens??data.last?.total??null,limit:data.limit??state?.limit};
    let lastStamp=state?.stamp??data.stamp;
    for(const r of rows){
      if(seen.has(r.key)||state?.seen?.has(r.key)||state?.historyResponses?.has(r.key))continue;
      seen.add(r.key);
      const v=metrics(r);
      if(out.total)out.total=plus(out.total,v);
      else if(!data.last)out.total=v;
      if(turn===r.turn){
        out.turn=out.turn?plus(out.turn,v):v;
        out.count=(out.count==null&&data.turn)?null:(out.count??0)+1;
        out.pending=false;
      }
      if(!Number.isFinite(lastStamp)||r.stamp>=lastStamp){out.last=v;lastStamp=r.stamp}
      if(!Number.isFinite(out.stamp)||out.stamp<r.stamp)out.stamp=r.stamp;
    }
    return out;
  }
  const result={record,limit,recent,merge,close(){db?.close();db=statements=null}};
  if(logs)logs.recent.supplement=result;
  return result;
}
module.exports={accounting};
