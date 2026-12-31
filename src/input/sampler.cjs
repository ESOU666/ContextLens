'use strict';
// No I/O other than the supplying client's narrowly scoped requests.
function createSampler(rules,estimateUSD){
  const {problem,validate,compose,parse}=rules;
  const slug=v=>typeof v==='string'&&/^[a-z0-9][\w.:/@+-]{0,159}$/i.test(v);
  const effort='high';
  const token=x=>Number.isSafeInteger(x)&&x>=0?x:null;
  // Node uses the ring's price table. The desktop renderer gets its price
  // back from the same Node function when the bridge records the receipt.
  function usage(raw,model,tier){
    const input=token(raw?.inputTokens),output=token(raw?.outputTokens);
    const hit=token(raw?.cachedInputTokens);
    const cached=input!=null&&hit!=null&&hit<=input?hit:null;
    const fresh=cached!=null?input-cached:null;
    const usd=fresh!=null&&output!=null?estimateUSD?.({input,cached,output},model,tier??'default')??null:null;
    return {input,cached,fresh,output,usd};
  }
  function primaryLimit(data){
    const bucket=data?.rateLimitsByLimitId?.codex??data?.rateLimits;
    if(!bucket||(bucket.limitId&&bucket.limitId!=='codex')||!bucket.primary)return;
    const {usedPercent,resetsAt,windowDurationMins}=bucket.primary;
    if(!Number.isFinite(usedPercent)||usedPercent<0||usedPercent>100)return;
    return {usedPercent,resetsAt,windowDurationMins};
  }
  function errorKind(value){
    const s=typeof value==='string'?value:'';
    if(/usage limit|quota|rate.limit|429/i.test(s))return 'quota';
    if(/sign[ -]?in|login|unauthorized|authentication|401\b/i.test(s))return 'login';
    if(/requires a loaded source|not loaded|not found for thread|no rollout|persistent root|thread.*not found/i.test(s))return 'unloaded';
    if(/must be idle|in.progress|in progress|is running/i.test(s))return 'active';
    if(/latest (finished )?turn|source changed|expectedTurnId/i.test(s))return 'stale';
    if(/timed? ?out|timeout/i.test(s))return 'timeout';
    if(/isolated|experimental|not supported|method not found|unsupported/i.test(s))return 'unsupported';
    if(/network|connect|socket|stream disconn/i.test(s))return 'network';
    return 'model';
  }
  async function metadata(client,id,deep=false){
    const {thread}=await client.call('thread/read',{threadId:id,includeTurns:false});
    if(thread?.id!==id||thread.ephemeral||thread.parentThreadId||!slug(thread.modelProvider))problem('context');
    const status=thread.status?.type;
    if(deep&&status!=='active'&&status!=='idle')problem('unloaded');
    if(!slug(thread.model))problem('missingModel');
    return {model:thread.model,provider:thread.modelProvider,tier:thread.serviceTier,parentEffort:thread.reasoningEffort||null,
      running:status==='active',session:thread.sessionId??null,recency:thread.recencyAt??null};
  }
  async function latest(client,id){
    const page=await client.call('thread/turns/list',{threadId:id,limit:1,sortDirection:'desc',
      itemsView:'notLoaded',deferImages:true});
    const last=page?.data?.[0];
    if(!slug(last?.id)||last.automationKind!=null||!['completed','inProgress'].includes(last.status))problem('context');
    return {turn:last.id,running:last.status==='inProgress'};
  }
  async function source(client,id){
    // Fetch both headers concurrently. No history bodies or polling while
    // the assistant is streaming. A transition between the two reads is stale.
    const [meta,last]=await Promise.all([metadata(client,id,true),latest(client,id)]);
    if(meta.running!==last.running)problem('stale');
    return {...meta,turn:last.turn};
  }
  async function confirm(client,id,before){
    const now=await source(client,id);
    // Normal tool results and progress advance updatedAt/itemsRevision in the
    // SAME turn. They must not starve predictions during long-running work.
    if(now.turn!==before.turn||now.running!==before.running||now.model!==before.model||
       now.provider!==before.provider||now.session!==before.session||
       (before.running&&now.recency!==before.recency))problem('stale');
  }
  async function sample(client,value,presets,signal,live=()=>true,meter,describeImages){
    const start=Date.now(),req=validate(value);
    if(req.engine!=='deep'||req.first)problem('format');
    function guard(){
      if(signal.aborted)problem('cancel');
      if(!live())problem('stale');
    }
    guard();
    const id=req.id;
    const meta=await source(client,id);
    guard();
    let vision,notes;
    if(describeImages){
      vision=await describeImages(meta);
      guard();
      notes=rules.descriptions(vision?.descriptions);
      // An attachment read can outlast a turn or a model switch.
      await confirm(client,id,meta);
      guard();
    }
    const input=compose(req,[],presets,meta.running,notes);
    // No model override, no thread/start or turn/start. The parent model and
    // provider are inherited by Codex. High is a request, not an attestation.
    const result=await client.call('thread/sample',{threadId:id,expectedTurnId:meta.turn,
      ...(meta.running?{allowInProgressTurn:true}:{}),prompt:input.prompt,
      effort,disableMcp:true,interruptOnCancel:true});
    if(result?.sourceTurnId!==meta.turn||(result.sourceThreadId&&result.sourceThreadId!==id))problem('stale');
    // A delivered response has already used tokens, even when confirmation
    // later rejects the suggestion or the text cannot be parsed.
    const tier=result.serviceTier??meta.tier;
    const cost=usage(result,meta.model,tier);
    if(meter){
      meter.record({id,turn:meta.turn,key:result.responseId,model:meta.model,tier,usage:cost});
      if(meta.provider==='openai')client.refreshLimits?.(id,meter.limit);
    }
    guard();
    await confirm(client,id,meta);
    guard();
    let resultText;
    try{resultText=parse(result.text,req)}
    catch{resultText={choices:[],question:'未获得有效建议',invalid:true}}
    return {scene:input.scene,...resultText,model:meta.model,effort,engine:req.engine,usage:cost,
      ...(vision?{visionUsage:vision.usage}:{}),
      ...(meta.running?{snapshot:meta}:{}),
      inherited:true,parentEffort:meta.parentEffort,overrideUncertain:meta.parentEffort!=='high',
      rounds:null,elapsed:Date.now()-start};
  }
  return {slug,usage,primaryLimit,metadata,sample,confirm,effort,errorKind};
}
module.exports={...createSampler(require('./prompts.cjs'),require('../usage.cjs').estimateUSD),createSampler};
