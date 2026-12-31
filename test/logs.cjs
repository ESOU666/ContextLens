(async()=>{
const {Logs,uuid}=require('../src/usage.cjs');
const {local}=require('../src/bridge.cjs');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-logs-'));
const id='01a29800-0000-7000-8000-000000000001';
const dir=path.join(root,'sessions','2026','12','21');fs.mkdirSync(dir,{recursive:true});
const f=path.join(dir,'rollout-test-'+id+'.jsonl');
const reader=new Logs(root);
const record=(thread_id,n,turn_id,cache)=>JSON.stringify({type:'token_usage_record',timestamp:new Date().toISOString(),payload:{thread_id,turn_id,response_id:'r'+n,usage:{input_tokens:100,cached_input_tokens:cache,output_tokens:8,reasoning_output_tokens:5}}});
const append=s=>fs.appendFileSync(f,s+'\n');
assert(!uuid.test('../'+id));assert(!local('https://example.org/'));assert(local('app://-/index.html'));
append(record('parent',0,'parent',0));
assert(!(await reader.read(id)));
append('x'.repeat(600000));
append(record(id,1,'a',0));append(record(id,1,'a',0));
const second=record(id,2,'a',99);
fs.appendFileSync(f,second.slice(0,66));
assert.equal((await reader.read(id)).count,1);
const open=fs.createReadStream;
let extraReads=0;
fs.createReadStream=(...args)=>{extraReads++;return open(...args)};
try{
  for(let i=0;i<3;i++)assert.equal((await reader.read(id)).count,1);
  assert.equal(extraReads,0,'unchanged partial tail should not be read again');
}finally{fs.createReadStream=open}
append(second.slice(66));
assert.equal((await reader.read(id)).last.cached,99);
assert.equal((await reader.read(id)).first.cached,0);
assert.equal((await reader.read(id)).last.total,108);
assert.equal((await reader.read(id)).count,2);
append(record(id,3,'b',100));
assert.equal((await reader.read(id)).first.cached,100);
assert.equal((await reader.read(id)).count,1);
fs.writeFileSync(f,record(id,4,'c',65)+'\n');
assert.equal((await reader.read(id)).first.cached,65);
fs.rmSync(root,{recursive:true});
console.log('log tests passed');

})().catch(e=>{console.error(e);process.exitCode=1});
