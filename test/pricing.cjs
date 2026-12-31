(async()=>{
'use strict';
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {Logs,estimateUSD}=require('../src/usage.cjs');
const near=(actual,expected)=>assert.ok(typeof actual==='number' && Math.abs(actual-expected)<1e-10,actual+' vs '+expected);
const sol='gpt-6.2-sol', astra='gpt-6.3-astra';
const mix={input:1e6,cached:400000,output:20000,reasoning:15000};
near(estimateUSD(mix,sol),1.44);
near(estimateUSD(mix,astra),1.44*1.75);
near(estimateUSD(mix,astra,'priority'),1.44*1.75*2);
near(estimateUSD(mix,sol,'ultrafast'),1.44*6);
near(estimateUSD(mix,'gpt-6.1-sol','fast'),1.44*2.5);
near(estimateUSD({...mix,cached:1e6,output:0},astra),0.175);
near(estimateUSD({...mix,cached:0,output:0},astra),3.50);
near(estimateUSD({...mix,input:0,cached:0,output:1e6},astra),17.50);
near(estimateUSD(mix,'gpt-6.2-astra'),5.76);
assert.equal(estimateUSD(mix,'unknown'),null);
assert.equal(estimateUSD(mix,astra,'ultrafast'),null);
assert.equal(estimateUSD(mix,sol,'unknown-tier'),null);
assert.equal(estimateUSD({...mix,cached:null},sol),null);
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-cost-'));
try {
  const id='01a29800-0000-7000-8000-000000000001';
  const dir=path.join(root,'sessions','2026','12','21');fs.mkdirSync(dir,{recursive:true});
  const file=path.join(dir,'rollout-test-'+id+'.jsonl');
  const logs=new Logs(root);
  const append=(type,payload)=>fs.appendFileSync(file,JSON.stringify({type,payload})+'\n');
  const settings=service_tier=>append('event_msg',{type:'thread_settings_applied',thread_id:id,thread_settings:{service_tier}});
  function record(turn_id,response_id,model,n,m,thread_id=id) {
    const usage=x=>({input_tokens:x*1000000,cached_input_tokens:x*400000,output_tokens:x*20000,reasoning_output_tokens:x*15000});
    append('token_usage_record',{model,turn_id,thread_id,response_id,usage:usage(1),turn_token_usage:usage(n),thread_token_usage:usage(m)});
  }
  record('parent','p',astra,1,1,'another-id');
  settings('default');record('one','a',sol,1,1);
  settings('priority');record('one','b',astra,2,2);
  record('one','a',sol,1,1);
  let d=(await logs.read(id));
  near(d.last.usd,5.04);near(d.turn.usd,6.48);near(d.total.usd,6.48);
  settings('default');record('two','c',sol,1,3);
  d=(await logs.read(id));
  near(d.last.usd,1.44);near(d.turn.usd,1.44);near(d.total.usd,7.92);
  record('two','d','unknown',2,4);
  assert.equal((await logs.read(id)).total.usd,null);
  record('three','e',sol,1,5);
  near((await logs.read(id)).turn.usd,1.44);assert.equal((await logs.read(id)).total.usd,null);
} finally {fs.rmSync(root,{recursive:true})}
console.log('pricing tests passed');

})().catch(e=>{console.error(e);process.exitCode=1});
