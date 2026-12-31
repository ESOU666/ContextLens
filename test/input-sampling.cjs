'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {createDesktop}=require('../src/input/desktop.cjs');
const rules=require('../src/input/prompts.cjs');
const sampler=require('../src/input/sampler.cjs');
const {example}=require('./input-host.cjs');
const {context,generate}=require('../src/input/codex.cjs');
const {channel}=require('../src/input/channel.cjs');
const id=example.id,turn='01988888-0000-7000-a000-999999999999';
const raw=(overrides={})=>({engine:'deep',mode:'append',id,start:example.start,end:example.end,
  draft:example.text,count:0,scene:1,pair:true,hint:'保留不确定性',...overrides});
const output=JSON.stringify({choices:[{title:'分数分布',text:'可能有局部退化'}],question:''});
function desktopFixture(options={}){
  const atom={},listeners=new Set(),calls=[];
  const gate=Promise.withResolvers();
  const started=Promise.withResolvers();
  const returned={sourceTurnId:turn,text:output,inputTokens:25000,cachedInputTokens:24000,outputTokens:100};
  const thread={id,model:'gpt-6.2-sol',modelProvider:'openai',ephemeral:false,
    status:{type:'idle'},reasoningEffort:'medium',preview:'研究论文的消融实验',...options.thread};
  let read=0,n=0;
  const client={
    hostId:options.host||'local',
    addRequestLifecycleListener(callback){listeners.add(callback);return ()=>listeners.delete(callback)},
    async sendRequest(method,params,o,signal){
      calls.push({method,params,o,signal});
      if(method==='thread/read'){
        read++;
        return {thread:{...thread,...(read>1?options.end:{})}};
      }
      if(method==='thread/turns/list'){
        n++;
        const status=n>1&&options.endStatus?options.endStatus:options.status||'completed';
        return {itemsRevision:'progress-'+n,data:[{id:n>1&&options.stale?'other':turn,
          status,automationKind:options.automationKind}]};
      }
      if(method==='thread/sample/cancel')return {};
      assert.equal(method,'thread/sample');
      for(const fn of listeners){
        fn({hostId:'local',type:'started',method,clientUserMessageId:'other',id:'unrelated'});
        fn({hostId:'local',type:'started',method,clientUserMessageId:o.clientUserMessageId,id:'this-sample'});
      }
      started.resolve();
      if(options.block)await gate.promise;
      if(options.error)throw Error(options.error);
      return {...returned,...options.result};
    }
  };
  const scope={scope:{__scopeBrand:'ComposerScope'},value:{kind:'local',conversationId:options.id||id},
    get(binding,host){assert.equal(binding,atom);assert.equal(host,'local');return client}};
  const editor={parentElement:{__reactFiber$test:{memoizedState:{memoizedState:[scope,[]]}}}};
  const entry={m:{r:function factory(){
    // Module fingerprint only. Factory execution is a test failure.
    throw Error('AppServerRequestClient is missing a message dispatcher addRequestLifecycleListener sendRequest(');
  }},c:{r:{exports:{n:atom}}}};
  if(options.duplicate){entry.m.z=entry.m.r;entry.c.z=entry.c.r}
  const desktop=createDesktop(rules,sampler,async()=>entry);
  const abort=new AbortController();
  const run=(value=raw(),presets=rules.defaults)=>desktop.generate(editor,value,presets,abort.signal,()=>true);
  return {desktop,editor,run,calls,gate,started,abort,listeners,scope};
}
function imageFixture(){
  const f=desktopFixture(),rows=[];
  const root={querySelectorAll:()=>rows};
  const props={conversationId:id,shownImages:[],attachmentOrder:[]};
  const input={status:{conversationId:id},view:{shouldRenderAttachments:true,attachments:{props}}};
  const fiber=f.editor.parentElement.__reactFiber$test;
  f.editor.closest=()=>root;f.editor.isConnected=true;
  f.editor.parentElement.parentElement=root;
  fiber.return={memoizedProps:{input}};
  return {...f,root,rows,input,props,fiber};
}
const pic1='data:image/png;base64,YQ==',pic2='data:image/jpeg;base64,Yg==';
test('首条模型只认当前输入框，切换和加载中不使用旧模型或按钮名称',()=>{
  const {desktop,editor,input,fiber,root,calls}=imageFixture();
  const read=()=>desktop.selectedModel(editor);
  root.dataset={};
  input.status.conversationId=null;
  input.area={modelSlug:'gpt-6.3-astra',modeControls:{}};
  const props={activeCollaborationMode:{settings:{model:'gpt-6.2-sol'}},modeControls:{},settings:{modelSettings:{model:'gpt-6-luna'}}};
  fiber.return.return={memoizedProps:props};
  assert.equal(read(),'gpt-6.3-astra');
  for(const [obj,key] of [[input.area,'modelChangePending'],[input.area.modeControls,'isLoading'],[root.dataset,'modelPickerPending']]){
    obj[key]=obj===root.dataset?'true':true;
    assert.equal(read(),null);
    delete obj[key];
  }
  input.area.modelSlug='GPT-6.3 Astra Ultra';
  assert.equal(read(),null);
  input.area.modelSlug=null;
  assert.equal(read(),'gpt-6.2-sol');
  props.activeCollaborationMode=null;
  assert.equal(read(),'gpt-6-luna');
  props.settings.isLoadingForSubmit=true;
  assert.equal(read(),null);
  props.settings.isLoadingForSubmit=false;
  fiber.return.return.stateNode=root;
  assert.equal(read(),null);
  assert.deepEqual(calls,[]);
});
test('仅识别本地新建页、面板和待分配的本地输入框，换草稿或切远程时旧读图器失效',()=>{
  const {desktop,editor,props,input,scope,fiber,calls}=imageFixture();
  const detect=()=>desktop.firstDraft(editor);
  assert.equal(detect(),undefined);
  props.conversationId=null;
  input.status.conversationId=null;
  // Merely losing the conversation id does not identify a new composer.
  assert.equal(detect(),undefined);
  scope.value={kind:'new',entrypoint:'home'};
  scope.node={};
  input.area={executionTargetHostId:'local',composerMode:'local'};
  input.projects={isNew:true,hostId:'local'};
  props.shownImages=[{id:'a',src:pic1}];
  assert.equal(detect(),scope.node);
  const read=desktop.images(editor,null,detect());
  assert.deepEqual(read(),props.shownImages);
  assert.throws(desktop.images(editor,null),/stale/);
  for(const [obj,key,bad] of [[scope.value,'entrypoint','preview'],[scope.value,'kind','cloud'],
    [scope.value,'remoteExecutionHostId','remote'],[scope.value,'cloudOnly',true],
    [input.area,'executionTargetHostId','remote'],[input.area,'composerMode','cloud'],
    [input.projects,'hasRemoteProject',true],[input.projects,'cloudThreadPrototypeSelected',true],
    [input.status,'isResponseInProgress',true],[input.status,'conversationId',id]]){
    const good=obj[key];
    obj[key]=bad;
    assert.ok(!detect());
    assert.throws(read,/stale/);
    obj[key]=good;
  }
  const ref=fiber.memoizedState.memoizedState;
  ref[0]={...scope,value:{kind:'new',entrypoint:'panel'},node:{}};
  assert.equal(detect(),ref[0].node);
  assert.throws(read,/stale/);
  input.projects.isNew=false;
  ref[0].value={kind:'local',placement:'main',conversationId:null,clientThreadId:'client-new-thread:'+id};
  assert.equal(detect(),ref[0].node);
  ref[0].value.clientThreadId=id;
  assert.equal(detect(),undefined);
  assert.equal(calls.length,0);
});
test('只取当前草稿明示的图片，按原生顺序投影，不带预览、路径、文件名或其他上下文',async()=>{
  const {desktop,editor,props,input,calls}=imageFixture();
  const read=await desktop.images(editor,id);
  assert.deepEqual(read(),[]);
  const one={id:'a',src:pic1,uploadStatus:'idle',filename:'private',previewSrc:pic2};
  Object.defineProperty(one,'localPath',{get(){throw Error('must not read local path')}});
  props.shownImages=[one,{id:'b',src:pic2,uploadStatus:'ready'}];
  props.appshotContexts=[{imageDataUrl:pic2}];
  props.attachmentOrder=['["image","b"]','["file","ignored"]','["image","a"]'];
  const snapshot=read();
  assert.deepEqual(snapshot,[{id:'b',src:pic2},{id:'a',src:pic1}]);
  one.src=pic2;
  assert.equal(read()[1].src,pic2);
  assert.equal(snapshot[1].src,pic1);
  props.shownImages.length=0;
  assert.deepEqual(read(),[]);
  props.shownImages=[one];input.view.shouldRenderAttachments=false;
  assert.deepEqual(read(),[]);
  assert.equal(calls.length,0);
});
test('拒绝外部图片、未就绪、跨会话及远程来源，换根节点后旧读取器失效',async()=>{
  const {desktop,editor,props,scope,input}=imageFixture();
  const read=await desktop.images(editor,id);
  for(const src of ['https://example.test/a.png','file:///data/fixture.png','data:text/plain;base64,YQ==',
    'data:image/svg+xml;base64,YQ==','blob:https://example.test/123',null]){
    props.shownImages=[{id:'a',src,previewSrc:pic1}];
    assert.throws(read,/image/);
  }
  for(const uploadStatus of ['uploading','error','pending']){
    props.shownImages=[{id:'a',src:pic1,uploadStatus}];
    assert.throws(read,/image/);
  }
  props.shownImages=[{id:'a',src:pic1},{id:'a',src:pic2}];
  assert.throws(read,/image/);
  props.shownImages.pop();
  for(const [obj,key,bad] of [[input.status,'hasPendingAttachmentContent',true],
    [input.status,'conversationId',turn],[props,'conversationId',turn],
    [props,'currentLocalExecutionHostId','remote'],[props,'fileAttachmentExecutionHostId','remote'],
    [scope.value,'conversationId',turn],[scope.value,'hostId','remote'],[scope.value,'kind','cloud']]){
    const good=obj[key];
    obj[key]=bad;assert.throws(read,/image/);
    obj[key]=good;assert.deepEqual(read(),props.shownImages);
  }
  editor.closest=()=>({});
  assert.throws(read,/stale/);
});
test('同源 blob 可用，外部来源和嵌套输入框外的同会话附件不可用',async()=>{
  const origin='https://composer.invalid';
  const create=require('node:vm').runInNewContext('('+createDesktop+')',{location:{origin}});
  const {editor,props,fiber}=imageFixture(),read=await create(rules,sampler).images(editor,id);
  const src='blob:'+origin+'/test';
  props.shownImages=[{id:'a',src}];
  assert.equal(read()[0].src,src);
  props.shownImages[0].src='blob:'+origin+'.example/other';
  assert.throws(read,/image/);
  fiber.return={stateNode:{matches:()=>true},return:fiber.return};
  assert.equal(read().length,0);
});
test('备用布局仅信任同输入框的原生附件栏，能识别却无法读取的图片不静默省略',async()=>{
  const {desktop,editor,fiber,rows,root,props}=imageFixture();
  delete fiber.return;
  const read=await desktop.images(editor,id);
  assert.deepEqual(read(),[]);
  const row={closest:()=>root,querySelector:()=>({})};
  rows.push({...row,closest:()=>({})});
  assert.deepEqual(read(),[]);
  rows.push(row);
  assert.throws(read,/image/);
  row.__reactFiber$test={return:{memoizedProps:{...props,handleRemoveImage(){},
    shownImages:[{id:'x',uploadSrc:pic2}]}}};
  assert.deepEqual(read(),[{id:'x',src:pic2}]);
  row.__reactFiber$test.memoizedProps={pendingFileAttachments:[{imagePreviewSrc:pic1}]};
  assert.throws(read,/image/);
});
test('深度请求继承模型，仅在末尾追加场景规则、草稿和提示，不标记为官方免费预测',async()=>{
  const {run,calls,listeners}=desktopFixture();
  const r=await run();
  assert.deepEqual(calls.map(m=>m.method),['thread/read','thread/turns/list','thread/sample','thread/read','thread/turns/list']);
  const p=calls[2].params;
  assert.deepEqual(Object.keys(p).sort(),['disableMcp','effort','expectedTurnId','interruptOnCancel','prompt','threadId'].sort());
  assert.equal(p.effort,'high');assert.equal(p.disableMcp,true);assert.equal(p.interruptOnCancel,true);
  assert.equal(p.threadId,id);assert.equal(p.expectedTurnId,turn);
  assert.ok(p.prompt.includes(rules.defaults[1].append));
  assert.match(p.prompt,/"before":"这两组实验的平均分差不多，但我更担心的是，","after":"。先别改代码。","intent":"保留不确定性"/);
  assert.doesNotMatch(p.prompt,/"history":|composer_predictions|研究论文的消融实验/);
  assert.equal(calls[0].params.includeTurns,false);assert.equal(calls[1].params.itemsView,'notLoaded');
  assert.equal(r.model,'gpt-6.2-sol');assert.equal(r.effort,'high');assert.ok(r.overrideUncertain);
  assert.equal(r.usage.usd,0.0054);assert.equal(r.usage.cached,24000);assert.equal(r.usage.fresh,1000);
  assert.equal(listeners.size,0);
});
const running={thread:{status:{type:'active',activeFlags:[]},sessionId:'live',recencyAt:101},status:'inProgress'};
test('读图期间切轮、改模型、收到无效描述或取消时，不启动第二阶段',async()=>{
  for(const [options,reason] of [[{stale:true},/stale/],[{end:{model:'other'}},/stale/],
    [{end:{recencyAt:102}},/stale/],[{cancel:true},/cancel/],[{invalid:true},/imageRead/]]){
    const f=desktopFixture({...running,...options});
    const read=async meta=>{
      assert.equal(meta.turn,turn);
      if(options.cancel)f.abort.abort();
      return {descriptions:options.invalid?[]:['模拟截图']};
    };
    await assert.rejects(f.desktop.generate(f.editor,raw(),rules.defaults,f.abort.signal,()=>true,null,null,read),reason);
    assert.equal(f.calls.filter(c=>c.method==='thread/sample').length,0);
    assert.ok(!f.calls.some(c=>c.method==='turn/interrupt'));
  }
});
test('执行中三种写法按本轮快照生成，允许同一轮继续输出，回填前只复查状态',async()=>{
  const inputs=[raw(),raw({mode:'next',draft:'',start:0,end:0}),raw({mode:'rewrite',draft:'改写此处',start:0,end:2})];
  for(const input of inputs){
    const f=desktopFixture({...running,end:{updatedAt:150,status:{type:'active',activeFlags:['waitingOnUserInput']}}});
    const result=await f.run(input);
    const req=f.calls.find(x=>x.method==='thread/sample').params;
    assert.equal(req.allowInProgressTurn,true);
    assert.equal(req.expectedTurnId,turn);assert.equal(req.effort,'high');assert.ok(!Object.hasOwn(req,'model'));
    for(const word of ['公开推理摘要','进度说明','工具结果','aborted',rules.defaults[1][input.mode]])
      assert.ok(req.prompt.includes(word),word);
    assert.doesNotMatch(req.prompt,/"history":|progress-\d|研究论文的消融实验/);
    if(input.mode==='next')assert.match(req.prompt,/Steer/);
    assert.equal(result.snapshot.turn,turn);
    await f.desktop.confirm(f.editor,id,result.snapshot,f.abort.signal,()=>true);
    assert.equal(f.calls.filter(x=>x.method==='thread/sample').length,1);
    assert.deepEqual(f.calls.slice(-2).map(x=>x.method),['thread/read','thread/turns/list']);
    assert.ok(f.calls.every(x=>x.method==='thread/read'?x.params.includeTurns===false:
      x.method==='thread/turns/list'?x.params.limit===1&&x.params.itemsView==='notLoaded':x.method==='thread/sample'));
  }
});
test('运行状态仅取自宿主，精简不走执行中采样，切轮、终止、换会话或另发指令均失效',async()=>{
  const inactive=desktopFixture();
  const idle=await inactive.run(raw({running:true,allowInProgressTurn:true}));
  assert.equal(idle.snapshot,undefined);
  assert.equal(inactive.calls[2].params.allowInProgressTurn,undefined);
  assert.doesNotMatch(inactive.calls[2].params.prompt,/原任务仍在执行/);
  const f=desktopFixture(running);
  let stale=false,off;
  const source=await f.desktop.model(f.editor,id,f.abort.signal,()=>true,watch=>{off=watch(()=>{stale=true})});
  assert.equal(source.provider,'openai');
  for(const listener of f.listeners)listener({type:'started',hostId:'local',method:'turn/steer',params:{threadId:id}});
  assert.ok(stale);
  off();assert.equal(f.listeners.size,0);
  assert.deepEqual(f.calls.map(c=>c.method),['thread/read']);
  for(const opt of [{stale:true},{end:{status:{type:'idle'}},endStatus:'completed'},
    {end:{sessionId:'new'}},{end:{model:'another'}},{end:{recencyAt:105}},{endStatus:'failed'},
    {endStatus:'interrupted'},{endStatus:'completed'},{error:'sample source must be idle'}]){
    const current=desktopFixture({...running,...opt});
    await assert.rejects(current.run(),/stale|context|active/);
    assert.equal(current.calls.filter(x=>x.method==='thread/sample').length,1);
    assert.equal(current.listeners.size,0);
  }
});
test('选区重写与深度预测保留草稿边界，旧响应不根据会话预览推断场景',async()=>{
  const f=desktopFixture();
  const before='我在写实验分析。',target='这个结果看着怪怪的，我说不清。怎么判断？';
  await f.run(raw({mode:'rewrite',draft:before+target+'请用中文回答。',start:before.length,end:before.length+target.length}));
  assert.match(f.calls[2].params.prompt,/"before":"我在写实验分析。","after":"请用中文回答。","target":"这个结果看着怪怪的，我说不清。怎么判断？"/);
  const g=desktopFixture();
  const next=await g.run(raw({mode:'next',start:0,end:0,draft:'我想',scene:-1}));
  assert.equal(next.scene,'自动判断');
  assert.equal(next.choices.length,1);
  assert.match(g.calls[2].params.prompt,/"draft":"我想"/);
  assert.throws(()=>rules.validate(raw({count:3})),/context/);
  assert.throws(()=>rules.validate(raw({engine:'compact'})),/context/);
  assert.throws(()=>rules.validate(raw({engine:'draft'})),/format/);
  assert.throws(()=>rules.validate(raw({engine:'invalid'})),/format/);
  assert.throws(()=>rules.validate(raw({engine:'deep',id:null})),/context/);
});
test('深度模式一次采样完成话题切换和续写，执行中也只接受内置场景名称',async()=>{
  const presets=rules.scenes([...rules.defaults,{...rules.defaults[0],name:'自建示例',append:'custom_only'}]);
  const draft='导师问我实验的进展，帮我回封邮件，';
  const reply='语气自然些。';
  for(const [scene,reported,expected] of [[-1,'写作与沟通','写作与沟通'],[-1,'自建示例','自动判断'],
    [-1,5,'自动判断'],[presets.length-1,'写作与沟通','自建示例']]){
    const text=JSON.stringify({scene:reported,choices:[{title:'语气',text:reply}],question:''});
    const f=desktopFixture({...running,result:{text}});
    const data=await f.run(raw({draft,start:draft.length,end:draft.length,hint:'只补一句',scene}),presets);
    assert.equal(data.scene,expected);
    assert.equal(data.choices[0].text,reply);
    assert.equal(data.snapshot.turn,turn);
    const samples=f.calls.filter(m=>m.method==='thread/sample');
    assert.equal(samples.length,1);
    const {prompt,allowInProgressTurn}=samples[0].params;
    assert.equal(allowInProgressTurn,true);
    assert.doesNotMatch(prompt,/研究论文的消融实验/);
    assert.ok(prompt.includes(draft)&&prompt.includes('只补一句'));
    assert.equal(prompt.includes('custom_only'),scene!==-1);
    if(scene===-1){
      assert.match(prompt,/scene/);
      for(const row of rules.defaults)assert.ok(prompt.includes(row.name));
    }
  }
});
test('不兼容、非本机、状态不同步或选错输入框均不发送采样',async()=>{
  for(const [opts,reason] of [[{duplicate:true},'desktop'],[{id:turn},'desktop'],[{host:'remote'},'desktop'],
    [{thread:{ephemeral:true}},'context'],[{thread:{model:null}},'missingModel'],
    [{thread:{status:{type:'notLoaded'}}},'unloaded'],[{thread:{status:{type:'active'}}},'stale'],
    [{status:'inProgress'},'stale'],[{status:'failed'},'context'],[{...running,automationKind:'scheduled'},'context']]){
    const f=desktopFixture(opts);
    await assert.rejects(f.run(),new RegExp(reason));
    assert.ok(!f.calls.some(m=>m.method==='thread/sample'));
  }
  const f=desktopFixture();
  await assert.rejects(f.run(raw({draft:'password=not-a-real-password',start:2,end:2})),/sensitive/);
  assert.equal(f.calls.length,0);
});
test('换轮、换模型、错误响应都不回填，不悄悄降级或重试',async()=>{
  for(const [opts,reason] of [[{stale:true},'stale'],[{end:{model:'other'}},'stale'],
    [{result:{sourceTurnId:'unknown'}},'stale'],[{error:'thread/sample requires a loaded source'},'unloaded'],
    [{error:'sample source changed'},'stale'],[{error:'sample timed out'},'timeout']]){
    const f=desktopFixture(opts);
    await assert.rejects(f.run(),new RegExp(reason));
    assert.equal(f.calls.filter(x=>x.method==='thread/sample').length,1);
    assert.equal(f.listeners.size,0);
  }
  const r=await desktopFixture({result:{text:null}}).run();
  assert.ok(r.invalid&&r.usage.input===25000&&!r.choices.length);
});
test('仅取消本次采样的 RPC ID，不向母会话发中断指令',async()=>{
  const f=desktopFixture({...running,block:true});
  const task=f.run();
  await f.started.promise;
  f.abort.abort();f.gate.resolve();
  await assert.rejects(task,/cancel/);
  assert.deepEqual(f.calls.filter(x=>x.method==='thread/sample/cancel').map(x=>x.params),[{requestId:'this-sample'}]);
  assert.ok(f.calls[2].signal.aborted);assert.ok(!f.calls.some(m=>m.method==='turn/interrupt'));
  assert.equal(f.listeners.size,0);
});
test('进度刷新可重建相同客户端的输入框作用域，换客户端仍拒绝旧结果',async()=>{
  for(const changed of [false,true]){
    const f=desktopFixture({...running,block:true});
    const pending=f.run();
    await f.started.promise;
    const ref=f.editor.parentElement.__reactFiber$test.memoizedState.memoizedState;
    ref[0]={...f.scope,get:changed?()=>({hostId:'local'}):f.scope.get};
    f.gate.resolve();
    if(changed)await assert.rejects(pending,/stale/);
    else assert.equal((await pending).choices.length,1);
    assert.equal(f.listeners.size,0);
  }
});
test('使用用量圆环的美元价目表和速度倍率，缺少计费数据保留未知值',()=>{
  const u={inputTokens:24802,outputTokens:258,cachedInputTokens:24198};
  assert.equal(sampler.usage(u,'gpt-6.3-astra').usd,0.01086365);
  assert.equal(sampler.usage(u,'gpt-6.3-astra-high','fast').usd,0.0217273);
  assert.equal(sampler.usage(u,'gpt-6.3-astra','other').usd,null);
  assert.equal(sampler.usage(u,'unknown').usd,null);
  assert.equal(sampler.usage({...u,outputTokens:null},'gpt-6.3-astra').usd,null);
  for(const cachedInputTokens of [null,undefined,-1,1.2,55000]){
    const data=sampler.usage({...u,cachedInputTokens},'gpt-6.3-astra');
    assert.equal(data.usd,null);assert.equal(data.cached,null);assert.equal(data.fresh,null);
  }
});
test('精简模式忽略主会话的模型选择，保留供应商约束',async()=>{
  const cli={call:async method=>method==='thread/read'?{thread:{id,modelProvider:'openai',model:'old'}}:
    {data:[{id:turn,status:'completed',items:[{type:'userMessage',content:[{type:'text',text:'问'}]},
      {type:'agentMessage',phase:'final_answer',text:'答'}]}]}};
  const req=raw({engine:'compact',count:16});
  const result=await context(cli,req,{model:'live-model',provider:'openai'});
  assert.equal(result.model,'gpt-6-luna');
  await assert.rejects(context(cli,req,{model:'other',provider:'different'}),/provider/);
  await assert.rejects(context(cli,raw()),/context/);
  const f=desktopFixture();
  assert.equal((await f.desktop.model(f.editor,id,f.abort.signal,()=>true)).model,'gpt-6.2-sol');
  await assert.rejects(generate(raw(),rules.defaults,f.abort.signal),/unloaded/);
});
test('精简模式跨页跳过中断的旧轮次，拒绝重复轮次',async()=>{
  const row=n=>({id:'test-'+n,status:'completed',items:[
    {type:'userMessage',content:[{type:'text',text:'问'+n}]},
    {type:'agentMessage',phase:'final_answer',text:'答'+n}]});
  const pages=[];
  const cli={call:async(method,p)=>{
    if(method==='thread/read')return {thread:{id,modelProvider:'openai'}};
    assert.equal(p.itemsView,'full');assert.equal(p.deferImages,true);
    if(!p.cursor)return {data:[row(8),row(7)],nextCursor:'B'};
    assert.equal(p.cursor,'B');
    return {data:pages.shift()};
  }};
  pages.push([row(6),{...row(5),status:'interrupted'},row(4)],[row(7)]);
  assert.deepEqual((await context(cli,{id,count:32})).rows.map(r=>r.user),['问4','问6','问7','问8']);
  await assert.rejects(context(cli,{id,count:8}),/stale/);
});
test('正式版面板脚本可解析，只装配两种上下文',()=>{
  const live=channel()().script;
  assert.match(live,/thread\/sample\/cancel/);
  assert.doesNotThrow(()=>new Function(live));
  assert.doesNotMatch(live,/纯草稿|nextEngine|示例 1 轮/);
});
