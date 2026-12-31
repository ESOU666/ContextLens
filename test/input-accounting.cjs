'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const {DatabaseSync}=require('node:sqlite');
const {Logs,estimateUSD}=require('../src/usage.cjs');
const {accounting}=require('../src/input/accounting.cjs');
const {primaryLimit}=require('../src/input/sampler.cjs');
const id='01988888-0000-7000-a000-111111111111',other='01988888-0000-7000-a000-222222222222';
const model='gpt-6.3-astra',turn='01988888-0000-7000-a000-333333333333';
const event={id,turn,model,key:'resp_input',usage:{input:24802,cached:24198,output:258}};
const usd=0.01086365,hour=3600000;
function near(a,b){assert.ok(Number.isFinite(a)&&Math.abs(a-b)<1e-10,a+' vs '+b)}
function fixture(t){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'lens-receipt-'));
  const dir=path.join(root,'lens'),file=path.join(root,'sessions','rollout-input-'+id+'.jsonl');
  const db=new DatabaseSync(path.join(root,'state_5.sqlite'));
  let now=Date.now()-5000;
  const clock=()=>now;
  fs.mkdirSync(path.dirname(file));fs.writeFileSync(file,'');
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,updated_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES(?,?,?)').run(id,file,Math.ceil(Date.now()/1000));
  const stores=[];
  function launch(){
    const logs=new Logs(root);
    const meter=accounting(dir,logs,{clock});
    stores.push(meter);
    return {meter,logs};
  }
  t.after(()=>{for(const m of stores)m.close();db.close();fs.rmSync(root,{recursive:true,force:true})});
  const append=(type,payload)=>fs.appendFileSync(file,JSON.stringify({type,payload,timestamp:new Date(now++).toISOString()})+'\n');
  function native(key,turn_id,n,total,tier='default'){
    if(n===1)append('event_msg',{type:'task_started',turn_id,model_context_window:200000});
    const tokens=k=>({input_tokens:k*1000,cached_input_tokens:k*500,output_tokens:k*20,reasoning_output_tokens:k*8});
    append('turn_context',{turn_id,model,service_tier:tier});
    append('token_usage_record',{response_id:key,model,thread_id:id,turn_id,usage:tokens(1),
      turn_token_usage:tokens(n),thread_token_usage:tokens(total)});
  }
  return {dir,file,launch,clock,append,native,advance:n=>now+=n};
}
test('单价、继承速度、重复回执、切轮、切会话与重启后统计一致，首请求与上下文保持原值',async t=>{
  const {launch,dir,native}=fixture(t);
  const {meter,logs}=launch();
  assert.ok(!fs.existsSync(dir));
  native('parent',turn,1,1,'priority');
  const initial=await logs.panel(id);
  const base=initial.total.usd;
  near(await meter.record({...event,draft:'NEVER_STORE_DRAFT',text:'NEVER_STORE_REPLY'}),usd*2);
  near(await meter.record(event),usd*2);
  for(const l of [logs,logs,launch().logs]){
    const d=await l.panel(id);
    assert.equal(d.count,2);assert.equal(d.contextTokens,1020);assert.equal(d.last.total,25060);
    assert.equal(d.total.total,26080);assert.equal(d.turn.total,26080);
    assert.deepEqual(d.first,initial.first);assert.equal(d.turn.reasoning,null);
    near(d.last.usd,usd*2);near(d.total.usd,base+usd*2);near(d.turn.usd,d.total.usd);near(d.recentUSD,d.total.usd);
    assert.deepEqual((await l.read(id)).total,initial.total);
  }
  const second=await logs.panel(other);
  near(second.recentUSD,base+usd*2);assert.equal(second.total,undefined);
  native('new','another-turn',1,2);
  const d=await logs.panel(id);
  assert.equal(d.count,1);assert.equal(d.last.total,1020);assert.equal(d.turn.total,1020);
  near(d.total.usd,base+usd*2+d.last.usd);near(d.recentUSD,d.total.usd);
  const file=path.join(dir,'input-usage.sqlite');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  const raw=fs.readFileSync(file);
  for(const s of [id,turn,'NEVER_STORE_DRAFT','NEVER_STORE_REPLY'])assert.ok(!raw.includes(s));
});
test('窗口改变、压缩和输入助手计量彼此独立，同一轮重复开始不清零',async t=>{
  const {launch,native,append}=fixture(t);
  const {logs,meter}=launch();
  native('parent',turn,1,1);
  await meter.record({...event,tier:'default'});
  const original=await logs.panel(id);
  assert.equal(original.contextTokens,1020);
  assert.equal(original.last.total,25060);
  append('event_msg',{type:'task_started',turn_id:turn,model_context_window:395200});
  assert.deepEqual(await logs.panel(id),{...original,limit:395200});
  const count=info=>append('event_msg',{type:'token_count',info});
  count({model_context_window:486400,last_token_usage:{input_tokens:0,output_tokens:0,total_tokens:620}});
  const expected={...original,limit:486400,contextTokens:620};
  assert.deepEqual(await logs.panel(id),expected);
  for(const limit of [0,-1,null,'395200',NaN,2.5])count({model_context_window:limit});
  assert.deepEqual(await logs.panel(id),expected);
  count({model_context_window:395200,last_token_usage:{total_tokens:0}});
  assert.deepEqual(await logs.panel(id),{...original,limit:395200,contextTokens:0});
  native('parent2',turn,2,2);
  const d=await logs.panel(id);
  assert.equal(d.contextTokens,1020);
  assert.equal(d.limit,395200);
  assert.equal(d.count,3);
  assert.equal(d.last.total,1020);
  assert.equal(d.total.total,27100);
});
test('只有上下文快照时不伪造请求，旧版累计不变时保留消费和最新占用',async t=>{
  const {launch,append}=fixture(t);
  const {logs}=launch();
  const snapshot=(last,total)=>append('event_msg',{type:'token_count',info:{
    last_token_usage:last,total_token_usage:total,model_context_window:395200}});
  snapshot({total_tokens:197600});
  assert.deepEqual(await logs.read(id),{limit:395200,contextTokens:197600});
  append('event_msg',{type:'task_started',turn_id:turn,model_context_window:395200});
  append('turn_context',{turn_id:turn,model});
  const usage={input_tokens:197000,cached_input_tokens:500,output_tokens:600,total_tokens:197600};
  snapshot(usage,usage);
  const before=await logs.panel(id);
  snapshot({input_tokens:0,output_tokens:0,total_tokens:62000},usage);
  assert.deepEqual(await logs.panel(id),{...before,contextTokens:62000});
  snapshot({input_tokens:0,output_tokens:0,total_tokens:42000});
  assert.deepEqual(await logs.panel(id),{...before,contextTokens:42000});
});
test('跨会话预测仅影响三小时总消费，包含窗口起点，超时移除',async t=>{
  const {native,clock,launch,advance}=fixture(t);
  native('parent',turn,1,1);
  const {logs}=launch(),writer=launch();
  const before=await logs.panel(id);
  const stamp=clock();
  await writer.meter.record({...event,id:other});
  const after=await logs.panel(id);
  assert.deepEqual(after.total,before.total);assert.equal(after.count,1);
  near(after.recentUSD,before.recentUSD+usd);
  advance(3*hour);
  near((await logs.recent.read(clock())).recentUSD,usd);
  near((await logs.recent.read(stamp+3*hour+1)).recentUSD,0);
});
test('若宿主以后写入相同响应 ID，真实会话和三小时统计都只计一次',async t=>{
  const {launch,native}=fixture(t);
  const {logs,meter}=launch();
  native('parent',turn,1,1);
  const u={input:1000,cached:500,output:20};
  await meter.record({...event,usage:u,tier:'priority'});
  native(event.key,turn,2,2);
  const d=await logs.panel(id);
  near(d.recentUSD,estimateUSD(u,model)*2);near(d.total.usd,d.recentUSD);
  assert.equal(d.count,2);assert.equal(d.total.total,2040);
});
test('主额度按最新有效快照刷新，忽略其他额度桶、迟到回复、非法读数和过期数据',async t=>{
  const {launch,native,append,clock,advance}=fixture(t);
  native('parent',turn,1,1);
  const {logs,meter}=launch();
  const reset=Math.ceil((clock()+hour)/1000);
  const original=used_percent=>append('event_msg',{type:'token_count',rate_limits:{limit_id:'codex',
    primary:{used_percent,resets_at:reset}}});
  original(30);
  assert.equal((await logs.panel(id)).remaining,70);
  const bucket={limitId:'other',primary:{usedPercent:97,resetsAt:reset}};
  assert.equal(primaryLimit({rateLimits:bucket}),undefined);
  const live=primaryLimit({rateLimits:bucket,rateLimitsByLimitId:{codex:{
    primary:{usedPercent:35.6,resetsAt:reset},credits:{balance:'private'},secondary:{usedPercent:95}}}});
  assert.deepEqual(Object.keys(live).sort(),['resetsAt','usedPercent','windowDurationMins']);
  meter.limit(live);
  advance(12);
  meter.limit({...live,stamp:clock()-30,usedPercent:80});
  meter.limit({...live,usedPercent:NaN});meter.limit({...live,usedPercent:101});
  meter.limit({...live,usedPercent:99,resetsAt:1});
  assert.equal((await logs.recent.read(clock())).remaining,64);
  assert.equal((await launch().logs.panel(id)).remaining,64);
  original(40);
  assert.equal((await logs.panel(id)).remaining,60);
  assert.equal((await logs.recent.read(reset*1000)).remaining,null);
});
test('缺失缓存时保留未知金额，无法写入时仍可在当前进程内计量，无计数不虚构消费',async t=>{
  const {dir,launch,native}=fixture(t);
  const {logs,meter}=launch();
  native('parent',turn,1,1);
  fs.mkdirSync(dir);
  const target=path.join(dir,'test-target');
  fs.writeFileSync(target,'unchanged');
  fs.symlinkSync(target,path.join(dir,'input-usage.sqlite'));
  for(const usage of [{input:-1,output:1},{input:1,output:null},{input:0,output:0}]){
    assert.equal(await meter.record({...event,usage}),null);
  }
  assert.equal((await logs.panel(id)).count,1);
  await meter.record({...event,usage:{input:55,output:18,cached:204}});
  const d=await logs.panel(id);
  assert.equal(d.count,2);assert.equal(d.last.cached,null);assert.equal(d.last.usd,null);
  assert.equal(d.recentUSD,null);assert.equal(d.total.usd,null);assert.equal(d.last.total,73);
  assert.equal(fs.readFileSync(target,'utf8'),'unchanged');
});

test('会话、近三小时和速度查询共享读取，日志追加时仅读新增部分',async t=>{
  const {file,launch,native}=fixture(t);
  const {logs}=launch();
  native('r1',turn,1,1);
  const size=fs.statSync(file).size;
  const orig=fs.createReadStream,offsets=[],resolved=fs.realpathSync(file);
  t.mock.method(fs,'createReadStream',(name,opts)=>{
    if(name===resolved)offsets.push(opts.start);
    return orig(name,opts);
  });
  assert.equal((await logs.panel(id)).count,1);
  await logs.panel(id);
  await logs.serviceTier(id,turn);
  assert.deepEqual(offsets,[0]);
  native('r2',turn,2,2);
  const d=await logs.panel(id);
  assert.deepEqual(offsets,[0,size]);
  assert.equal(d.count,2);near(d.total.usd,d.recentUSD);
  const zipped=require('node:zlib').zstdCompressSync(fs.readFileSync(file));
  fs.writeFileSync(file+'.zst',zipped);fs.unlinkSync(file);
  const reloaded=launch();
  await reloaded.logs.recent.read();
  await reloaded.meter.record({...event,key:'r1'});
  const archive=await reloaded.logs.panel(id);
  assert.equal(archive.count,2);
  near(d.total.usd,archive.total.usd);near(archive.total.usd,archive.recentUSD);
});
