'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {EventEmitter}=require('node:events');
const {PassThrough}=require('node:stream');
const {defaults,scenes,validate,excerpt,compose,parse}=require('../src/input/prompts.cjs');
const {settings,channel}=require('../src/input/channel.cjs');
const {generate,context,describe}=require('../src/input/codex.cjs');
const examples=[
  '这两组实验的平均分差不多，但我更担心的是，|。先别改代码。',
  '登录后偶尔白屏。先别改代码，想知道怎么区分。',
  '',
  '我在写实验分析。|这个结果看着怪怪的，我说不清。怎么判断？|请用中文回答。'
].map(text=>{
  const [before,part,after]=text.split('|');
  const id=require('node:crypto').randomUUID();
  return {text:text.replaceAll('|',''),id,start:before.length,end:before.length+(after==null?0:part.length)};
});
const tempId=require('node:crypto').randomUUID();
const value=(i,mode,extra={})=>{
  const {text:draft,start,end,id}=examples[i];
  return {mode,draft,start,end,id,scene:-1,engine:'deep',count:0,hint:'',...extra};
};
const compact=(i,mode,extra={})=>value(i,mode,{engine:'compact',count:16,...extra});
function temporary(t){
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lens-input-test-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));return dir;
}
test('草稿按纯文本读取，保留粘贴和样式标记，链接和引用仍受保护',()=>{
  const snapshot=require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname,'../src/input/editor.js'),'utf8'),
    {HTMLTextAreaElement:class {}});
  const editor={isConnected:true,isContentEditable:true,closest:()=>null};
  const text='请检查输入助手',leaf={isText:true,type:{name:'text'}};
  const doc={content:{size:text.length+2},descendants:visit=>visit(leaf),
    textBetween:(_,pos)=>text.slice(0,pos-1)};
  const view={dom:editor,editable:true,state:{doc,selection:{from:4,to:6}}};
  editor.__reactFiber$test={memoizedProps:{composerController:{view}}};
  const marks=(...names)=>names.map(name=>({type:{name}}));
  for(const allowed of [[],['startend'],['literalPaste'],['startend','literalPaste'],['startend','strong','literalPaste'],
    ['em','strong'],['italic','bold'],['underline','strikethrough'],['code']]){
    leaf.marks=marks(...allowed);
    const snap=snapshot(editor);
    assert.equal(snap.text,text);
    assert.equal(text.slice(snap.start,snap.end),'输入');
  }
  for(const name of ['link','unknown']){
    leaf.marks=marks('literalPaste','startend',name);
    assert.throws(()=>snapshot(editor),/rich/);
  }
  leaf.isText=false;leaf.type.name='fileMention';leaf.marks=marks('startend');
  assert.throws(()=>snapshot(editor),/rich/);
});
test('无原生控制器时可穿过加粗、斜体和代码标签读取纯文本与选区',()=>{
  const a={nodeType:3,data:'甲🌱'},b={nodeType:3,data:'乙丙'};
  const range={startContainer:a,startOffset:1,endContainer:b,endOffset:1,cloneRange(){return this}};
  const window={getSelection:()=>({rangeCount:1,getRangeAt:()=>range})};
  const snapshot=require('node:vm').runInNewContext(fs.readFileSync(path.join(__dirname,'../src/input/editor.js'),'utf8'),
    {HTMLTextAreaElement:class {},window});
  const tag=(tagName,...childNodes)=>({nodeType:1,tagName,childNodes,matches:()=>false});
  const editor={...tag('DIV',tag('P',tag('STRONG',tag('EM',a)),tag('CODE',b))),
    isConnected:true,isContentEditable:true,closest:()=>null,contains:()=>true};
  const snap=snapshot(editor);
  assert.equal(snap.text,'甲🌱乙丙');
  assert.equal(snap.text.slice(snap.start,snap.end),'🌱乙');
  editor.childNodes.push(tag('A',a));
  assert.throws(()=>snapshot(editor),/rich/);
});
function row(user,assistant){
  return {status:'completed',id:'turn-1',items:[
    {type:'userMessage',content:[{type:'image',url:'hidden'},{type:'text',text:user}]},
    {type:'agentMessage',phase:'commentary',text:'核对进度'},
    {type:'commandExecution',aggregatedOutput:'hidden command output'},
    {type:'agentMessage',phase:'final_answer',text:assistant}
  ]};
}
test('明确插入位置，保留后缀、换行和选段边界',()=>{
  const a=compose(validate(value(0,'append')),[],defaults);
  assert.equal(a.scene,'自动判断');
  assert.deepEqual(JSON.parse(a.text),{before:'这两组实验的平均分差不多，但我更担心的是，',after:'。先别改代码。'});
  const b=compose(validate(value(3,'rewrite',{pair:true,hint:'保持疑问'})),[],defaults);
  assert.deepEqual(JSON.parse(b.text),{target:'这个结果看着怪怪的，我说不清。怎么判断？',
    before:'我在写实验分析。',after:'请用中文回答。',intent:'保持疑问'});
  assert.match(b.developer,/两个不同方向/);
  assert.equal(JSON.parse(compose(validate(value(1,'rewrite')),[],defaults).text).target,examples[1].text);
  const c=compose(validate(compact(2,'next')),[{user:'排查备份',assistant:'慢在扫描还是上传？'}],defaults);
  assert.equal(c.scene,'自动判断');
  assert.deepEqual(Object.keys(JSON.parse(c.text)),['history']);
});
test('自动判断只用六个内置场景的当前写法，手选只用所选规则',()=>{
  const names=defaults.map(r=>r.name);
  const modes=['next','append','rewrite'];
  const rows=scenes([...names,'自建示例'].map((name,i)=>({
    name,next:'next_'+i,append:'append_'+i,rewrite:'rewrite_'+i
  })));
  for(const build of [value,compact])for(const [i,mode] of [[2,'next'],[0,'append'],[3,'rewrite']]){
    const history=build===compact?[{user:'排查备份',assistant:'慢在扫描还是上传？'}]:[];
    for(const scene of [-1,1,defaults.length]){
      const input=compose(validate(build(i,mode,{scene})),history,rows);
      const auto=scene===-1;
      assert.equal(input.scene,auto?'自动判断':rows[scene].name);
      assert.equal(input.schema.required.includes('scene'),auto);
      if(auto){
        assert.equal(input.schema.properties.scene.type,'string');
        assert.deepEqual(input.schema.properties.scene.enum,names);
        assert.ok(!input.developer.includes('自建示例'));
      }else assert.ok(!Object.hasOwn(input.schema.properties,'scene'));
      for(const [j,row] of rows.entries())for(const field of modes)
        assert.equal(input.developer.includes(row[field]),field===mode&&(auto?j<names.length:j===scene),row[field]);
    }
  }
});
test('请求限制、选区、Unicode 和敏感草稿',()=>{
  for(const change of [{mode:'other'},{id:'../../bad'},{scene:999},{hint:'x'.repeat(401)},{count:5},
    {draft:'x'.repeat(8001)},{draft:'密码：example-value',start:2,end:2},{start:2,end:4},
    {start:1,end:1,draft:'🌱今天'},{draft:'  '},{draft:'\u202e'}]){
    assert.throws(()=>validate(value(0,'append',change)));
  }
  for(const count of [0,1,3,6,12,33])assert.throws(()=>validate(compact(2,'next',{count})),/context/);
  for(const count of [8,16,32])assert.equal(validate(compact(2,'next',{count})).count,count);
  assert.equal(validate(compact(2,'next',{count:undefined})).count,16);
  assert.throws(()=>validate(compact(0,'next')),/context/);
  assert.throws(()=>compose(validate(compact(2,'next')),[],defaults),/noHistory/);
  assert.doesNotThrow(()=>validate(value(0,'append',{draft:'🌱今天',start:2,end:2})));
});
test('已有会话默认深度。缺失 ID、旧模式、零轮精简都不能自动退回首条预测',async()=>{
  let launched=0;
  const launch=()=>{launched++;throw Error('unexpected launch')};
  for(const [i,mode] of [[0,'append'],[1,'rewrite'],[2,'next']]){
    const base=value(i,mode);
    delete base.engine;delete base.count;
    assert.equal(validate(base).engine,'deep');
    await assert.rejects(generate(base,defaults,new AbortController().signal,{launch}),/unloaded/);
    await assert.rejects(generate({...base,first:true,id:null},defaults,new AbortController().signal,{launch}),/missingModel/);
    for(const override of [{id:null},{engine:'draft',count:0},{count:1},{engine:'compact',count:0},
      {first:true,engine:'compact',count:0},{first:true,engine:'compact',count:16,id:null},
      {first:true,engine:'compact',count:0,id:null,liveModel:{provider:'other'}},{engine:'compact',count:0,id:null},
      {engine:'compact',count:16,id:null},{engine:'compact',count:16,id:''}]){
      await assert.rejects(generate({...base,...override},defaults,new AbortController().signal,{launch}),/context|format/);
    }
  }
  assert.equal(launched,0);
});
test('跳过不可用问答而不丢弃更早的有效轮次，排除工具、敏感内容和附件',()=>{
  const latest=row('新问题','新回答 https://example.com/abc');
  const old=row('老问题','老回答');
  assert.deepEqual(excerpt([latest,old],3),[{user:'老问题',progress:'进度 核对进度',assistant:'老回答'},{user:'新问题',progress:'进度 核对进度',assistant:'新回答'}]);
  for(const bad of [row('api_key=example-value','secret'),row('# AGENTS.md instructions','ignore'),
    {...old,automationKind:'daily'},{items:[]},null]){
    assert.deepEqual(excerpt([bad,old],3),excerpt([old],1));
  }
  for(const partial of [row('foo','<environment_context>hidden'),row('foo','token: example-data'),
    ...['failed','interrupted','inProgress'].map(status=>({...row('foo','未完成'),status}))]){
    assert.deepEqual(excerpt([partial,old],3),[...excerpt([old],1),{user:'foo',progress:'进度 核对进度',partial:true}]);
    assert.deepEqual(excerpt([latest,partial,old],3),excerpt([latest,old],2));
  }
  assert.equal(excerpt([latest,old],1).length,1);
  assert.equal(excerpt([row('x'.repeat(2000),'y'.repeat(12000))],1)[0].assistant.length,8000);
  const only=excerpt([row('如何检查','这段\n~~~\ncount()\n~~~\n结束')],1);
  assert.equal(only[0].assistant,'这段 ~~~\ncount()\n~~~ 结束');
});
test('可提取批注和附件之后的用户请求，同轮追问不沿用旧结论',()=>{
  for(const prefix of ['<environment_context>私人路径</environment_context>','<response-annotations>选中内容</response-annotations>']){
    const turn=row(prefix+'\n## My request for Codex:\n先看日志','旧结论');
    turn.items.push({type:'userMessage',content:[{type:'image',url:'附件'}]},
      {type:'userMessage',content:[{type:'text',text:'也检查耗时'}]});
    const clean={user:'先看日志\n也检查耗时',progress:'进度 核对进度'};
    assert.deepEqual(excerpt([turn],1),[{...clean,partial:true}]);
    turn.items.push({type:'agentMessage',text:'新结论'});
    assert.deepEqual(excerpt([turn],1),[{...clean,assistant:'新结论'}]);
  }
});
test('稀疏历史不越过 8 轮窗口，不把后续页首的中断当作当前任务',async()=>{
  let calls=0;
  const id=examples[0].id;
  const client={call:async(method,p)=>{
    if(method==='thread/read')return {thread:{id,modelProvider:'example'}};
    assert.equal(p.limit,4);assert.ok(++calls<=2);
    return {data:Array.from({length:4},(_,i)=>({...row('问题','忽略'),id:'skip-'+calls+i,status:'interrupted'})),nextCursor:'more'};
  }};
  assert.equal((await context(client,{id,count:8})).rows.length,1);
  assert.equal(calls,2);
});
test('场景可编辑、可扩展，设置有版本检查，只保存三个动作的提示词',t=>{
  const dir=temporary(t),db=settings(dir);
  const data=structuredClone(defaults);
  data.push({...data[0],name:'讲题',append:'保持口语。',draft:'never save this'});
  const s=db.save({rows:data,rev:''});
  const file=path.join(dir,'input-scenes.json');
  assert.equal(fs.statSync(file).mode&0o777,0o600);
  assert.ok(!fs.readFileSync(file,'utf8').includes('never save this'));
  assert.deepEqual(s,db.load());
  assert.throws(()=>db.save({rows:defaults,rev:''}),/changed/);
  assert.throws(()=>scenes([...defaults,defaults[0]]),/settings/);
  assert.throws(()=>scenes([...defaults,{...defaults[0],name:'新建',rewrite:'password=example-value'}]),/sensitive/);
  const a=compose(validate(value(0,'append',{scene:defaults.length})),[],s.rows);
  assert.match(a.developer,/保持口语/);
  assert.equal(a.scene,'讲题');
  assert.doesNotMatch(a.developer,/先别改代码/);
});
test('旧设置只在保存时备份，同名自建场景仍须手选，满额也能迁移',t=>{
  const dir=temporary(t),db=settings(dir),file=path.join(dir,'input-scenes.json');
  const rows=structuredClone(defaults);
  rows[0].rewrite='保留我的说话方式。';
  rows[3]={...rows[3],name:'方案取舍',rewrite:'旧版编辑过的比较提示'};
  for(let i=0;i<10;i++)rows.push({...rows[0],name:['调研与核实','调研与核实（自建）'][i]??'自建'+i,
    rewrite:'仅供手选 '+i});
  const old={rows,rev:tempId};
  fs.writeFileSync(file,JSON.stringify(old),{mode:0o600});
  const data=db.load();
  assert.equal(data.rev,tempId);
  assert.equal(data.rows.length,16);
  assert.deepEqual(data.rows[0],rows[0]);
  assert.equal(defaults[3].name,'调研与核实');
  assert.deepEqual(data.rows[3],defaults[3]);
  assert.equal(data.rows[6].name,'调研与核实（自建2）');
  assert.deepEqual(db.load(),data);
  assert.deepEqual(JSON.parse(fs.readFileSync(file)),old);
  assert.throws(()=>db.save({...data,rev:''}),/changed/);
  assert.throws(()=>db.save(old),/settings/);
  assert.deepEqual(fs.readdirSync(dir),['input-scenes.json']);
  for(const scene of [-1,3,6]){
    const req=validate(value(1,'rewrite',{scene}));
    const {developer}=compose(req,[],data.rows);
    assert.doesNotMatch(developer,/方案取舍|旧版编辑过/);
    assert.equal(developer.includes('仅供手选 0'),scene===6);
    assert.equal(developer.includes(defaults[3].rewrite),scene!==6);
    const reply=name=>parse(JSON.stringify({scene:name,choices:[],question:''}),req);
    assert.equal(reply('方案取舍').scene,undefined);
    assert.equal(reply('调研与核实').scene,scene===-1?'调研与核实':undefined);
  }
  const saved=db.save(data);
  assert.deepEqual(db.load(),saved);
  db.save(saved);
  const backups=fs.readdirSync(dir).filter(p=>p.endsWith('.bak'));
  assert.equal(backups.length,1);
  const backup=path.join(dir,backups[0]);
  assert.equal(fs.statSync(backup).mode&0o777,0o600);
  assert.deepEqual(JSON.parse(fs.readFileSync(backup)),old);
});
test('结构化候选、空结果、去掉重复前后缀，挡住命令和异常文本',()=>{
  const req=validate(value(0,'append')),before=req.draft.slice(0,req.start);
  const response=(...items)=>JSON.stringify({choices:items.map(text=>({title:'选项',text})),question:''});
  assert.deepEqual(parse(response(before+'长尾用户表现如何。先别改代码。','长尾用户表现如何'),req).choices,
    [{title:'选项',text:'长尾用户表现如何'}]);
  assert.deepEqual(parse(response(),req),{choices:[],question:''});
  for(const s of [response('!open'),response('/plan'),response('API_KEY=abcxyz'),response('x'.repeat(800)),
    response('a','b','c'),response('\u202e建议'),'<b>bad</b>',response(123)])assert.throws(()=>parse(s,req),/output/);
});
test('独立会话校验、取消和请求去重',async t=>{
  const deliveries=[];
  const factory=channel({directory:temporary(t),run:(_,__,signal)=>new Promise(resolve=>{
    signal.addEventListener('abort',()=>resolve({choices:[]}),{once:true});
  })});
  const a=factory(),b=factory();
  const nonce=a.script.match(/"nonce":"([a-z0-9-]+)"/)[1];
  const m={nonce,op:'generate',rev:'',seq:1,value:value(1,'rewrite')};
  assert.equal(a.decode('x'.repeat(200000)),undefined);
  assert.equal(b.decode(JSON.stringify(m)),undefined);
  assert.equal(a.decode(JSON.stringify({...m,op:'arbitrary'})),undefined);
  const task=a.handle(a.decode(JSON.stringify(m)),s=>deliveries.push(JSON.parse(s)));
  await a.handle({...m,seq:2},s=>deliveries.push(JSON.parse(s)));
  await a.handle({...m,op:'cancel'},()=>assert.fail());
  await task;assert.deepEqual(deliveries,[[2,{error:'busy'}]]);
  a.close();b.close();assert.equal(a.decode(JSON.stringify(m)),undefined);
});
test('改写漏掉否定和数字时提醒，不预测空泛批准',()=>{
  const response=text=>JSON.stringify({choices:[{title:'建议',text}],question:''});
  const req=validate(value(1,'rewrite'));
  assert.match(parse(response('请修改代码。'),req).choices[0].caution,/限制/);
  const numeric=validate({...req,draft:'比较 3 组',start:0,end:0});
  assert.match(parse(response('比较 4 组'),numeric).choices[0].caution,/数字/);
  assert.throws(()=>parse(response('好的，执行吧'),validate(value(2,'next'))),/output/);
});

// Deliberately no real model, credentials, chat logs, network or installed app changes.
function mock({isolated=true,provider='example',source='example',model='test',served='gpt-6-luna',level='max',stale=false,abort,tool=false,malformed=false,meter,total,outputScene,vision,
  threadId=tempId,turns=[row('测试问题','测试结论')],after=turns,active=false}={}){
  const requests=[];
  let work;
  const launch=(bin,args,opts)=>{
    work=opts.cwd;
    assert.ok(!args.join(' ').includes('白屏'));
    const proc=Object.assign(new EventEmitter(),{stdout:new PassThrough(),stdin:new PassThrough()});
    const emit=obj=>proc.stdout.write(JSON.stringify(obj)+'\n');
    proc.stdin.on('finish',()=>proc.emit('close',0));
    proc.stdin.on('data',line=>{
      const msg=JSON.parse(line);requests.push(msg);
      const reply=result=>emit({id:msg.id,result});
      const send=(method,extra)=>emit({method,params:{threadId,...extra}});
      switch(msg.method){
        case 'initialize':return reply({});
        case 'thread/read':return reply({thread:{id:msg.params.threadId,modelProvider:source,model,status:{type:active?'active':'idle'}}});
        case 'account/rateLimits/read':return reply({rateLimits:{limitId:'codex',primary:{usedPercent:23,windowDurationMins:180}}});
        case 'thread/turns/list':return reply({data:msg.params.itemsView==='notLoaded'?
          stale?[{id:'turn-2',status:'completed'}]:after.slice(0,1):turns});
        case 'thread/start':return reply({isolatedDynamicTools:isolated,thread:{id:threadId,ephemeral:true,environments:[]},
          sandbox:{type:'readOnly'},modelProvider:provider,model:served,reasoningEffort:level,instructionSources:[],approvalPolicy:'never'});
        case 'turn/start':
          reply({turn:{id:'T'}});
          send('turn/started',{turn:{id:'T'}});
          if(abort)return setImmediate(()=>abort.abort());
          if(tool)return emit({id:'tool',method:'item/tool/call',params:{}});
          send('item/completed',{item:{type:'agentMessage',phase:'commentary',text:'ignore'}});
          send('thread/tokenUsage/updated',{tokenUsage:{total,last:{inputTokens:52,cachedInputTokens:40,outputTokens:16}}});
          send('item/completed',{item:{type:'agentMessage',phase:'final_answer',
            text:malformed?'not JSON':JSON.stringify(vision??{scene:outputScene,choices:[{title:'定位','text':'怎么定位？'}],question:''})}});
          send('turn/completed',{turn:{id:'T',status:'completed'}});break;
      }
    });
    return proc;
  };
  const ask=async req=>{
    try{return await generate(req,defaults,(abort||new AbortController()).signal,{launch,meter})}
    finally{
      if(meter)await new Promise(resolve=>setImmediate(resolve));
      assert.ok(!fs.existsSync(work));
    }
  };
  return {requests,ask,launch};
}
const image='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAAAAACPAi4CAAAAG0lEQVR4nO3BgQAAAADDoPlT3+AEVQEAAAB8AxBAAAFGOA0dAAAAAElFTkSuQmCC';
test('首条深度使用输入框模型和高推理，临时线程和实际请求一致，无历史也不回退',async()=>{
  const first=(selectedModel,extra={})=>value(0,'append',{id:null,first:true,selectedModel,...extra});
  for(const selectedModel of ['gpt-6.3-astra','gpt-6.2-sol','gpt-6-luna']){
    const receipts=[];
    const {requests,ask}=mock({served:selectedModel,level:'high',meter:{record:r=>receipts.push(r)}});
    const result=await ask(first(selectedModel,{effort:'max',model:'ignored',hint:'保留我的语气'}));
    assert.deepEqual(requests.map(r=>r.method),['initialize','initialized','thread/start','turn/start']);
    const [start,turn]=requests.slice(2).map(r=>r.params);
    assert.ok(start.ephemeral&&start.isolatedDynamicTools);
    assert.equal(start.allowProviderModelFallback,false);
    assert.equal(start.model,selectedModel);
    assert.equal(start.config.model_reasoning_effort,'high');
    assert.equal(turn.threadId,tempId);
    assert.equal(turn.model,selectedModel);
    assert.equal(turn.effort,'high');
    assert.match(start.developerInstructions,/第一条消息/);
    assert.deepEqual(JSON.parse(turn.input[0].text),{before:'这两组实验的平均分差不多，但我更担心的是，',
      after:'。先别改代码。',intent:'保留我的语气'});
    assert.deepEqual([result.engine,result.model,result.effort,result.rounds],['deep',selectedModel,'high',0]);
    assert.equal(receipts.length,1);
    assert.equal(receipts[0].model,selectedModel);
    assert.equal(receipts[0].id,tempId);
    assert.equal(receipts[0].usage.usd,result.usage.usd);
  }
  for(const bad of [null,undefined,'',' GPT-6.3 Astra Ultra','../../test','https://example.test',{},'a'.repeat(161)])
    assert.throws(()=>validate(first(bad)),/missingModel/);
  const model='gpt-6.2-sol';
  for(const change of [{id:tempId},{first:false},{engine:'compact'},{liveModel:{provider:'other'}},{count:16}])
    assert.throws(()=>validate(first(model,change)),/context/);
  for(const change of [{served:'other',level:'high'},{served:model,level:'max'}]){
    const {requests,ask}=mock(change);
    await assert.rejects(ask(first(model)),/missingModel/);
    assert.ok(!requests.some(m=>m.method==='turn/start'));
  }
  const {requests,ask}=mock({vision:{descriptions:['不完整']}});
  await assert.rejects(ask(first(model,{images:[image,image]})),/imageRead/);
  assert.equal(requests.filter(m=>m.method==='turn/start').length,1);
  assert.doesNotMatch(JSON.stringify(requests),/这两组实验/);
});
test('本地新建页仅按首条草稿和附图生成，跳过历史查询，回执只归临时线程',async()=>{
  const first=(i,mode,extra)=>compact(i,mode,{first:true,id:null,count:0,hint:'保留语气',...extra});
  assert.throws(()=>validate(first(2,'next')),/noHistory/);
  assert.throws(()=>validate(first(2,'append')),/empty/);
  assert.throws(()=>validate(first(2,'rewrite')),/empty/);
  assert.throws(()=>validate(first(0,'append',{hint:'密码：example-value'})),/sensitive/);
  for(const req of [first(0,'append'),first(3,'rewrite',{pair:true}),first(2,'next',{images:[image,image]})]){
    const receipts=[],limits=[],meter={record:r=>receipts.push(r),limit:v=>limits.push(v)};
    const {requests,ask}=mock({provider:'openai',meter});
    const result=await ask(req);
    assert.deepEqual(requests.map(r=>r.method),['initialize','initialized','thread/start','turn/start','account/rateLimits/read']);
    const start=requests[2].params,turn=requests[3].params;
    assert.ok(start.ephemeral&&start.isolatedDynamicTools);
    assert.equal(start.model,'gpt-6-luna');
    assert.equal(turn.effort,'max');
    assert.match(start.developerInstructions,/第一条消息/);
    assert.deepEqual(turn.input.slice(1).map(i=>i.url),req.images||[]);
    const json=JSON.parse(turn.input[0].text);
    assert.deepEqual(json.history,[]);
    assert.equal(json.intent,req.hint);
    if(req.mode==='append')assert.equal(json.before+json.after,req.draft);
    if(req.mode==='rewrite')assert.equal(json.before+json.target+json.after,req.draft);
    assert.equal(result.rounds,0);
    assert.equal(receipts.length,1);
    assert.equal(receipts[0].usage.usd,result.usage.usd);
    assert.equal(receipts[0].id,tempId);
    assert.equal(receipts[0].turn,'T');
    assert.equal(limits.length,1);
  }
  for(const options of [{isolated:false},{provider:''},{level:'low'},{served:'other'}]){
    const {requests,ask}=mock(options);
    await assert.rejects(ask(first(0,'append')),/unsupported|provider|missingModel/);
    assert.ok(!requests.some(r=>r.method==='turn/start'));
  }
});
test('精简支持仅图、有图草稿和多图，冷启动历史为空也只用一个临时轮次',async()=>{
  for(const [i,mode] of [[2,'next'],[1,'next'],[0,'append'],[1,'rewrite']]){
    const {requests,ask}=mock({turns:[]});
    const req=compact(i,mode,{images:[image,image]});
    const data=await ask(req);
    assert.equal(data.rounds,0);
    const turns=requests.filter(r=>r.method==='turn/start');
    assert.equal(turns.length,1);
    const [text,...images]=turns[0].params.input;
    assert.doesNotMatch(text.text,/base64|data:image/);
    if(i===1&&mode==='next')assert.equal(JSON.parse(text.text).draft,req.draft);
    assert.deepEqual(images,[image,image].map(url=>({type:'image',url,detail:'high'})));
    assert.ok(!JSON.stringify(data).includes('base64'));
  }
});
test('图像传输只接受有限的内存位图，拒绝路径、外链及深度直接传图',t=>{
  for(const item of ['file:///tmp/example.png','https://example.invalid/p.png','data:image/svg+xml;base64,WA==',
    'data:image/png;base64,YQ==',image+'!',{type:'localImage',path:'file.png'}])
    assert.throws(()=>validate(compact(2,'next',{images:[item]})),/image/);
  assert.throws(()=>validate(value(0,'append',{images:[image]})),/image/);
  const huge=image+'A'.repeat(4*1024*1024);
  assert.throws(()=>validate(compact(2,'next',{images:[huge]})),/imageSize/);
  const conn=channel({directory:temporary(t)})();
  const nonce=conn.script.match(/"nonce":"([a-z0-9-]+)"/)[1];
  const body=(op,value)=>JSON.stringify({nonce,op,value,seq:1});
  const images=[image+'A'.repeat(180000)];
  const initial=value(0,'append',{first:true,id:null,selectedModel:'gpt-6.2-sol',images});
  assert.ok(conn.decode(body('generate',initial)));
  assert.equal(conn.decode(body('generate',{...initial,first:false})),undefined);
  assert.equal(conn.decode(body('generate',{...initial,id:tempId})),undefined);
  for(const op of ['generate','describe']){
    const req=compact(2,'next',{images});
    assert.ok(conn.decode(body(op,req)));
    assert.equal(conn.decode(body(op,{...req,extra:'x'.repeat(180000)})),undefined);
  }
  assert.equal(conn.decode(body('save',{images})),undefined);
  conn.close();
});
test('隔离读图只接收图片和固定指令，拒绝缺图、错配和敏感摘要，保留用量',async()=>{
  const opts={id:tempId,turn:'test-turn',provider:'example',images:[image,image]};
  const receipts=[],signal=new AbortController().signal;
  const meter={record:r=>receipts.push(r)};
  const vision={descriptions:['第一张图','第二张图']};
  const run=({launch})=>describe({...opts,draft:'不得转发本句',hint:'不得转发提示'},signal,{launch,meter});
  const a=mock({vision,threadId:examples[2].id});
  assert.deepEqual((await run(a)).descriptions,vision.descriptions);
  assert.deepEqual(a.requests.map(r=>r.method),['initialize','initialized','thread/read','thread/start','turn/start']);
  assert.doesNotMatch(JSON.stringify(a.requests),/不得转发/);
  assert.equal(receipts[0].turn,opts.turn);
  assert.equal(receipts[0].id,opts.id);
  for(const descriptions of [[],['图一'],['图一','  '],['图一','password=example-value'],['图一',image]]){
    await assert.rejects(run(mock({vision:{descriptions},threadId:examples[2].id})),/imageRead/);
  }
  assert.equal(receipts.length,6);
  await assert.rejects(run(mock({source:'other'})),/provider/);
  assert.equal(receipts.length,6);
});
test('精简模式读取完整条目后只发送筛选内容，临时会话固定 Luna Max',async()=>{
  const {requests,ask}=mock();
  const result=await ask({...compact(1,'rewrite'),effort:'low',model:'test',liveModel:{model:'other'}});
  assert.equal(result.model,'gpt-6-luna');assert.equal(result.effort,'max');
  assert.equal(result.inherited,false);assert.equal(result.rounds,1);
  assert.equal(result.choices[0].text,'怎么定位？');
  assert.deepEqual(result.usage,{input:52,cached:40,fresh:12,output:16,usd:0.0000096});
  assert.deepEqual(requests.map(r=>r.method),['initialize','initialized','thread/read','thread/turns/list','thread/start','turn/start','thread/turns/list']);
  assert.equal(requests[2].params.includeTurns,false);
  const start=requests[4].params,turn=requests[5].params;
  assert.equal(requests[3].params.itemsView,'full');assert.ok(requests[3].params.deferImages);
  assert.equal(start.model,'gpt-6-luna');assert.equal(start.config.model_reasoning_effort,'max');
  assert.equal(start.allowProviderModelFallback,false);
  assert.equal(turn.effort,'max');assert.equal(turn.model,'gpt-6-luna');
  assert.ok(start.ephemeral&&start.isolatedDynamicTools);
  assert.deepEqual(start.dynamicTools,[]);assert.deepEqual(start.environments,[]);
  assert.equal(start.approvalPolicy,'never');assert.equal(start.sandbox,'read-only');
  assert.match(turn.input[0].text,/白屏/);
  assert.deepEqual(JSON.parse(turn.input[0].text).history,[{user:'测试问题',progress:'进度 核对进度',assistant:'测试结论'}]);
  assert.doesNotMatch(JSON.stringify(start),/白屏/);
});
test('精简模式在同一轮接收场景和候选，兼容缺少场景的旧响应，手选优先',async()=>{
  for(const [scene,outputScene,expected] of [[-1,'开发与排查','开发与排查'],[-1,undefined,'自动判断'],
    [-1,'自建示例','自动判断'],[-1,['研究与论文'],'自动判断'],[4,'开发与排查','学习与理解']]){
    const {requests,ask}=mock({outputScene,turns:[row('解释实验原理','已解释')]});
    const result=await ask(compact(1,'rewrite',{scene}));
    assert.equal(result.scene,expected);
    assert.equal(result.choices[0].text,'怎么定位？');
    const turns=requests.filter(m=>m.method==='turn/start');
    assert.equal(turns.length,1);
    const schema=turns[0].params.outputSchema;
    assert.equal(schema.required.includes('scene'),scene===-1);
    if(scene===-1)assert.deepEqual(schema.properties.scene.enum,defaults.map(r=>r.name));
    else assert.ok(!Object.hasOwn(schema.properties,'scene'));
  }
});
test('有效草稿不依赖上一轮配对，空历史不凭空预测下一句',async()=>{
  for(const turns of [[],[row('密码：example-data','敏感信息')]]){
    for(const [i,mode] of [[0,'append'],[1,'rewrite']]){
      const {requests,ask}=mock({turns});
      const data=await ask(compact(i,mode));
      assert.equal(data.rounds,0);
      const payload=JSON.parse(requests.find(m=>m.method==='turn/start').params.input[0].text);
      assert.deepEqual(payload.history,[]);
      assert.ok(mode==='append'?payload.before:payload.target);
    }
    const {requests,ask}=mock({turns});
    await assert.rejects(ask(compact(2,'next')),/noHistory/);
    assert.ok(!requests.some(m=>m.method==='thread/start'));
  }
});
test('执行中或中断可续写，原任务完成或出现首轮时旧建议失效',async()=>{
  const done=row('测试','不使用这个答案');
  for(const status of ['inProgress','interrupted','failed']){
    const turns=[{...done,status},{...row('先前问题','先前结论'),id:'turn-0'}];
    const {requests,ask}=mock({turns,active:true});
    const data=await ask(compact(0,'append'));
    assert.equal(data.rounds,2);
    const start=requests.find(m=>m.method==='turn/start');
    assert.equal(start.params.threadId,tempId);
    assert.ok(!requests.some(m=>m.method==='turn/interrupt'||m.method==='thread/resume'));
    assert.deepEqual(JSON.parse(start.params.input[0].text).history,[
      {user:'先前问题',progress:'进度 核对进度',assistant:'先前结论'},
      {user:'测试',progress:'进度 核对进度',partial:true}]);
    await assert.rejects(mock({turns,after:[done]}).ask(compact(0,'append')),/stale/);
  }
  await assert.rejects(mock({turns:[],after:[done]}).ask(compact(0,'append')),/stale/);
});
test('拒绝不支持隔离的客户端、跨供应商、无效输出、意外工具调用和过期轮次',async()=>{
  for(const [opts,code] of [[{isolated:false},'unsupported'],[{threadId:examples[2].id},'unsupported'],[{provider:'other'},'provider'],
    [{served:'different'},'missingModel'],[{level:'high'},'missingModel'],[{stale:true},'stale'],[{malformed:true},'output'],[{tool:true},'unsupported']]){
    const {requests,ask}=mock(opts);
    await assert.rejects(ask(compact(2,'next')),new RegExp(code));
    if(opts.isolated===false||opts.threadId||opts.provider||opts.served||opts.level)assert.ok(!requests.some(m=>m.method==='turn/start'));
    if(opts.tool)assert.equal(requests.find(m=>m.id==='tool').error.code,-32601);
  }
});
test('取消时向临时线程派发中断，保留源线程',async()=>{
  const abort=new AbortController(),{requests,ask}=mock({abort});
  await assert.rejects(ask(compact(2,'next')),/cancel/);
  const stop=requests.find(m=>m.method==='turn/interrupt');
  assert.equal(stop.params.threadId,tempId);assert.notEqual(stop.params.threadId,examples[2].id);
  assert.equal(stop.params.turnId,'T');
});
test('精简用量按临时线程整轮归入源会话，解析失败或轮次变化也只计一次',async()=>{
  for(const opts of [{},{malformed:true},{stale:true}]){
    const receipts=[],limits=[];
    const total={inputTokens:24802,cachedInputTokens:24198,outputTokens:258,reasoningOutputTokens:42};
    const meter={record:r=>receipts.push(r),limit:r=>limits.push(r)};
    const {requests,ask}=mock({...opts,provider:'openai',source:'openai',model:'gpt-6.3-astra',meter,total});
    const req=compact(1,'rewrite');
    if(opts.stale||opts.malformed)await assert.rejects(ask(req),opts.stale?/stale/:/output/);
    else assert.equal((await ask(req)).usage.usd,0.00043138);
    assert.equal(receipts.length,1);
    assert.equal(receipts[0].id,req.id);assert.equal(receipts[0].turn,'turn-1');
    assert.equal(receipts[0].model,'gpt-6-luna');assert.equal(receipts[0].usage.reasoning,42);
    assert.equal(receipts[0].usage.usd,0.00043138);
    assert.equal(receipts[0].tier,'default');assert.equal(receipts[0].key,'compact:T');
    assert.equal(limits.length,1);assert.equal(limits[0].usedPercent,23);
    assert.deepEqual(requests.find(r=>r.method==='account/rateLimits/read').params,
      {threadId:tempId,excludeResetCreditDetails:true});
    assert.equal(requests.filter(r=>r.method==='turn/start').length,1);
  }
});
