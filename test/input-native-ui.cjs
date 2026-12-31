'use strict';
// Exercise the production desktop renderer in a disposable local document.
// Supply a synthetic loaded module and a mock AppServerRequestClient only.
// No live chats, persistent preferences, or actual inference in this test.
const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {launch,example}=require('./input-host.cjs');
const {channel}=require('../src/input/channel.cjs');
const {Logs}=require('../src/usage.cjs');
const {DatabaseSync}=require('node:sqlite');
const {createDesktop}=require('../src/input/desktop.cjs');
const {defaults}=require('../src/input/prompts.cjs');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lens-native-ui-'));
function seed(){
  const id=example.id,turn_id='01988888-0000-7000-a000-999999999999';
  const file=path.join(dir,'sessions','rollout-seed-'+id+'.jsonl');
  const db=new DatabaseSync(path.join(dir,'state_5.sqlite'));
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,updated_at INTEGER)');
  db.prepare('INSERT INTO threads VALUES(?,?,?)').run(id,file,Math.floor(Date.now()/1000));
  db.close();
  fs.mkdirSync(path.dirname(file));
  const stamp=new Date(Date.now()-10000).toISOString();
  const row=(type,payload)=>JSON.stringify({timestamp:stamp,type,payload})+'\n';
  const usage={input_tokens:1000,cached_input_tokens:0,output_tokens:0,reasoning_output_tokens:0};
  fs.writeFileSync(file,row('event_msg',{type:'task_started',turn_id,model_context_window:50000})+
    row('token_usage_record',{thread_id:id,turn_id,model:'gpt-6.2-sol',response_id:'seed',
      usage,turn_token_usage:usage,thread_token_usage:usage})+
    row('event_msg',{type:'token_count',rate_limits:{primary:{used_percent:36,window_minutes:180}}}));
  return new Logs(dir);
}
const logs=seed();
const isolated=[],described=[];
let pendingDescription,pendingFirst;
async function describe(value,signal){
  described.push(value);
  if(pendingDescription){
    pendingDescription.signal=signal;
    await pendingDescription.promise; // Simulate a late reply, even after cancellation.
  }
  return {descriptions:value.images.map((_,i)=>'合成图说明'+(i+1)),
    usage:{input:120,cached:10,fresh:110,output:45,usd:0.0002},model:'gpt-6-luna'};
}
const factory=channel({directory:dir,logs,describe,run:async (value,rows,signal)=>{
  isolated.push(value);
  if(value.first){
    if(pendingFirst){
      pendingFirst.signal=signal;
      await pendingFirst.promise;
    }
    const deep=value.engine==='deep';
    return {model:deep?value.selectedModel:'gpt-6-luna',effort:deep?'high':'max',engine:value.engine,scene:'开发与排查',
      choices:[{title:'续写',text:'检查哪些地方'}],question:'',elapsed:1,rounds:0,
      ...(deep&&value.images?{visionUsage:{input:120,cached:10,fresh:110,output:45,usd:0.0002}}:{}),
      usage:{input:2000,cached:0,fresh:2000,output:20,usd:0.00021}};
  }
  return {model:'gpt-6-luna',effort:'max',engine:value.engine,choices:[],question:'还需要补充什么？',
    elapsed:1,rounds:Math.min(12,value.count)};
}});
function makeInput(){
  const s=factory();
  const wrapped='((r,s)=>('+createDesktop+')(r,s,()=>window.fixture.runtime))';
  assert.ok(s.script.includes(createDesktop.toString()));
  s.script=s.script.replace(createDesktop.toString(),()=>wrapped);
  return s;
}
function fixture(){
  const card=document.querySelector('.entry'),editor=card.querySelector('textarea');
  // Native actions can be wrapped separately within the same toolbar.
  const bar=card.querySelector('.bar');
  const make=(key,text)=>{
    const wrap=document.createElement('span'),button=document.createElement('button');
    button.dataset.composerNavigationTarget=key;button.textContent=text;
    button.addEventListener('click',()=>window.fixture.native.push(key));
    wrap.style.display='inline-flex';wrap.append(button);
    return wrap;
  };
  const add=make('add-context','＋'),access=make('permissions','访问权限');
  bar.style.cssText='display:flex;gap:6px;align-items:center;flex-wrap:nowrap;white-space:nowrap';
  bar.replaceChildren(add,access,make('reasoning','模型'),make('send','发送'));
  const order=()=>Array.from(bar.querySelectorAll('[data-composer-navigation-target],[data-context-lens-input]'),
    el=>el.dataset.composerNavigationTarget||'pen');
  const id=card.dataset.conversationId,last='01988888-0000-7000-a000-999999999999';
  const atom={},listeners=new Set(),calls=[];
  const client={hostId:'local',addRequestLifecycleListener(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    async sendRequest(method,params,options,signal){
      calls.push({method,params});
      if(method==='thread/read'&&window.fixture.pauseCheck)
        await new Promise(resolve=>window.fixture.releaseCheck=resolve);
      if(method==='thread/read')return {thread:{id,model:window.fixture.model,modelProvider:'openai',reasoningEffort:'high',
        status:{type:window.fixture.active?'active':'idle'},ephemeral:false,preview:'论文讨论'}};
      if(method==='thread/turns/list')return {data:[{id:last,status:window.fixture.active?'inProgress':'completed'}]};
      if(method==='thread/sample/cancel')return {};
      if(method==='account/rateLimits/read')return {rateLimits:{limitId:'codex',
        primary:{usedPercent:53.7,resetsAt:Math.floor(Date.now()/1000)+3600}}};
      if(method!=='thread/sample')throw Error('unexpected method');
      for(const f of listeners)f({type:'started',hostId:'local',method,clientUserMessageId:options.clientUserMessageId,id:94});
      if(window.fixture.hold)await new Promise((_,reject)=>signal.addEventListener('abort',()=>reject(Error('cancel')),{once:true}));
      if(window.fixture.changeModel)window.fixture.model='gpt-6.3-astra';
      return {sourceTurnId:last,responseId:'sample_'+calls.length,inputTokens:18120,cachedInputTokens:17500,outputTokens:91,
        text:JSON.stringify({choices:[{title:'测试',text:window.fixture.reply||'会不会只是分布变了'}],question:''})};
    }
  };
  const scope={scope:{__scopeBrand:'ComposerScope'},value:{kind:'local',conversationId:id},
    get:(ref,host)=>ref===atom&&host==='local'?client:null};
  editor.__reactFiber$fixture={memoizedProps:{},return:{memoizedState:{memoizedState:[scope,[]]}}};
  const runtime={c:{x:{exports:{a:atom}}},m:{x:function app(){
    throw Error('AppServerRequestClient is missing a message dispatcher; addRequestLifecycleListener; sendRequest(');
  }}};
  function steer(threadId=id){
    for(const listener of listeners)listener({type:'started',hostId:'local',method:'turn/steer',params:{threadId}});
  }
  window.fixture={client,calls,runtime,hold:false,model:'gpt-6.2-sol',native:[],add,access,bar,card,order,steer,listeners,scope};
}
async function checkToolbar(js,click,until,pick){
  const order=['add-context','pen','permissions','reasoning','send'];
  const pen='document.querySelector("[data-context-lens-input]")';
  const panel='document.getElementById("context-lens-input-panel")';
  async function update(command,shown){
    await js(command+';true');
    await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))');
    assert.equal(await js('document.querySelectorAll("[data-context-lens-input]").length'),shown?1:0,command);
    if(shown)assert.deepEqual(await js('fixture.order()'),order,command);
  }
  await update('fixture.add.hidden=true',false);
  await update('fixture.add.hidden=false',true);
  await update('fixture.access.style.display="none"',false);
  await update('fixture.access.style.display="inline-flex"',true);
  await update('fixture.bar.prepend(fixture.access)',false);
  await update('fixture.bar.prepend(fixture.add)',true);
  await update('fixture.bar.style.width="50px"',false);
  await update('fixture.bar.style.width=""',true);
  await update('fixture.add.remove()',false);
  await update('fixture.bar.prepend(fixture.add)',true);
  await update(pen+'.remove()',true);
  await update('fixture.card.removeAttribute("data-codex-composer-root")',false);
  await update('fixture.card.setAttribute("data-codex-composer-root","")',true);
  const calls=await js('fixture.calls.length');
  const bounds=()=>js('fixture.card.getBoundingClientRect().toJSON()');
  const before=await bounds();
  await click('anchor');
  await until(pick('.generate')+'?.disabled===false');
  assert.deepEqual(await bounds(),before);
  assert.ok(await js(panel+'.getBoundingClientRect().bottom<=fixture.card.getBoundingClientRect().top'));
  await js('('+pick('.hint')+').value="保留我写的限制";true');
  await update(pen+'.remove()',true);
  assert.equal(await js(pick('.hint')+'?.value'),'保留我写的限制');
  assert.equal(await js(pen+'.getAttribute("aria-expanded")'),'true');
  await update('fixture.add.replaceWith(fixture.add=fixture.add.cloneNode(true))',true);
  assert.equal(await js(pick('.hint')+'?.value'),'保留我写的限制');
  await update('editor.dispatchEvent(new CompositionEvent("compositionstart",{bubbles:true}));'+
    'editor.dispatchEvent(new CompositionEvent("compositionend",{bubbles:true}));'+pen+'.remove()',true);
  assert.equal(await js(pick('.hint')+'?.value'),'保留我写的限制');
  assert.equal(await js(pick('.generate')+'?.disabled'),false);
  await update('fixture.access.remove()',false);
  assert.ok(!await js('!!'+panel));
  await update('fixture.add.after(fixture.access)',true);
  await update('delete fixture.card.dataset.conversationId',true);
  await click('anchor');
  await until(pick('.model')+'?.innerText==="未关联会话"');
  assert.equal(await js(pick('.generate')+'.disabled'),true);
  assert.equal(await js('fixture.calls.length'),calls);
  assert.deepEqual(await js('fixture.native'),[]);
  await click('.close');
  await update('fixture.card.dataset.conversationId='+JSON.stringify(example.id),true);
  console.log('画笔位置、嵌套按钮、隐藏、换序、空间不足、撤挂、未识别的会话和原布局检查通过。');
}
async function checkFirstDraft(js,click,until,pick){
  const count=isolated.length,descriptions=described.length,calls=await js('fixture.calls.length');
  await click('.close');
  await js(`delete fixture.card.dataset.conversationId;
    fixture.card.dataset.composerPlacement='home';
    fixture.fiber=editor.__reactFiber$fixture;
    fixture.first={...fixture.scope,value:{kind:'new',entrypoint:'home',homeDraftKey:'fixture-a'}};
    fixture.fiber.return.memoizedState.memoizedState=[fixture.first,[]];
    fixture.fiber.memoizedProps.input={area:{executionTargetHostId:'local',composerMode:'local',modelSlug:'gpt-6.3-astra'},
      projects:{isNew:true,hostId:'local'},status:{conversationId:null},view:{attachments:null}};
    fixture.selectModel=model=>{
      fixture.fiber.memoizedProps.input.area.modelSlug=model;
      fixture.bar.querySelector('[data-composer-navigation-target="reasoning"]').textContent=model?'Sol':'模型';
    };
    editor.value='';editor.focus();true`);
  const ready=()=>until(pick('.generate')+'?.disabled===false');
  const model=pick('.model')+'?.textContent';
  await click('anchor');
  await until(model+'==="gpt-6.3-astra · 高推理"');
  assert.equal(await js(pick('.engines')+'.hidden'),false);
  assert.equal(await js(pick('[data-engine][aria-pressed=true]')+'.dataset.engine'),'deep');
  assert.ok(await js(pick('.range')+'.hidden'));
  assert.ok(await js(pick('.generate')+'.disabled'));
  const before='我想知道这种情况要',after='，先别改代码。';
  await js('editor.value='+JSON.stringify(before+after)+';editor.focus();editor.setSelectionRange('+
    before.length+','+before.length+');editor.dispatchEvent(new Event("input",{bubbles:true}));true');
  await ready();
  assert.equal(await js(pick('[data-mode][aria-pressed=true]')+'.dataset.mode'),'append');
  await js('('+pick('.hint')+').value="保留疑问"');
  assert.equal(isolated.length,count);
  await wait(480);
  await click('.generate');await until('!!'+pick('.take'));
  assert.deepEqual(isolated.at(-1),{id:null,first:true,mode:'append',draft:before+after,
    start:before.length,end:before.length,count:0,engine:'deep',selectedModel:'gpt-6.3-astra',scene:-1,hint:'保留疑问',pair:false});
  assert.doesNotMatch(await js(pick('.meta')+'.textContent'),/0 轮/);
  assert.equal(await js(pick('.usd')+'.textContent'),'$0.0002');
  await click('.take');await until(pick('.undo')+'?.hidden===false');
  assert.equal(await js('editor.value'),before+'检查哪些地方'+after);
  await click('.undo');
  assert.equal(await js('editor.value'),before+after);
  pendingFirst=Promise.withResolvers();
  try{
    await wait(480);await click('.generate');
    for(let i=0;i<100&&!pendingFirst.signal;i++)await wait(20);
    assert.ok(pendingFirst.signal);
    assert.equal(isolated.at(-1).selectedModel,'gpt-6.3-astra');
    await js('fixture.selectModel("gpt-6.2-sol")');
    await until(model+'==="gpt-6.2-sol · 高推理"');
    for(let i=0;i<100&&!pendingFirst.signal.aborted;i++)await wait(20);
    assert.ok(pendingFirst.signal.aborted);
  }finally{pendingFirst.resolve();pendingFirst=null}
  await wait(100);
  assert.equal(await js('!!'+pick('.take')),false);
  assert.equal(await js('editor.value'),before+after);
  assert.equal(isolated.length,count+2);
  await js('editor.value="";editor.dispatchEvent(new Event("input",{bubbles:true}))');
  await js('('+imageFixture+')()');
  await until(model+'==="Luna Max → gpt-6.2-sol · 高推理"');
  await ready();await wait(480);
  await click('.generate');await until('!!'+pick('.take'));
  assert.equal(isolated.at(-1).engine,'deep');
  assert.equal(isolated.at(-1).selectedModel,'gpt-6.2-sol');
  assert.equal(isolated.at(-1).images.length,2);
  assert.equal(await js(pick('.usd')+'.textContent'),'$0.0004');
  await js('fixture.selectModel(null)');
  await until('!'+pick('.take')+'&&'+pick('.generate')+'.disabled===true');
  await click('[data-engine=compact]');
  await until(model+'==="GPT-6-Luna · Max 推理"');
  assert.ok(await js(pick('.range')+'.hidden'));
  await ready();
  await wait(480);
  await click('.generate');await until('!!'+pick('.take'));
  assert.equal(isolated.at(-1).engine,'compact');
  assert.equal(isolated.at(-1).selectedModel,undefined);
  assert.equal(isolated.at(-1).mode,'next');
  assert.equal(isolated.at(-1).images.length,2);
  assert.equal(await js(pick('.usd')+'.textContent'),'$0.0002');
  assert.doesNotMatch(await js(pick('.meta')+'.textContent'),/0 轮/);
  assert.equal(described.length,descriptions);
  await js('fixture.clearPhotos();choose()');
  await ready();await click('[data-mode=rewrite]');
  pendingFirst=Promise.withResolvers();
  try{
    await wait(480);await click('.generate');
    for(let i=0;i<100&&!pendingFirst.signal;i++)await wait(20);
    assert.ok(pendingFirst.signal);
    assert.equal(isolated.at(-1).mode,'rewrite');
    // Same page, root and editor, but Codex has assigned a real thread.
    await js('delete fixture.fiber.memoizedProps.input;fixture.fiber.return.memoizedState.memoizedState=[fixture.scope,[]];fixture.card.dataset.conversationId='+JSON.stringify(example.id));
    await until('!'+pick('section'));
    for(let i=0;i<100&&!pendingFirst.signal.aborted;i++)await wait(20);
    assert.ok(pendingFirst.signal.aborted);
  }finally{pendingFirst.resolve();pendingFirst=null}
  await js('fixture.card.dataset.composerPlacement="thread";true');
  await click('anchor');await ready();
  assert.equal(await js(pick('.model')+'.textContent'),'会话模型 · 高推理');
  assert.equal(await js('!!'+pick('.take')),false);
  assert.equal(await js('editor.value'),example.text);
  assert.equal(await js('fixture.calls.length'),calls);
  assert.equal(isolated.length,count+5);
  assert.deepEqual(await js('fixture.native'),[]);
  console.log('首条默认所选模型高推理、切模型取消、精简 Luna Max、多图、原位回填与撤销、切会话丢弃旧回复通过。');
}
function imageFixture(){
  const {card,client}=fixture,id=card.dataset.conversationId;
  client.hostId='local';fixture.hold=false;fixture.active=false;
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
  canvas.width=48;canvas.height=32;
  function solid(color){
    ctx.fillStyle=color;ctx.fillRect(0,0,48,32);
    return canvas.toDataURL('image/png');
  }
  const blue=solid('blue'),green=solid('green');
  // A mostly red, incompressible image forces a multi-chunk bridge frame.
  canvas.width=480;canvas.height=360;
  const pixels=ctx.createImageData(canvas.width,canvas.height);
  let seed=314159;
  for(let i=0;i<pixels.data.length;i+=4){
    seed=(Math.imul(seed,1664525)+1013904223)>>>0;
    pixels.data.set([240+(seed>>>28),seed>>>16&15,seed>>>8&15,255],i);
  }
  ctx.putImageData(pixels,0,0);
  const red=canvas.toDataURL('image/png');
  const row=document.createElement('div');
  row.setAttribute('data-composer-attachments-row','');
  card.prepend(row);
  // A different composer has an image too. It must never enter this request.
  const other=document.createElement('div'),foreign=row.cloneNode();
  other.setAttribute('data-codex-composer-root','');
  other.dataset.conversationId='01988888-0000-7000-a000-000000000001';
  foreign.append(new Image());foreign.firstChild.src=green;
  other.append(foreign);document.body.append(other);
  const props=editor.__reactFiber$fixture.memoizedProps,previous=props.input;
  fixture.setPhotos=sources=>{
    const shownImages=sources.map((src,i)=>({id:'img-'+i,src,uploadStatus:'idle',
      filename:'fixture-name.png',localPath:'fixture-local-path'}));
    props.input={...previous,status:{conversationId:id??null},view:{shouldRenderAttachments:!!shownImages.length,
      attachments:{props:{conversationId:id,shownImages,handleRemoveImage(){}}}}};
    row.replaceChildren(...sources.map(src=>Object.assign(new Image(32,24),{src})));
  };
  fixture.setPhotos([red,blue]);
  fixture.swapPhotos=()=>fixture.setPhotos([blue,red]);
  fixture.clearPhotos=()=>{
    if(previous)props.input=previous;else delete props.input;
    row.remove();other.remove();
    delete fixture.setPhotos;delete fixture.swapPhotos;delete fixture.clearPhotos;
  };
}
async function imageColors(sources){
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
  canvas.width=canvas.height=1;
  return Promise.all(sources.map(async src=>{
    const [head,body]=src.split(',');
    const pixels=Uint8Array.from(atob(body),c=>c.charCodeAt(0));
    const bitmap=await createImageBitmap(new Blob([pixels],{type:head.slice(5,-7)}));
    ctx.drawImage(bitmap,0,0,1,1);bitmap.close();
    const [r,g,b]=ctx.getImageData(0,0,1,1).data;
    return r>220&&b<30&&g<30?'red':b>220&&r<30&&g<30?'blue':'other';
  }));
}
async function checkImages(js,click,until,pick){
  const before=isolated.length,original=await js('editor.value');
  const label=pick('.generate')+'?.textContent',question=pick('.question');
  const model=pick('.model')+'?.textContent';
  const ready=()=>until(label+'==="生成建议"&&'+pick('.generate')+'.disabled===false');
  const samples=()=>js('fixture.calls.filter(c=>c.method==="thread/sample").length');
  const countBefore=await samples();
  await js('('+imageFixture+')()');
  await until(model+'.startsWith("Luna Max → ")');
  await ready();
  assert.equal(described.length,0);
  await wait(480); // The real bridge rate-limits consecutive generations.
  await click('.generate');await until('!!'+pick('.take'));
  assert.equal(await js(label),'再写一版');
  assert.equal(described.length,1);
  assert.deepEqual(Object.keys(described[0]).sort(),['id','images','provider','turn']);
  assert.equal(described[0].id,example.id);
  assert.equal(described[0].provider,'openai');
  assert.ok(described[0].images[0].length>170000);
  assert.ok(!JSON.stringify(described[0]).includes(original));
  assert.doesNotMatch(JSON.stringify(described[0]),/fixture-name|fixture-local-path/);
  assert.deepEqual(await js('('+imageColors+')('+JSON.stringify(described[0].images)+')'),['red','blue']);
  assert.equal(await samples(),countBefore+1);
  const sample=await js('fixture.calls.filter(c=>c.method==="thread/sample").at(-1).params');
  assert.equal(sample.expectedTurnId,described[0].turn);
  assert.ok(sample.prompt.includes(original));
  assert.match(sample.prompt,/合成图说明1[\s\S]*合成图说明2/);
  assert.doesNotMatch(JSON.stringify(sample),/data:image|fixture-name|fixture-local-path/);
  assert.equal(Object.hasOwn(sample,'images'),false);
  await until(pick('.usage')+'?.textContent.includes("18,240")');
  await until(pick('.usd')+'?.textContent==="$0.0041"');
  await click('.take');await until(pick('.undo')+'?.hidden===false');
  await ready();
  assert.equal(await js('editor.value'),original+'会不会只是分布变了');
  await click('.undo');await ready();
  assert.equal(await js('editor.value'),original);
  await click('[data-engine=compact]');
  await ready();
  assert.equal(isolated.length,before);
  async function predict(mode,order){
    const count=isolated.length;
    await click('.generate');await until('!!'+question);
    assert.equal(await js(label),'再写一版');
    assert.equal(isolated.length,count+1);
    const value=isolated.at(-1);
    assert.equal(value.mode,mode);
    assert.equal(value.draft,mode==='next'?'':original);
    assert.doesNotMatch(JSON.stringify(value),/fixture-name|fixture-local-path/);
    assert.equal(value.images.length,order.length);
    for(const url of value.images)assert.match(url,/^data:image\/(png|jpeg|webp);base64,/);
    assert.deepEqual(await js('('+imageColors+')('+JSON.stringify(value.images)+')'),order);
  }
  await wait(480);
  await predict('append',['red','blue']);
  await js('fixture.swapPhotos()'); // Both ids are unchanged, only the pixels differ.
  await until('!'+question);
  assert.equal(await js('editor.value'),original);
  await js('editor.value="";editor.dispatchEvent(new Event("input",{bubbles:true}))');
  await until(pick('[data-mode=next]')+'.getAttribute("aria-pressed")==="true"');
  await wait(480);
  assert.equal(isolated.length,before+1);
  await predict('next',['blue','red']);
  await js('fixture.setPhotos([])');
  await until('!'+question);
  await ready();
  assert.equal(isolated.length,before+2);
  assert.equal(described.length,1); // Compact must not run a separate vision pass.
  assert.deepEqual(await js('fixture.native'),[]);
  await click('[data-engine=deep]');
  await js('fixture.swapPhotos();editor.value='+JSON.stringify(original)+';editor.dispatchEvent(new Event("input",{bubbles:true}))');
  await until(model+'.startsWith("Luna Max → ")');
  await ready();await wait(480);
  pendingDescription=Promise.withResolvers();
  try{
    await click('.generate');
    for(let i=0;i<100&&!pendingDescription.signal;i++)await wait(20);
    assert.ok(pendingDescription.signal);
    assert.equal(described.length,2);
    assert.equal(await js(label),'取消生成');
    await js('fixture.setPhotos([])');
    await ready();
    assert.ok(!(await js(model)).startsWith('Luna Max → '));
    for(let i=0;i<100&&!pendingDescription.signal.aborted;i++)await wait(20);
    assert.equal(pendingDescription.signal.aborted,true);
  }finally{
    pendingDescription.resolve();pendingDescription=null;
  }
  await wait(100);
  assert.equal(await samples(),countBefore+1);
  assert.equal(await js('!!'+pick('.take')),false);
  assert.equal(await js('editor.value'),original);
  await js('fixture.clearPhotos()');
  console.log('深度两阶段看图、合并计量、读图取消、精简单次看图、图片顺序、仅图预测和换图失效通过。');
}
let child,ok=false,attempt=0;
function start(){
  attempt++;let connected=false;
  child=launch({makeInput,logs,ready:async({send,sid})=>{
    connected=true;
    const call=(method,params)=>new Promise(resolve=>send(method,params,sid,resolve));
    async function js(expression){
      const r=await call('Runtime.evaluate',{expression,awaitPromise:true,returnByValue:true});
      if(r?.exceptionDetails)throw Error(r.exceptionDetails.exception?.description);
      return r?.result?.value;
    }
    const pick=q=>'document.querySelector("#context-lens-input-panel")?.shadowRoot.querySelector('+JSON.stringify(q)+')';
    const text=()=>js(pick('section')+'?.innerText');
    async function until(q){
      const until=Date.now()+4000;
      while(Date.now()<until){if(await js(q))return;await wait(40)}
      assert.fail(q+' '+await text());
    }
    async function click(q){
      const n=q==='anchor'?'document.querySelector("[data-context-lens-input]")':pick(q);
      await until('!!('+n+') && !('+n+').disabled');
      // A synchronous native event can shrink the popup before its next layout.
      await js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
      const xy=await js('(()=>{const n='+n+';n.scrollIntoView({block:"nearest"});const b=n.getBoundingClientRect();return {x:b.left+b.width/2,y:b.top+b.height/2}})()');
      for(const type of ['mouseMoved','mousePressed','mouseReleased'])
        await call('Input.dispatchMouseEvent',{...xy,type,button:'left',clickCount:1});
      await wait(65);
    }
    const settle=()=>js('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))))');
    const position=()=>js('(()=>{const b='+pick('section')+'.getBoundingClientRect();return [Math.round(b.x),Math.round(b.y)]})()');
    async function drag(x,y){
      await settle();
      const [left,top]=await position();
      const mouse=(type,x,y,buttons)=>call('Input.dispatchMouseEvent',{type,x,y,buttons,button:'left',clickCount:1});
      await mouse('mousePressed',left+62,top+28,1);
      await mouse('mouseMoved',x+62,y+28,1);
      await mouse('mouseReleased',x+62,y+28,0);
      await mouse('mouseMoved',3,3,0);
      await settle();
      assert.equal(await js('!!'+pick('header.dragging')),false);
    }
    async function checkDrag(){
      await js('editor.focus();editor.setSelectionRange(2,5)');
      await click('anchor');
      await until(pick('.generate')+'?.disabled===false');
      const initial=await position();
      await drag(240,75);
      assert.deepEqual(await position(),[240,75]);
      assert.deepEqual(await js('[document.activeElement===editor,editor.selectionStart,editor.selectionEnd]'),[true,2,5]);
      await click('.settings');
      assert.equal(await js(pick('.form')+'.hidden'),false);
      assert.deepEqual(await position(),[240,75]);
      await click('.back');
      await js('document.querySelector("[data-context-lens-input]").remove();editor.focus()');
      await call('Input.insertText',{text:'草稿'});
      await settle();
      assert.deepEqual(await position(),[240,75]);
      await drag(630,425);
      const inside='(()=>{const b='+pick('section')+'.getBoundingClientRect();return b.left>=10&&b.top>=10&&b.right<=innerWidth-9&&b.bottom<=innerHeight-9})()';
      assert.ok(await js(inside));
      const edge=await position();
      assert.ok(edge[0]>240&&edge[1]>75);
      await call('Emulation.setDeviceMetricsOverride',{width:565,height:448,deviceScaleFactor:1,mobile:false});
      await settle();
      assert.ok(await js(inside));
      await call('Emulation.clearDeviceMetricsOverride');
      await settle();
      assert.deepEqual(await position(),edge);
      await drag(-40,-20);
      assert.deepEqual(await position(),[10,10]);
      await click('.close');
      await js('choose(0)');
      await click('anchor');await settle();
      assert.deepEqual(await position(),initial);
      await click('anchor');
      assert.ok(!await js('!!'+pick('section')));
      console.log('标题拖动、选区、场景设置、编辑与工具栏重挂、窗口边界、释放和重新打开归位通过。');
    }
    try{
      await call('Emulation.setFocusEmulationEnabled',{enabled:true});
      await js('('+fixture+')()');
      await js('document.fonts.ready.then(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))');
      await checkToolbar(js,click,until,pick);
      await checkDrag();
      const spinner=()=>js('getComputedStyle('+pick('.status')+', "::before").content!=="none"');
      await js('editor.value=""');
      await click('anchor');
      await until(pick('.generate')+'?.disabled===false');
      assert.equal(await spinner(),false);
      await js('editor.focus()');
      await call('Input.insertText',{text:'s'});
      await call('Input.insertText',{text:'ync now'});
      assert.equal(await js(pick('.generate')+'.textContent'),'生成建议');
      assert.equal(await js('fixture.calls.length'),0);
      assert.equal(isolated.length,0);
      assert.equal(await spinner(),false,'typing into an empty composer must not show a spinner');
      await call('Input.imeSetComposition',{text:'ni',selectionStart:2,selectionEnd:2});
      assert.equal(await spinner(),false);
      await call('Input.insertText',{text:'你'});
      await until(pick('.generate')+'?.disabled===false');
      assert.equal(await spinner(),false);
      assert.equal(await js('fixture.calls.length'),0);
      assert.equal(isolated.length,0);
      await js('choose(0)');
      assert.equal(await js(pick('[data-engine][aria-pressed=true]')+'.dataset.engine'),'deep');
      assert.equal(await js(pick('.model')+'.textContent'),'会话模型 · 高推理');
      assert.equal(await js(pick('.hint')+'.placeholder'),'补充方向');
      assert.equal(await js('!!'+pick('.description,.scope-note,.send-note')),false);
      await drag(185,60);
      await click('.generate');
      await until('!!'+pick('.take'));
      assert.deepEqual(await position(),[185,60]);
      assert.equal(await spinner(),false);
      const resultText=await text();
      assert.match(resultText,/96\.6%/);assert.match(resultText,/gpt-6.2-sol/);
      assert.equal(await js(pick('.model')+'.textContent'),'gpt-6.2-sol · 高推理');
      await until(pick('.usd')+'?.textContent==="$0.0039"');
      assert.doesNotMatch(resultText,/会消耗额度|高亮为新增|实际扣减|如果|若模型|不自动发送/);
      assert.equal(isolated.length,0);
      const calls=await js('fixture.calls');
      assert.deepEqual(calls.map(x=>x.method),['thread/read','thread/turns/list','thread/sample','account/rateLimits/read','thread/read','thread/turns/list']);
      assert.deepEqual(calls[3].params,{threadId:example.id,excludeResetCreditDetails:true});
      const xy=await js('(()=>{const b=document.querySelector("[data-context-lens-ring]").getBoundingClientRect();return {x:b.x+5,y:b.y+5}})()');
      await call('Input.dispatchMouseEvent',{type:'mouseMoved',...xy});
      const ring='document.getElementById("context-lens-panel")?.shadowRoot.textContent';
      await until(ring+'?.includes("剩余额度 46%")');
      const detail=await js(ring);
      for(const label of ['消费$0.0039$0.0059$0.0059','本轮请求数2','近三小时总消费$0.0059','1,000 / 50,000','2.0% 已用'])
        assert.ok(detail.includes(label),label+' in '+detail);
      assert.doesNotMatch(resultText,/积分/);
      console.log('预测显示 $0.0039，悬停圆环显示最近 $0.0039、本轮和会话及近三小时 $0.0059，额度 46%，原上下文保持 2.0%。');
      await call('Input.dispatchMouseEvent',{type:'mouseMoved',x:2,y:2});
      assert.equal(calls[2].params.effort,'high');assert.ok(!Object.hasOwn(calls[2].params,'model'));
      assert.ok(calls[2].params.prompt.includes(defaults[1].append));
      assert.equal(await js('editor.value'),example.text);
      await click('.take');await until('editor.value.includes("会不会只是分布变了。先别改代码。")');
      await click('.undo');
      assert.equal(await js('editor.value'),example.text);
      await click('.generate');await until('!!'+pick('.take'));
      await js('fixture.changeModel=true');await click('.generate');
      await until(pick('.status')+'?.textContent.includes("已变化")');
      assert.ok(!await js('!!'+pick('.take')));
      assert.equal(await js('editor.value'),example.text);
      await js('fixture.model="gpt-6.2-sol";fixture.changeModel=false;fixture.hold=true');
      await click('.generate');await until('fixture.calls.at(-1).method==="thread/sample"');
      assert.equal(await spinner(),true);
      assert.equal(await js(pick('.generate')+'.textContent'),'取消生成');
      await click('[data-engine=compact]');await until('fixture.calls.at(-1).method==="thread/sample/cancel"');
      assert.equal(await spinner(),false);
      assert.deepEqual(await js('fixture.calls.at(-1).params'),{requestId:94});
      assert.equal(isolated.length,0);
      assert.match(await text(),/已取消/);
      const limit=()=>js(pick('.history')+'.value');
      const selectLimit=n=>js('var f='+pick('.history')+';f.value="'+n+'";f.dispatchEvent(new Event("change"));true');
      assert.equal(await js(pick('.model')+'.textContent'),'GPT-6-Luna · Max 推理');
      assert.deepEqual(await js('Array.from('+pick('.history')+'.options,o=>o.text)'),['最近 8 轮','最近 16 轮','最近 32 轮']);
      assert.equal(await limit(),'16');
      await selectLimit(32);
      await click('.generate');await until(pick('.question')+'?.textContent.includes("还需要")');
      assert.equal(await js(pick('.hint')+'.placeholder'),'补充方向');
      assert.deepEqual(isolated[0].liveModel,{provider:'openai'});
      assert.equal(isolated[0].count,32);
      assert.equal(await js(pick('.model')+'.textContent'),'GPT-6-Luna · Max 推理');
      assert.match(await text(),/精简 12 轮/);
      await selectLimit(8);
      assert.equal(await js('!!'+pick('.question')),false);
      await click('[data-mode=rewrite]');
      assert.equal(await js(pick('[data-engine][aria-pressed=true]')+'.dataset.engine'),'compact');
      assert.equal(await limit(),'8');
      assert.equal(isolated.length,1);
      await click('.close');await click('anchor');
      assert.equal(await js(pick('[data-engine][aria-pressed=true]')+'.dataset.engine'),'deep');
      assert.equal(await js(pick('.model')+'.textContent'),'会话模型 · 高推理');
      assert.equal(await js(pick('.range')+'.hidden'),true);
      await js('fixture.hold=false;fixture.active=true');
      const generateActive=async()=>{
        await click('.generate');await until('!!'+pick('.take'));
        assert.equal(await js('fixture.calls.filter(x=>x.method==="thread/sample").at(-1).params.allowInProgressTurn'),true);
        assert.equal(await js('fixture.listeners.size'),1);
      };
      const noChoice=()=>until('!'+pick('.take'));
      await generateActive();
      await js('fixture.steer("unrelated")');
      assert.ok(await js('!!'+pick('.take')));
      await js('fixture.hold=true');await click('.generate');
      await until('fixture.calls.at(-1).method==="thread/sample"');
      await click('.generate');
      assert.equal(await js('fixture.listeners.size'),1);
      assert.ok(await js('!!'+pick('.take')));
      await js('fixture.hold=false');
      await js('fixture.steer()');await noChoice();
      assert.equal(await js('fixture.listeners.size'),0);
      await generateActive();
      await js('fixture.active=false');await click('.take');await noChoice();
      assert.equal(await js('editor.value'),example.text);
      assert.match(await text(),/已变化/);
      await js('fixture.active=true');await generateActive();
      await js('fixture.pauseCheck=true');await click('.take');
      await until('!!fixture.releaseCheck');
      await js('editor.value="我在继续写";editor.dispatchEvent(new Event("input",{bubbles:true}));fixture.releaseCheck();fixture.pauseCheck=false');
      await noChoice();
      assert.equal(await js('editor.value'),'我在继续写');
      await js('editor.value="";editor.dispatchEvent(new Event("input",{bubbles:true}));true');
      await generateActive();
      const count=await js('fixture.calls.length');
      await click('.take');await noChoice();
      assert.equal(await js('editor.value'),'会不会只是分布变了');
      assert.deepEqual(await js('fixture.calls.slice('+count+').map(x=>x.method)'),['thread/read','thread/turns/list']);
      assert.equal(await js('fixture.listeners.size'),0);
      await click('.undo');
      assert.equal(await js('editor.value'),'');
      await js('fixture.hold=true');await click('.generate');
      await until('fixture.calls.at(-1).method==="thread/sample"');
      const cancellations=await js('fixture.calls.filter(x=>x.method==="thread/sample/cancel").length');
      await js('fixture.steer()');
      await until('fixture.calls.at(-1).method==="thread/sample/cancel"');
      assert.equal(await js('fixture.calls.filter(x=>x.method==="thread/sample/cancel").length'),cancellations+1);
      assert.equal(await js('fixture.listeners.size'),0);
      await click('[data-engine=compact]');
      assert.equal(await limit(),'16');
      await js('editor.focus()');
      await call('Input.insertText',{text:'执行中，我还想问'});
      await until(pick('[data-mode=append]')+'.getAttribute("aria-pressed")==="true"');
      await click('.generate');
      await until(pick('.question')+'?.textContent.includes("还需要")');
      assert.equal(isolated.length,2);
      assert.equal(isolated[1].mode,'append');
      assert.equal(isolated[1].draft,'执行中，我还想问');
      assert.equal(await js('fixture.listeners.size'),1);
      await js('fixture.steer()');
      await until(pick('.status')+'?.textContent.includes("已变化")');
      assert.equal(await js('!!'+pick('.question')),false);
      assert.equal(await js('fixture.listeners.size'),0);
      assert.deepEqual(await js('fixture.native'),[]);
      assert.ok(await js('fixture.calls.every(c=>["thread/read","thread/turns/list","thread/sample","thread/sample/cancel","account/rateLimits/read"].includes(c.method))'));
      console.log('执行中自动采样、同轮 Steer 失效、回填复查、并发编辑、仅取消预测、未提交到主对话通过。');
      await click('[data-engine=deep]');
      await js('fixture.active=false;fixture.client.hostId="remote"');await click('.generate');
      await until(pick('.status')+'?.textContent.includes("无法连接")');
      assert.equal(isolated.length,2);
      await checkImages(js,click,until,pick);
      await checkFirstDraft(js,click,until,pick);
      if(process.env.LENS_PM_FIXTURE){
        const priorRequests=isolated.length;
        await click('.close');
        await js('fixture.client.hostId="local";fixture.active=true;fixture.hold=false;true');
        await js(fs.readFileSync(process.env.LENS_PM_FIXTURE,'utf8'));
        await js('document.querySelector("[data-composer-input]").__reactFiber$fixture.memoizedProps.composerScope=fixture.scope;true');
        await click('anchor');
        const old=await js('pmTest.read()');
        await generateActive();
        await js('document.querySelector("[data-composer-input]").__reactFiber$fixture.memoizedProps.composerScope={...fixture.scope};true');
        await click('.take');await noChoice();
        assert.equal((await js('pmTest.read()')).text,'请保留开头。\n我想问，会不会只是分布变了。还有后缀。');
        await click('.undo');
        assert.equal((await js('pmTest.read()')).text,old.text);
        await js('pmTest.select(pmTest.caret);fixture.hold=true;true');
        await click('.generate');
        await until('fixture.calls.at(-1).method==="thread/sample"');
        const requestCount=await js('fixture.calls.filter(x=>x.method==="thread/sample").length');
        await js('pmTest.select(pmTest.caret);true');
        await call('Input.imeSetComposition',{text:'ni',selectionStart:2,selectionEnd:2});
        await until('fixture.calls.at(-1).method==="thread/sample/cancel"');
        assert.equal(await js(pick('.generate')+'?.disabled'),true);
        await call('Input.insertText',{text:'你好'});
        await until(pick('.generate')+'?.disabled===false');
        await noChoice();
        assert.equal(await js('fixture.calls.filter(x=>x.method==="thread/sample").length'),requestCount);
        assert.equal((await js('pmTest.read()')).text,'请保留开头。\n我想问，你好。还有后缀。');
        await js('fixture.hold=false');
        await generateActive();
        assert.ok(await js('fixture.calls.filter(x=>x.method==="thread/sample").at(-1).params.prompt.includes("我想问，你好")'));
        await js('pmTest.select(pmTest.caret+2);true');
        await call('Input.imeSetComposition',{text:'ma',selectionStart:2,selectionEnd:2});
        await noChoice();
        await call('Input.insertText',{text:'吗'});
        await until(pick('.generate')+'?.disabled===false');
        await generateActive();await click('.close');
        assert.equal(await js('fixture.listeners.size'),0);
        assert.deepEqual(await js('fixture.native'),[]);
        console.log('执行中 ProseMirror 光标回填、跨段撤销与关闭面板清理监听通过。');
        const draft='请检查同步失败的原因';
        const beforeTyping=await js('fixture.calls.length');
        const available=async()=>{
          await until(pick('.generate')+'?.disabled===false');
          assert.equal(await js(pick('.status')+'.textContent'),'');
          assert.deepEqual(await js('Array.from('+pick('.tabs')+'.querySelectorAll("button:enabled"),b=>b.dataset.mode)'),
            ['next','append','rewrite']);
        };
        await js('fixture.active=false;pmTest.load('+JSON.stringify(draft)+',["startend","literalPaste"])');
        await click('anchor');await available();
        for(const mode of ['next','append','rewrite']){
          await click('[data-mode='+mode+']');
          assert.equal(await js(pick('[data-mode][aria-pressed=true]')+'.dataset.mode'),mode);
        }
        assert.equal(await js('fixture.calls.length'),beforeTyping);
        await click('.generate');await until('!!'+pick('.take'));
        assert.ok(await js('fixture.calls.filter(x=>x.method==="thread/sample").at(-1).params.prompt.includes('+JSON.stringify(draft)+')'));
        await click('.take');await until(pick('.undo')+'?.hidden===false');
        assert.equal((await js('pmTest.read()')).text,'会不会只是分布变了');
        await click('.undo');
        assert.equal((await js('pmTest.read()')).text,draft);
        const styled='再问下，这组分布情况呢？',suggestion='会不会只是分布变了';
        await js('pmTest.load('+JSON.stringify(styled)+',["startend","literalPaste"]);pmTest.mark("strong",7,9)');
        await settle();await available();
        await click('[data-mode=append]');
        await click('[data-engine=compact]');await available();
        await click('.generate');await until('!!'+pick('.question'));
        assert.equal(isolated.length,priorRequests+1);
        assert.equal(isolated.at(-1).draft,styled);
        await click('[data-engine=deep]');
        await click('.generate');await until('!!'+pick('.take'));
        const prompt=await js('fixture.calls.filter(c=>c.method==="thread/sample").at(-1).params.prompt');
        assert.ok(prompt.includes(JSON.stringify({before:styled,after:''})));
        // A native formatting-only transaction must invalidate an old suggestion.
        await js('pmTest.mark("em",1,3)');await noChoice();
        await js('pmTest.unmark("em",1,3)');await settle();
        const applyAndRestore=async(mode,expected)=>{
          await click('[data-mode='+mode+']');
          const before=await js('pmTest.snapshot()');
          await click('.generate');await until('!!'+pick('.take'));
          await click('.take');await until(pick('.undo')+'?.hidden===false');
          const after=await js('pmTest.read()');
          assert.equal(after.text,expected);
          assert.equal(after.strong,'分布');
          await click('.undo');
          assert.deepEqual(await js('pmTest.snapshot()'),before);
        };
        await applyAndRestore('append',styled+suggestion);
        await applyAndRestore('rewrite',suggestion);
        await js('pmTest.select(11,5)');await settle();
        await applyAndRestore('rewrite','再问下，'+suggestion+'呢？');
        // Both paragraph boundaries and emoji use different coordinates in
        // the native document and the plain-text request.
        const multi='请问🌿\n这个词是重点',result='重点在哪里？\n请问🌿';
        await js('pmTest.load('+JSON.stringify(multi)+',[]);pmTest.mark("em",11,13);pmTest.mark("strong",11,13);'+
          'fixture.reply='+JSON.stringify(result));
        await settle();await click('[data-mode=rewrite]');
        const saved=await js('pmTest.snapshot()');
        await click('.generate');await until('!!'+pick('.take'));
        assert.ok((await js('fixture.calls.filter(c=>c.method==="thread/sample").at(-1).params.prompt'))
          .includes(JSON.stringify({target:multi})));
        await click('.take');await until(pick('.undo')+'?.hidden===false');
        const styledResult=await js('pmTest.read()');
        assert.equal(styledResult.text,result);
        assert.equal(styledResult.em,'重点');
        assert.equal(styledResult.strong,'重点');
        await click('.undo');
        assert.deepEqual(await js('pmTest.snapshot()'),saved);
        await js('delete fixture.reply;pmTest.load('+JSON.stringify(styled)+',[])');
        await js('pmTest.select('+(styled.length+1)+')');await settle();
        const beforeFormat=await js('fixture.calls.length');
        await js('pmTest.mark("link",1,4)');
        await until('/引用|链接|富文本/.test('+pick('.status')+'?.textContent)');
        assert.equal(await js(pick('.generate')+'.disabled'),true);
        await click('[data-engine=compact]');
        assert.match(await js(pick('.status')+'.textContent'),/引用|链接|富文本/);
        await js('pmTest.unmark("link",1,4)');await settle();await available();
        assert.equal(await js(pick('[data-engine][aria-pressed=true]')+'.dataset.engine'),'compact');
        assert.equal(await js('fixture.calls.length'),beforeFormat);
        assert.equal(isolated.length,priorRequests+1);
        await click('.close');
        console.log('原生位置与粘贴标记、加粗续写、整稿和选段改写、格式与选区恢复、链接保护通过。');
        await js(`delete fixture.card.dataset.conversationId;
          document.querySelector("[data-composer-input]").__reactFiber$fixture.memoizedProps.input={
            area:{modelSlug:"gpt-6.2-sol"},view:{attachments:null},status:{conversationId:null}
          };
          document.querySelector("[data-composer-input]").__reactFiber$fixture.memoizedProps.composerScope={
            ...fixture.scope,value:{kind:"local",placement:"main",clientThreadId:"client-new-thread:fixture",conversationId:null}
          };
          pmTest.load("同步失败后，我应该",["literalPaste"]);pmTest.mark("strong",1,3);pmTest.select(10);true`);
        const original=await js('pmTest.snapshot()');
        await click('anchor');
        await until(pick('.generate')+'?.disabled===false');
        assert.equal(await js(pick('[data-mode][aria-pressed=true]')+'.dataset.mode'),'append');
        await click('.generate');await until('!!'+pick('.take'));
        assert.equal(isolated.at(-1).first,true);
        assert.equal(isolated.at(-1).selectedModel,'gpt-6.2-sol');
        await click('.take');await until(pick('.undo')+'?.hidden===false');
        assert.equal((await js('pmTest.read()')).text,'同步失败后，我应该检查哪些地方');
        assert.equal((await js('pmTest.read()')).strong,'同步');
        await click('.undo');assert.deepEqual(await js('pmTest.snapshot()'),original);
        await click('.close');
        console.log('未分配会话的 ProseMirror 首条消息保留加粗和粘贴标记，光标处续写与恢复原稿通过。');
      }
      console.log('桌面输入框模拟接入通过，深度专用连接、取消、回填撤销、精简 Luna Max 与 8/16/32 轮切换、实际轮数、无静默回退。');
      ok=true;
    }catch(e){console.error(e);console.error(await text())}
    finally{send('Browser.close')}
  }});
  child.once('close',()=>{
    if(!connected&&attempt<3)return start();
    clearTimeout(lim);logs.recent.supplement.close();fs.rmSync(dir,{recursive:true,force:true});if(!ok)process.exitCode=1;
  });
}
const lim=setTimeout(()=>child.kill('SIGKILL'),48000);
start();
