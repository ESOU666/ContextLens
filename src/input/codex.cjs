'use strict';
// Isolated first messages, image descriptions and compact prompts. Never
// open/resume a user's thread for deep sampling in a second app-server.
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const {spawn}=require('node:child_process');
const {uuid}=require('../usage.cjs');
const {validate,excerpt,compose,parse,problem,compactCounts,describePrompt,descriptions,checkImages}=require('./prompts.cjs');
const {errorKind,usage,slug,primaryLimit,effort:deepEffort}=require('./sampler.cjs');
const compactModel='gpt-6-luna';
const bin='/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex';
const limit=6*1024*1024;
function server(signal,work,{launch=spawn}={}){
  const opts={cwd:work,stdio:['pipe','pipe','ignore']};
  const child=launch(bin,['app-server','--stdio','--log-dir',work],opts);
  let serial=0,tail='',failure=null,finished=false,active=null,quotaRead,previous;
  const waiting=new Map();
  const write=obj=>{if(child.stdin.writable)child.stdin.write(JSON.stringify(obj)+'\n')};
  const fail=code=>{
    if(failure||finished)return;
    failure=new Error(code);
    if(active?.turn)write({id:++serial,method:'turn/interrupt',params:{threadId:active.id,turnId:active.turn}});
    for(const task of waiting.values()){
      clearTimeout(task.timer);task.reject(failure);
    }
    waiting.clear();
    active?.reject(failure);
  };
  const cancel=()=>fail('cancel');
  signal.addEventListener('abort',cancel,{once:true});
  const closed=new Promise(resolve=>child.once('close',resolve));
  child.on('error',()=>fail('startup'));
  child.on('close',()=>fail('startup'));
  child.stdout.on('error',()=>fail('startup'));
  child.stdin.on('error',()=>fail('startup'));
  function receive(m){
    if(finished||failure||!m||typeof m!=='object')return;
    if(m.id!=null){
      if(m.method){
        write({id:m.id,error:{code:-32601,message:'Not supported'}});
        return fail('unsupported');
      }
      const job=waiting.get(m.id);
      if(!job)return;
      clearTimeout(job.timer);waiting.delete(m.id);
      if(m.error)job.reject(new Error(errorKind(m.error.message)));
      else job.resolve(m.result);
      return;
    }
    const p=m.params;
    if(!active||p?.threadId!==active.id)return;
    if(m.method==='turn/started'){active.turn=p.turn?.id;return}
    if(m.method==='thread/tokenUsage/updated'){
      active.raw=p.tokenUsage?.last;
      active.total=p.tokenUsage?.total;
    }
    if(m.method==='item/completed'&&p.item?.type==='agentMessage'&&
       (!p.item.phase||p.item.phase==='final_answer')&&!p.item.delivery){
      active.output=p.item.text;
      if(typeof active.output!=='string'||active.output.length>40000)fail('output');
    }
    if(m.method==='error'&&!p.willRetry)fail(errorKind(p.error?.message));
    if(m.method==='turn/completed'&&(!active.turn||p.turn?.id===active.turn)){
      active.turn=null;
      if(p.turn?.status!=='completed')return fail(errorKind(p.turn?.error?.message));
      active.resolve({output:active.output,raw:active.raw,total:active.total,turnId:p.turn.id});
    }
  }
  child.stdout.setEncoding('utf8');
  // Full pages may contain large tool results. Scan each new chunk once,
  // without repeatedly splitting the entire accumulated JSON line.
  child.stdout.on('data',chunk=>{
    if(failure||finished)return;
    let offset=0;
    for(let end;(end=chunk.indexOf('\n',offset))!==-1;){
      if(tail.length+end-offset>limit)return fail('large');
      const line=tail+chunk.slice(offset,end);
      tail='';offset=end+1;
      if(!line)continue;
      try{receive(JSON.parse(line))}catch{return fail('startup')}
    }
    if(tail.length+chunk.length-offset>limit)return fail('large');
    tail+=chunk.slice(offset);
  });
  function call(method,params){
    if(failure)throw failure;
    if(signal.aborted)problem('cancel');
    const job=Promise.withResolvers(),id=++serial;
    // Failure of the optional quota read must not cancel the source check.
    job.timer=method==='account/rateLimits/read'?setTimeout(()=>{
      waiting.delete(id);job.resolve(null);
    },4500):setTimeout(()=>fail('timeout'),16000);
    waiting.set(id,job);
    write({id,method,params});
    return job.promise;
  }
  function refreshLimits(threadId,publish){
    if(!publish||failure||signal.aborted)return;
    const stamp=Date.now();
    return call('account/rateLimits/read',{threadId,excludeResetCreditDetails:true}).then(data=>{
      const value=primaryLimit(data);
      if(value)publish({...value,stamp});
    }).catch(()=>{});
  }
  async function turn(id,text,model,effort,schema,images){
    if(active||!uuid.test(id))problem('busy');
    active={...Promise.withResolvers(),id};
    active.promise.catch(()=>{});
    const deadline=setTimeout(()=>fail('timeout'),88000);
    try{
      const input=[{type:'text',text,text_elements:[]}];
      if(images)for(const url of images)input.push({type:'image',url,detail:'high'});
      const started=await call('turn/start',{threadId:id,environments:[],effort,model,
        input,...(schema?{outputSchema:schema}:{})});
      if(!started?.turn?.id)problem('model');
      active.turn=started.turn.id;
      const result=await active.promise;
      if(result.turnId!==started.turn.id)problem('stale');
      return result;
    }finally{clearTimeout(deadline);active=null}
  }
  async function isolated(input,meta,model,effort){
    const info=await call('thread/start',{ephemeral:true,isolatedDynamicTools:true,environments:[],
      dynamicTools:[],approvalPolicy:'never',sandbox:'read-only',cwd:work,serviceTier:'default',
      model,allowProviderModelFallback:false,
      config:{model_reasoning_effort:effort,web_search:'disabled',memories:{use_memories:false,generate_memories:false}},
      baseInstructions:input.base,developerInstructions:input.developer});
    if(info?.isolatedDynamicTools!==true||info.thread?.ephemeral!==true||
       info.approvalPolicy!=='never'||info.sandbox?.type!=='readOnly'||
       !Array.isArray(info.thread.environments)||info.thread.environments.length||
       !uuid.test(info.thread.id)||info.thread.id===meta.id||info.instructionSources?.length)problem('unsupported');
    // Before the first message there is no parent provider. The local CLI
    // chooses its configured default, never a renderer-supplied endpoint.
    if(!slug(info.modelProvider)||(!meta.first&&info.modelProvider!==meta.provider))problem('provider');
    if(info.model!==model||info.reasoningEffort!==effort)problem('missingModel');
    // The image reader and writer must never share a conversation, even
    // when the selected model is also Luna.
    if(previous?.id===info.thread.id)problem('unsupported');
    if(previous&&previous.provider!==info.modelProvider)problem('provider');
    previous={id:info.thread.id,provider:info.modelProvider};
    return info;
  }
  return {
    async init(){
      await call('initialize',{clientInfo:{name:'context_lens',title:'Context Lens',version:'1.9.7'},
        capabilities:{experimentalApi:true,requestAttestation:false}});
      write({method:'initialized',params:{}});
    },
    call,readLimits:()=>quotaRead?.(),
    async run(input,meta,meter,images,selectedModel){
      const effort=selectedModel?deepEffort:'max';
      const info=await isolated(input,meta,selectedModel??compactModel,effort);
      const {output,raw,total,turnId}=await turn(info.thread.id,input.text,info.model,effort,input.schema,images);
      // An isolated thread starts at zero. Its final cumulative event covers
      // all requests in this one generation, including a model-side retry.
      const tier=info.serviceTier??'default',tokens=total??raw;
      const cost=usage(tokens,info.model,tier);
      if(meter){
        // A draft without a parent counts toward the rolling total only.
        meter.record({id:meta.first?info.thread.id:meta.id,turn:meta.first?turnId:meta.turn,
          key:(meta.first?'first:':'compact:')+turnId,model:info.model,tier,
          usage:{...cost,reasoning:tokens?.reasoningOutputTokens}});
        if(info.modelProvider==='openai')quotaRead=()=>refreshLimits(info.thread.id,meter.limit);
      }
      return {output,usage:cost,model:info.model,effort};
    },
    async close(){
      if(waiting.size||active)fail('cancel');
      finished=true;
      signal.removeEventListener('abort',cancel);
      child.stdin.end();
      const soft=setTimeout(()=>child.kill('SIGTERM'),600);
      const hard=setTimeout(()=>child.kill('SIGKILL'),2200);
      await closed;
      clearTimeout(soft);clearTimeout(hard);
    }
  };
}
// Only the provider comes from the source. A renderer hint cannot choose
// the prediction model or redirect a request.
async function sourceHeader(client,id,hint){
  const {thread}=await client.call('thread/read',{threadId:id,includeTurns:false});
  if(thread?.id!==id||thread.ephemeral||!slug(thread.modelProvider)||thread.parentThreadId)problem('context');
  if(hint?.provider&&hint.provider!==thread.modelProvider)problem('provider');
  return thread;
}
async function context(client,req,hint){
  if(!uuid.test(req.id)||!compactCounts.includes(req.count))problem('context');
  const thread=await sourceHeader(client,req.id,hint);
  // The summary view omits public reasoning summaries and commentary.
  // Filter each page locally before reading another page of tool-heavy turns.
  const params={threadId:req.id,sortDirection:'desc',itemsView:'full',deferImages:true};
  const rows=[],seen=new Set();
  let cursor,stamp,status;
  // Count inspected turns, even if their contents must be filtered out.
  // Do not scan further into the user's history to fill a sparse page.
  while(seen.size<req.count){
    const size=Math.min(4,req.count-seen.size);
    const page=await client.call('thread/turns/list',{...params,limit:size,cursor});
    if(!Array.isArray(page?.data)||page.data.length>size)problem('context');
    if(!page.data.length)break;
    const first=seen.size===0;
    if(first){
      stamp=page.data[0]?.id;
      status=page.data[0]?.status;
    }
    for(const turn of page.data){
      const id=turn?.id;
      if(!slug(id)||seen.has(id))problem('stale');
      seen.add(id);
    }
    rows.unshift(...excerpt(page.data,size,first));
    if(!page.nextCursor)break;
    cursor=page.nextCursor;
  }
  // The provider is verified even for a first draft with no earlier turns.
  // Keep such a receipt at conversation scope, separate from any real turn.
  return {model:compactModel,provider:thread.modelProvider,id:req.id,turn:stamp??'before-first-turn',rows,check:async()=>{
    const latest=await client.call('thread/turns/list',{...params,limit:1,itemsView:'notLoaded'});
    if(!Array.isArray(latest?.data)||latest.data.length!==(stamp?1:0)||
      latest.data[0]?.id!==stamp||latest.data[0]?.status!==status)problem('stale');
  }};
}
async function withServer(signal,options,action){
  if(signal.aborted)problem('cancel');
  const work=fs.mkdtempSync(path.join(os.tmpdir(),'lens-input-'));
  let client;
  try{
    client=server(signal,work,options);
    await client.init();
    return await action(client,work);
  }finally{
    const release=async()=>{
      try{await client?.close()}
      finally{fs.rmSync(work,{recursive:true,force:true,maxRetries:3})}
    };
    // Do not delay the suggestion or cancel a pending usage read on exit.
    const limits=client?.readLimits();
    if(limits)limits.then(release).catch(()=>{});
    else await release();
  }
}
async function generate(value,presets,signal,{launch,meter}={}){
  const req=validate(value);
  if(req.engine!=='compact'&&!req.first)problem('unloaded');
  const now=Date.now();
  return withServer(signal,{launch},async client=>{
    let source;
    try{source=req.first?{first:true,rows:[]}:await context(client,req,value.liveModel)}
    catch(e){if(e.message==='model')problem('context');throw e}
    const vision=req.selectedModel&&req.images?
      await readImages(client,source,meter,req.images,signal):null;
    const input=compose(req,source.rows,presets,false,vision?.descriptions);
    const {output,usage,model,effort}=await client.run(input,source,meter,
      req.engine==='compact'?req.images:undefined,req.selectedModel);
    if(!req.first)await source.check();
    if(signal.aborted)problem('cancel');
    return {scene:input.scene,...parse(output,req),model,effort,engine:req.engine,inherited:false,
      ...(vision?{visionUsage:vision.usage}:{}),
      rounds:source.rows.length,usage,elapsed:Date.now()-now};
  });
}
// This isolated pass sees only pictures, never the parent's draft or history.
async function readImages(client,source,meter,images,signal){
  const input=describePrompt(images.length);
  const {output,usage,model}=await client.run(input,source,meter,images);
  if(signal.aborted)problem('cancel');
  let parsed;
  try{parsed=JSON.parse(output)}catch{problem('imageRead')}
  return {descriptions:descriptions(parsed?.descriptions,images.length),usage,model};
}
async function describe({id,turn,provider,images},signal,{launch,meter}={}){
  if(!uuid.test(id)||!slug(turn)||!slug(provider))problem('context');
  checkImages(images);
  return withServer(signal,{launch},async client=>{
    await sourceHeader(client,id,{provider});
    return readImages(client,{id,turn,provider},meter,images,signal);
  });
}
module.exports={generate,describe,context,withServer};
