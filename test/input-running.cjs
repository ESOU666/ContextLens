'use strict';
// Run only against a disposable first turn and a loopback model double.
// The packaged CLI, desktop adapter, prompt builder and sampler are real.
// No credentials, existing conversations, or provider inference are used.
const assert=require('node:assert/strict');
const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
const http=require('node:http'),{spawn}=require('node:child_process');
const {createInterface}=require('node:readline'),{once}=require('node:events');
const {setTimeout:wait}=require('node:timers/promises');
const rules=require('../src/input/prompts.cjs'),sampler=require('../src/input/sampler.cjs');
const {createDesktop}=require('../src/input/desktop.cjs');
const {generate,describe}=require('../src/input/codex.cjs');
const {Logs,estimateUSD}=require('../src/usage.cjs');
const {accounting}=require('../src/input/accounting.cjs');
const bin='/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
// Synthetic 64 x 64 grayscale PNG. No local files or image fetches.
const picture='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAAAAACPAi4CAAAAG0lEQVR4nO3BgQAAAADDoPlT3+AEVQEAAAB8AxBAAAFGOA0dAAAAAElFTkSuQmCC';
// Inspect the Responses request after the CLI has converted UserInput.
// It may re-encode pixels. The image must be a user content block only.
function checkImage(wire){
  assert.equal(wire.reasoning?.effort,'max');
  const images=wire.input.filter(item=>item.role==='user').flatMap(item=>item.content)
    .filter(part=>part.type==='input_image');
  assert.equal(images.length,1);
  assert.match(images[0].image_url,/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/);
  const prompt=JSON.stringify([wire.instructions,wire.input],(_,v)=>v===images[0]?null:v);
  assert.doesNotMatch(prompt,/data:image\/|iVBORw0KGgo|"type":"input_image"/);
  return prompt;
}
async function until(test,stage){
  const end=Date.now()+10000;
  while(Date.now()<end){if(test())return;await wait(15)}
  throw Error('Timed out at '+stage);
}
function fakeProvider(){
  const summary=Promise.withResolvers(),comment=Promise.withResolvers();
  const samples=[],parents=[],compact=[],vision=[],selected=[];
  let hold=null;
  async function respond(req,res){
    if(req.method!=='POST'||!req.url.endsWith('/responses')){res.writeHead(404);res.end();return}
    const chunks=[];
    for await(const chunk of req)chunks.push(chunk);
    let body=Buffer.concat(chunks);
    if(req.headers['content-encoding']==='zstd')body=require('node:zlib').zstdDecompressSync(body);
    const {input,model,reasoning,instructions,text:formatting}=JSON.parse(body.toString());
    const text=JSON.stringify(input);
    const id='test_'+(samples.length+parents.length+compact.length+vision.length+selected.length);
    res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-cache'});
    const emit=(type,fields)=>res.write('event: '+type+'\ndata: '+JSON.stringify({type,...fields})+'\n\n');
    const done=item=>emit('response.output_item.done',{item});
    const msg=(id,text,phase='commentary')=>({id,type:'message',role:'assistant',phase,content:[{type:'output_text',text}]});
    const tool=call_id=>done({type:'function_call',id:'fc_'+call_id,name:'fake_step',call_id,arguments:'{}'});
    emit('response.created',{response:{id,status:'in_progress'}});
    if(model==='gpt-6-luna'||formatting?.format?.schema?.properties?.choices){
      const wire={model,input,reasoning,instructions,schema:formatting?.format?.schema};
      if(wire.schema?.properties?.descriptions){
        vision.push(wire);
        done(msg('vision',JSON.stringify({descriptions:['模拟描述']}),'final_answer'));
      }else{
        (model==='gpt-6-luna'?compact:selected).push(wire);
        done(msg('prediction',JSON.stringify({scene:'开发与排查',choices:[{title:'接着写',text:'回填前保留原文'}],question:''}),'final_answer'));
      }
    }else if(text.includes('你是用户的中文输入助手')){
      const gate=hold;
      hold=null;
      samples.push({text,input});
      if(gate)await gate.promise;
      if(res.destroyed)return;
      done(msg('suggestion',JSON.stringify({scene:'调研与核实',choices:[{title:'模拟建议',text:'补充一个限制'}],question:''}),'final_answer'));
    }else{
      parents.push(text);
      switch(parents.length){
        case 1:{
          const item={type:'reasoning',id:'rs_1',summary:[]};
          emit('response.output_item.added',{item});
          emit('response.reasoning_summary_part.added',{item_id:item.id,output_index:0,summary_index:0,
            part:{type:'summary_text',text:''}});
          emit('response.reasoning_summary_text.delta',{item_id:item.id,output_index:0,summary_index:0,delta:'PUBLIC_TITLE'});
          await summary.promise;
          done({...item,summary:[{type:'summary_text',text:'PUBLIC_TITLE'}]});
          done(msg('m1','PROGRESS_ONE'));tool('one');
          break;
        }
        case 2:{
          emit('response.output_item.added',{item:msg('m2','')});
          const delta=text=>emit('response.output_text.delta',{item_id:'m2',delta:text,output_index:0,content_index:0});
          delta('HALF_LINE');
          await comment.promise;
          delta('_DONE');done(msg('m2','HALF_LINE_DONE'));tool('two');
          break;
        }
        default:done(msg('answer','PARENT_FINISHED','final_answer'));
      }
    }
    emit('response.completed',{response:{id,status:'completed',usage:{
      input_tokens:100,output_tokens:20,total_tokens:120,input_tokens_details:{cached_tokens:0}}}});
    res.end();
  }
  const server=http.createServer((req,res)=>respond(req,res).catch(()=>res.destroy()));
  return {server,summary,comment,samples,parents,compact,vision,selected,pause(){hold=Promise.withResolvers();return hold.resolve}};
}
async function verify(historyMode){
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'lens-running-test-'));
  const fake=fakeProvider(),{server,samples,parents}=fake;
  const waiting=new Map(),tools=[],listeners=new Set(),sent=[];
  let child,closed,serial=0,summaryReady=false,commentReady=false,finished,meter;
  const write=message=>child.stdin.write(JSON.stringify(message)+'\n');
  function request(method,params,started){
    const id=++serial,job=Promise.withResolvers();
    job.timer=setTimeout(()=>job.reject(Error('No reply to '+method)),13000);
    waiting.set(id,job);
    write({id,method,params});started?.(id);
    return job.promise;
  }
  function receive(line){
    const m=JSON.parse(line);
    if(m.id!=null&&m.method){
      if(m.method==='item/tool/call')tools.push(m.id);
      else write({id:m.id,error:{code:-32601,message:'Unexpected test request'}});
      return;
    }
    if(m.id!=null){
      const job=waiting.get(m.id);
      if(!job)return;
      clearTimeout(job.timer);waiting.delete(m.id);
      if(m.error)job.reject(Error(m.error.message));else job.resolve(m.result);
      return;
    }
    if(m.method==='item/reasoning/summaryTextDelta')summaryReady=true;
    if(m.method==='item/agentMessage/delta'&&m.params.delta==='HALF_LINE')commentReady=true;
    if(m.method==='turn/completed')finished=m.params.turn;
  }
  function finishTool(i){
    write({id:tools[i],result:{contentItems:[{type:'inputText',text:'STEP_RESULT_'+i}],success:true}});
  }
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    fs.writeFileSync(path.join(home,'config.toml'),[
      'model = "gpt-6.3-astra"','model_provider = "fixture"','model_reasoning_effort = "high"',
      'approval_policy = "never"','sandbox_mode = "read-only"','web_search = "disabled"',
      '[analytics]','enabled = false','[memories]','use_memories = false','generate_memories = false',
      '[model_providers.fixture]','name = "Fixture"','base_url = "http://127.0.0.1:'+server.address().port+'/v1"',
      'wire_api = "responses"','request_max_retries = 0','stream_max_retries = 0',
      'requires_openai_auth = false','supports_websockets = false',''
    ].join('\n'),{mode:0o600});
    child=spawn(bin,['app-server','--stdio','--log-dir',home],{
      cwd:home,stdio:['pipe','pipe','ignore'],env:{HOME:home,CODEX_HOME:home,CODEX_SQLITE_HOME:home,
        TMPDIR:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin',LANG:'en_US.UTF-8'}});
    closed=once(child,'close');
    createInterface({input:child.stdout}).on('line',receive);
    await request('initialize',{clientInfo:{name:'lens_running_test',version:'1.0.0'},
      capabilities:{experimentalApi:true,requestAttestation:false}});
    write({method:'initialized',params:{}});
    const root=await request('thread/start',{cwd:home,ephemeral:false,historyMode,modelProvider:'fixture',
      model:'gpt-6.3-astra',environments:[],approvalPolicy:'never',sandbox:'read-only',
      baseInstructions:'Respond only to the local fixture.',dynamicTools:[{type:'function',name:'fake_step',
        description:'A simulated step.',inputSchema:{type:'object',properties:{}},deferLoading:false}]});
    assert.equal(root.modelProvider,'fixture');
    const threadId=root.thread.id;
    const logs=new Logs(home);
    meter=accounting(path.join(home,'lens'),logs);
    const receipts=[];
    const input=text=>[{type:'text',text,text_elements:[]}];
    const {turn}=await request('turn/start',{threadId,environments:[],effort:'high',input:input('INITIAL_TASK')});
    // Match the desktop's request lifecycle, with real stdio request IDs.
    const client={hostId:'local',addRequestLifecycleListener(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
      sendRequest(method,params,options){
        assert.ok(['thread/read','thread/turns/list','thread/sample','thread/sample/cancel'].includes(method));
        return request(method,params,id=>{
          sent.push({method,params,id});
          for(const fn of listeners)fn({type:'started',hostId:'local',method,params,id,
            clientUserMessageId:options.clientUserMessageId});
        });
      }};
    const scope={scope:{__scopeBrand:'ComposerScope'},value:{kind:'local',conversationId:threadId},get:()=>client};
    const editor={__reactFiber$test:{memoizedProps:{scope}}};
    const desktop=createDesktop(rules,sampler,()=>({c:{one:{exports:{ref:{}}}},m:{one:function factory(){
      throw Error('AppServerRequestClient is missing a message dispatcher addRequestLifecycleListener sendRequest(');
    }}}));
    function predict(mode,signal=new AbortController().signal,describeImages){
      const draft=mode==='next'?'':'我想补充一点';
      const task=desktop.generate(editor,{id:threadId,mode,engine:'deep',draft,start:draft.length,end:draft.length,
        hint:'',scene:-1,count:0},rules.defaults,signal,()=>true,undefined,{
          record(value){receipts.push(meter.record(value))}},describeImages);
      task.catch(()=>{});return task;
    }
    const check=async result=>{
      assert.equal(result.snapshot.turn,turn.id);
      assert.equal(result.scene,'调研与核实');
      assert.equal(result.choices.length,1);
      await desktop.confirm(editor,threadId,result.snapshot,new AbortController().signal,()=>true);
    };
    await until(()=>summaryReady,'first turn');
    await check(await predict('next'));
    assert.match(samples[0].text,/INITIAL_TASK/);
    assert.match(samples[0].text,/<thread_snapshot>/);
    assert.doesNotMatch(samples[0].text,/PUBLIC_TITLE/);
    fake.summary.resolve();await until(()=>tools.length===1,'tool one');
    // Run the actual compact CLI in the same disposable home while the
    // desktop task is waiting for a tool. No live provider or chat involved.
    const launch=(cmd,args,opts)=>spawn(cmd,args,{...opts,
      env:{HOME:home,CODEX_HOME:home,CODEX_SQLITE_HOME:home,TMPDIR:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
    const draft='我想确认，';
    const compact=await generate({id:threadId,mode:'append',engine:'compact',count:16,
      draft,start:draft.length,end:draft.length,hint:'',scene:-1,images:[picture],liveModel:{provider:'fixture'}},
      rules.defaults,new AbortController().signal,{launch});
    assert.equal(compact.model,'gpt-6-luna');
    assert.equal(compact.effort,'max');
    assert.equal(compact.scene,'开发与排查');
    assert.equal(compact.choices[0].text,'回填前保留原文');
    assert.equal(fake.compact.length,1);
    assert.equal(fake.vision.length,0);
    assert.deepEqual(fake.compact[0].schema?.properties.scene.enum,rules.defaults.map(r=>r.name));
    const prompt=checkImage(fake.compact[0]);
    assert.match(prompt,/我想确认/);
    assert.match(prompt,/INITIAL_TASK/);
    assert.doesNotMatch(prompt,/fake_step|STEP_RESULT/);
    assert.equal((await request('thread/read',{threadId,includeTurns:false})).thread.status.type,'active');
    console.log(historyMode+' 执行中精简看图续写通过，已读取 '+compact.rounds+' 轮，原任务继续执行。');
    // Abandon the sample, leaving the genuine parent tool pending.
    const releaseCancel=fake.pause(),abort=new AbortController();
    const canceled=predict('append',abort.signal);
    await until(()=>samples.length===2,'cancel point');
    abort.abort();
    await assert.rejects(canceled,/cancel/);
    releaseCancel();
    const cancel=sent.filter(r=>r.method==='thread/sample/cancel');
    assert.equal(cancel.length,1);
    assert.equal(cancel[0].params.requestId,sent.filter(r=>r.method==='thread/sample')[1].id);
    assert.equal((await request('thread/read',{threadId,includeTurns:false})).thread.status.type,'active');
    const resume=fake.pause(),running=predict('append');
    await until(()=>samples.length===3,'parallel progress');
    assert.match(samples[2].text,/PUBLIC_TITLE/);assert.match(samples[2].text,/PROGRESS_ONE/);
    assert.ok(samples[2].input.some(x=>x.type==='function_call_output'&&x.call_id==='one'&&x.output==='aborted'));
    finishTool(0);await until(()=>commentReady,'partial commentary');
    // Allow the persisted history revision and activity timestamp to advance.
    await wait(1100);resume();
    await check(await running);
    // Only this deep sample has a picture. The image reader must not see
    // the parent conversation, tool results, or the unsubmitted draft.
    const visionReceipts=[],{signal}=new AbortController();
    const describeImages=async meta=>{
      assert.equal(meta.turn,turn.id);
      const result=await describe({id:threadId,turn:meta.turn,provider:meta.provider,images:[picture]},signal,
        {launch,meter:{record(value){visionReceipts.push(value)}}});
      assert.deepEqual(result.descriptions,['模拟描述']);
      assert.equal(result.model,'gpt-6-luna');
      assert.equal(samples.length,3);
      return result;
    };
    await check(await predict('rewrite',signal,describeImages));
    assert.equal(fake.vision.length,1);
    assert.doesNotMatch(checkImage(fake.vision[0]),/INITIAL_TASK|PUBLIC_TITLE|PROGRESS_ONE|STEP_RESULT|HALF_LINE|我想补充一点/);
    assert.equal(visionReceipts.length,1);
    assert.equal(visionReceipts[0].id,threadId);
    assert.equal(visionReceipts[0].turn,turn.id);
    assert.equal(visionReceipts[0].model,'gpt-6-luna');
    assert.match(samples[3].text,/模拟描述/);
    assert.match(samples[3].text,/我想补充一点/);
    assert.match(samples[3].text,/STEP_RESULT_0/);assert.doesNotMatch(samples[3].text,/HALF_LINE/);
    assert.equal((await request('thread/read',{threadId,includeTurns:false})).thread.status.type,'active');
    console.log(historyMode+' 深度看图通过，Luna Max 独立识图，原会话采样只使用图片描述。');
    fake.comment.resolve();await until(()=>tools.length===2,'tool two');
    await check(await predict('next'));
    assert.match(samples[4].text,/HALF_LINE_DONE/);
    const release=fake.pause(),late=predict('rewrite');
    await until(()=>samples.length===6,'completion race');
    // This is the fixture acting as the user, outside the adapter allowlist.
    const reply=await request('turn/steer',{threadId,expectedTurnId:turn.id,input:input('USER_STEER')});
    assert.equal(reply.turnId,turn.id);
    finishTool(1);await until(()=>finished,'parent completion');
    assert.equal(finished.id,turn.id);assert.equal(finished.status,'completed');
    assert.match(parents.at(-1),/USER_STEER/);assert.match(parents.at(-1),/STEP_RESULT_1/);
    assert.ok(parents.every(t=>!t.includes('你是用户的中文输入助手')&&!t.includes('<thread_snapshot>')));
    release();await assert.rejects(late,/stale/);
    const idle=await predict('next');
    assert.equal(idle.snapshot,undefined);assert.equal(idle.choices.length,1);
    assert.doesNotMatch(samples.at(-1).text,/<thread_snapshot>/);
    const calls=sent.filter(r=>r.method==='thread/sample');
    assert.equal(calls.length,7);
    assert.equal(fake.compact.length,1);
    assert.equal(fake.vision.length,1);
    assert.equal(calls.filter(c=>c.params.prompt.includes('模拟描述')).length,1);
    assert.ok(parents.every(t=>!t.includes('模拟描述')));
    for(const text of [...parents,...samples.map(s=>s.text),...calls.map(c=>JSON.stringify(c.params))])
      assert.doesNotMatch(text,/data:image\/|iVBORw0KGgo|"type":"input_image"/);
    assert.ok(calls.slice(0,6).every(r=>r.params.allowInProgressTurn&&r.params.expectedTurnId===turn.id));
    assert.ok(!('allowInProgressTurn' in calls[6].params));
    assert.equal(listeners.size,0);
    const results=await Promise.all(receipts);
    assert.equal(results.length,6); // Includes the late response, excludes cancellation without usage.
    const one=estimateUSD({input:100,cached:0,output:20},'gpt-6.3-astra');
    assert.ok(results.every(v=>v===one));
    const original=await logs.read(threadId),combined=await logs.panel(threadId);
    assert.equal(original.count,3);
    assert.equal(combined.count,9);
    assert.equal(combined.contextTokens,120);
    assert.equal(combined.total.total,1080);
    assert.ok(Math.abs(combined.total.usd-9*one)<1e-10);
    assert.ok(Math.abs(combined.recentUSD-9*one)<1e-10);
    assert.equal((await logs.read(threadId)).count,3);
    console.log(historyMode+' 账目核对通过，3 次主任务、6 次预测，原日志与上下文不变，合计 $'+combined.total.usd.toFixed(5));
    console.log(historyMode+' 首轮采样、公开摘要、工具结果、流式边界、取消隔离、Steer 原轮次与结束竞态通过。');
    // Leave a populated conversation in the disposable profile. A new
    // composer has no thread ID and must not borrow even the latest thread.
    if(historyMode==='paginated'){
      const before='我希望输入助手能在',after='，其他操作保持不变。',hint='保留原来的语气';
      const n=fake.compact.length,other=[parents.length,samples.length,fake.vision.length];
      const first=await generate({id:null,first:true,engine:'compact',count:0,mode:'append',scene:-1,
        draft:before+after,start:before.length,end:before.length,hint},rules.defaults,new AbortController().signal,{launch,meter});
      assert.equal(first.model,'gpt-6-luna');
      assert.equal(first.effort,'max');
      assert.equal(first.choices[0].text,'回填前保留原文');
      assert.equal(fake.compact.length,n+1);
      assert.deepEqual([parents.length,samples.length,fake.vision.length],other);
      const wire=fake.compact[n];
      assert.equal(wire.reasoning?.effort,'max');
      const part=wire.input.filter(item=>item.role==='user').flatMap(item=>item.content)
        .find(item=>item.type==='input_text'&&item.text.includes(before));
      assert.ok(part);
      const payload=JSON.parse(part.text);
      assert.deepEqual(payload.history??[],[]);
      assert.deepEqual([payload.before,payload.after,payload.intent],[before,after,hint]);
      assert.doesNotMatch(JSON.stringify(wire),/INITIAL_TASK|PUBLIC_TITLE|PROGRESS_ONE|STEP_RESULT|USER_STEER|PARENT_FINISHED/);
      assert.equal((await logs.read(threadId)).count,original.count);
      assert.deepEqual((await logs.panel(threadId)).total,combined.total);
      console.log('新会话首条续写仅请求一次 Luna Max，光标两侧和补充方向正确，已有会话内容和用量保持不变。');
      // The CLI default is Astra. Choosing Sol first distinguishes a live
      // picker value from simply inheriting the temporary profile's model.
      const history=/INITIAL_TASK|PUBLIC_TITLE|PROGRESS_ONE|STEP_RESULT|USER_STEER|PARENT_FINISHED|<thread_snapshot>/;
      for(const [selectedModel,withImage] of [['gpt-6.2-sol',false],['gpt-6.3-astra',true]]){
        const count=fake.selected.length,pictures=fake.vision.length;
        const entries=[];
        const result=await generate({id:null,first:true,engine:'deep',selectedModel,count:0,mode:'append',
          scene:-1,draft:before+after,start:before.length,end:before.length,hint,...(withImage?{images:[picture]}:{})},
          rules.defaults,new AbortController().signal,{launch,meter:{record(value){entries.push(value);return meter.record(value)}}});
        assert.equal(result.engine,'deep');
        assert.equal(result.model,selectedModel);
        assert.equal(result.effort,'high');
        assert.equal(result.choices[0].text,'回填前保留原文');
        assert.equal(result.usage.usd,estimateUSD({input:100,cached:0,output:20},selectedModel));
        assert.equal(fake.selected.length,count+1);
        assert.equal(fake.vision.length,pictures+Number(withImage));
        assert.deepEqual([parents.length,samples.length,fake.compact.length],[other[0],other[1],n+1]);
        const wire=fake.selected[count],text=JSON.stringify(wire);
        assert.equal(wire.model,selectedModel);
        assert.equal(wire.reasoning?.effort,'high');
        assert.doesNotMatch(text,history);
        assert.doesNotMatch(text,/data:image\/|iVBORw0KGgo|"type":"input_image"/);
        const part=wire.input.filter(item=>item.role==='user').flatMap(item=>item.content)
          .find(item=>item.type==='input_text'&&item.text.includes(before));
        assert.ok(part);
        const payload=JSON.parse(part.text);
        assert.deepEqual(payload.history??[],[]);
        assert.deepEqual([payload.before,payload.after,payload.intent],[before,after,hint]);
        assert.deepEqual(entries.map(r=>r.model),withImage?['gpt-6-luna',selectedModel]:[selectedModel]);
        assert.ok(entries.every(r=>r.id!==threadId));
        if(withImage){
          const reader=fake.vision[pictures],prompt=checkImage(reader);
          assert.equal(reader.model,'gpt-6-luna');
          assert.doesNotMatch(prompt,history);
          for(const snippet of [before,after,hint])assert.ok(!prompt.includes(snippet));
          assert.deepEqual(payload.imageDescriptions,['模拟描述']);
          assert.notEqual(entries[0].id,entries[1].id);
          assert.equal(result.visionUsage.usd,estimateUSD({input:100,cached:0,output:20},'gpt-6-luna'));
        }else{
          assert.equal(payload.imageDescriptions,undefined);
          assert.ok(!result.visionUsage);
        }
        assert.deepEqual((await logs.panel(threadId)).total,combined.total);
        console.log('新会话首条深度续写通过，'+selectedModel+' 使用高推理，'+
          (withImage?'Luna Max 只读图，所选模型只收描述与草稿。':'无图只请求一次。'));
      }
    }
  }finally{
    if(child){
      child.stdin.end();const timer=setTimeout(()=>child.kill('SIGKILL'),1400);
      try{await closed}finally{clearTimeout(timer)}
    }
    for(const job of waiting.values())clearTimeout(job.timer);
    server.closeAllConnections();server.close();
    meter?.close();
    fs.rmSync(home,{recursive:true,force:true,maxRetries:4});
  }
}
(async()=>{for(const mode of ['paginated','legacy'])await verify(mode)})().catch(e=>{console.error(e);process.exitCode=1});
