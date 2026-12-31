'use strict';
// Executed in the packaged desktop renderer. Read only already-initialized
// modules. No patching of host factories, flags, exports or native predictions.
function createDesktop(rules,sampler,loadEntry){
  const {problem}=rules;
  let atom;
  async function runtime(){
    if(loadEntry)return loadEntry();
    const assets=Array.from(document.querySelectorAll('script[type="module"][src]'),s=>s.src).reverse();
    for(const src of assets){
      if(!/^app:\/\/-\/assets\/\d+\.[a-f0-9]+\.js$/.test(src)&&
         !/^codex-frame:\/\/prod\/desktop-frame\/assets\/\d+\.[a-f0-9]+\.js$/.test(src))continue;
      try{
        const cached=(await import(src)).__webpack_require__;
        if(cached?.m&&cached.c)return cached;
      }catch{}
    }
    problem('desktop');
  }
  async function requestAtom(){
    if(atom)return atom;
    const loaded=await runtime(),matches=[];
    for(const key of Object.keys(loaded.c)){
      const factory=loaded.m[key];
      if(typeof factory!=='function')continue;
      const source=Function.prototype.toString.call(factory);
      if(!source.includes('AppServerRequestClient is missing a message dispatcher')||
         !source.includes('addRequestLifecycleListener')||!source.includes('sendRequest('))continue;
      const exports=loaded.c[key]?.exports;
      if(exports)matches.push(...Object.values(exports).filter(x=>x&&typeof x==='object'));
    }
    if(matches.length!==1)problem('desktop');
    atom=matches[0];
    return atom;
  }
  function fiberOf(el){
    const key=Object.keys(el).find(k=>k.startsWith('__reactFiber$'));
    let f=el[key],top=f;
    while(top?.return)top=top.return;
    if(f?.alternate&&top?.alternate&&top.stateNode?.current===top.alternate)f=f.alternate;
    return f;
  }
  function scopeOf(editor,id){
    for(let el=editor;el;el=el.parentElement){
      const fiber=fiberOf(el);
      if(!fiber)continue;
      const match=v=>v?.scope?.__scopeBrand==='ComposerScope'&&typeof v.get==='function'&&
        (id===undefined||(v.value?.kind==='local'&&v.value.conversationId===id&&(!v.value.hostId||v.value.hostId==='local')));
      for(let f=fiber,i=0;f&&i<110;f=f.return,i++){
        const p=f.memoizedProps;
        for(const x of [p?.scope,p?.value,p?.composerScope])if(match(x))return x;
        for(let hook=f.memoizedState,j=0;hook&&j<128;hook=hook.next,j++){
          const value=hook.memoizedState;
          if(match(value))return value;
          if(Array.isArray(value)&&match(value[0]))return value[0];
        }
        for(const row of f.updateQueue?.memoCache?.data||[]){
          if(Array.isArray(row)){const x=row.find(match);if(x)return x}
        }
      }
      break;
    }
    return null;
  }
  const composer='[data-codex-composer-root]';
  function readComposer(editor,root,read){
    for(let el=editor;el;el=el.parentElement){
      const first=fiberOf(el);
      for(let f=first,n=0;f&&n<110;f=f.return,n++){
        if(f.stateNode===root||f.stateNode?.matches?.(composer))break;
        const result=read(f.memoizedProps);
        if(result!==undefined)return result;
      }
      if(first||el===root)break;
    }
  }
  function inputOf(editor,root){
    // Only read the native input's attachment presenter, never img elements
    // that could belong to earlier messages, tools or other editors.
    return readComposer(editor,root,p=>{
      const input=p?.input;
      if(input?.view&&typeof input.view==='object'&&input.status&&'attachments' in input.view)return input;
    });
  }
  function selectedModel(editor){
    const root=editor.closest(composer);
    if(!root||root.dataset?.modelPickerPending==='true')return null;
    // Read the native model identifier, never a translated picker label.
    // A pending switch can still expose the previous model. Stop the walk
    // in that case, including when a parent still carries the old settings.
    return readComposer(editor,root,p=>{
      const area=p?.input?.area;
      if(area){
        if(p.input.status?.conversationId!=null||area.modelChangePending||area.modeControls?.isLoading)return null;
        if(area.modelSlug!=null)return rules.modelSlug(area.modelSlug)?area.modelSlug:null;
      }
      if(!p?.settings||!('activeCollaborationMode' in p)||!('modeControls' in p))return;
      if(p.modelChangePending||p.settings.isLoadingForSubmit||p.modeControls?.isLoading)return null;
      const model=p.activeCollaborationMode?.settings?.model??p.settings.modelSettings?.model;
      return rules.modelSlug(model)?model:null;
    })??null;
  }
  // A new-thread panel can sit above an existing conversation. Resolve it
  // before looking at any ancestor or URL thread id. Keep its identity local.
  // undefined = ordinary composer, null = explicitly ineligible.
  function firstDraft(editor){
    const input=inputOf(editor,editor.closest(composer));
    if(input?.status.conversationId!=null)return;
    const scope=scopeOf(editor),v=scope?.value;
    const {area,projects,status}=input||{};
    const pending=v?.kind==='local'&&v.conversationId==null&&v.placement==='main'&&
      typeof v.clientThreadId==='string'&&v.clientThreadId.startsWith('client-new-thread:');
    if(!pending&&v?.kind!=='new'&&projects?.isNew!==true)return;
    if(!pending&&v&&(v.kind!=='new'||!['home','panel'].includes(v.entrypoint)))return null;
    if(!pending&&projects?.isNew===false)return null;
    if(v?.conversationId!=null||v?.persistentWorkspace?.session?.conversationId!=null||
       v?.cloudOnly||v?.cloudThreadPrototype||v?.initialChatGptConversationId||
       projects?.hasRemoteProject||projects?.cloudThreadPrototypeSelected||
       (area?.composerMode!=null&&!['local','worktree'].includes(area.composerMode))||
       [v?.hostId,v?.remoteExecutionHostId,area?.executionTargetHostId,projects?.hostId].some(h=>h!=null&&h!=='local')||
       status?.isResponseInProgress||area?.isThreadHistoryLoading||area?.isResumePending)return null;
    return scope?.node&&typeof scope.node==='object'?scope.node:scope??editor;
  }
  function attachments(editor,root,id){
    const input=inputOf(editor,root);
    if(input){
      if((input.status.conversationId??null)!==id||input.status.hasPendingAttachmentContent)problem('image');
      const props=input.view.attachments?.props;
      if(input.view.shouldRenderAttachments===false)return null;
      if(props)return props;
    }
    // Alternate layout: walk from the attachment row to its own presenter.
    for(const row of root.querySelectorAll('[data-composer-attachments-row],[data-composer-attachments-scroll-container]')){
      if(row.closest(composer)!==root)continue;
      for(let f=fiberOf(row),n=0;f&&n<50;f=f.return,n++){
        if(f.stateNode===root)break;
        const p=f.memoizedProps;
        if(Array.isArray(p?.pendingFileAttachments)&&p.pendingFileAttachments.some(file=>file?.imagePreviewSrc))problem('image');
        if(Array.isArray(p?.shownImages)&&typeof p.handleRemoveImage==='function')return p;
      }
      if(row.querySelector('img,[data-appshot-capture-request-id]'))problem('image');
    }
    return null;
  }
  function localImage(src){
    if(typeof src!=='string')return false;
    if(/^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,[a-z0-9+/]/i.test(src))return true;
    const origin=globalThis.location?.origin;
    return origin&&origin!=='null'&&src.startsWith('blob:'+origin+'/');
  }
  function images(editor,id,draftSource){
    const root=editor.closest(composer);
    // Re-read after every async boundary, even if the attachment ID did not
    // change. The native image editor can replace pixels under the same ID.
    return ()=>{
      if(!root||!editor.isConnected||editor.closest(composer)!==root)problem('stale');
      if(id==null&&(id!==null||!draftSource||firstDraft(editor)!==draftSource))problem('stale');
      const p=attachments(editor,root,id);
      if(!p)return [];
      if((p.conversationId??null)!==id||!Array.isArray(p.shownImages))problem('image');
      if(!p.shownImages.length)return [];
      if((id!==null&&!scopeOf(editor,id))||(p.currentLocalExecutionHostId&&p.currentLocalExecutionHostId!=='local')||
         (p.fileAttachmentExecutionHostId&&p.fileAttachmentExecutionHostId!=='local'))problem('image');
      const order=new Map(Array.isArray(p.attachmentOrder)?p.attachmentOrder.map((key,i)=>[key,i]):[]);
      const ids=new Set();
      const items=p.shownImages.map(image=>{
        if(!image||!['idle','ready',undefined].includes(image.uploadStatus))problem('image');
        const {id}=image,src=localImage(image.src)?image.src:image.uploadSrc;
        if(typeof id!=='string'||!id||ids.has(id)||!localImage(src))problem('image');
        ids.add(id);
        return {id,src,rank:order.get(JSON.stringify(['image',id]))??Infinity};
      });
      return items.sort((a,b)=>a.rank-b.rank).map(({id,src})=>({id,src}));
    };
  }
  async function connection(editor,id,signal,live){
    let scope=scopeOf(editor,id);
    if(!scope)problem('desktop');
    const binding=await requestAtom();
    if(signal.aborted)problem('cancel');
    if(!live())problem('stale');
    scope=scopeOf(editor,id);
    if(!scope)problem('stale');
    const client=scope.get(binding,'local');
    if(client?.hostId!=='local'||typeof client.sendRequest!=='function'||
       typeof client.addRequestLifecycleListener!=='function')problem('desktop');
    function current(){
      if(client.disposed===true||client.hostId!=='local'||!live())return false;
      const next=scopeOf(editor,id);
      if(next===scope)return true;
      // A progress render can replace the wrapper without changing the client.
      // Rebind only within the same local conversation and the very same client.
      try{if(!next||next.get(binding,'local')!==client)return false}catch{return false}
      scope=next;
      return true;
    }
    // sample() checks current() at every async boundary, including just before
    // sending the prompt. Do not walk the editor and React tree again per RPC.
    // A native Steer can add a new user instruction without changing the turn
    // id. Observe just the local request header while a suggestion is live.
    function watch(invalidate){
      return client.addRequestLifecycleListener(event=>{
        if(event.type!=='started'||event.hostId!=='local'||
           !['turn/steer','turn/addUserMessage','turn/start','thread/rollback'].includes(event.method))return;
        if((event.params?.threadId??event.conversationId)===id)invalidate();
      });
    }
    function refreshLimits(threadId,publish){
      if(threadId!==id||client.disposed||client.hostId!=='local'||!publish)return;
      const stamp=Date.now();
      // Read once after a response. Never await this on the prediction path.
      try{
        Promise.resolve(client.sendRequest('account/rateLimits/read',
          {threadId,excludeResetCreditDetails:true},{timeoutMs:5000,coalesce:false})).then(data=>{
          const value=sampler.primaryLimit(data);
          if(value)publish({...value,stamp});
        }).catch(()=>{});
      }catch{}
    }
    return {current,watch,refreshLimits,call:async(method,params)=>{
      if(!['thread/read','thread/turns/list','thread/sample'].includes(method)||
         params.threadId!==id||client.disposed===true||client.hostId!=='local')problem('stale');
      if(signal.aborted)problem('cancel');
      const sampling=method==='thread/sample';
      const options={timeoutMs:sampling?36000:6500,coalesce:false};
      let remove,requestId,canceled=false;
      function interrupt(){
        if(canceled||requestId==null)return;
        canceled=true;
        // Cancellation uses the id assigned by this specific host request,
        // never a source turn id. It cannot interrupt the user's real turn.
        try{
          Promise.resolve(client.sendRequest('thread/sample/cancel',{requestId},{timeoutMs:6000})).catch(()=>{});
        }catch{}
      }
      if(sampling){
        const tag='lens-input-'+crypto.randomUUID();
        options.clientUserMessageId=tag;
        remove=client.addRequestLifecycleListener(event=>{
          if(event.hostId!=='local'||event.method!==method||event.clientUserMessageId!==tag)return;
          if(event.type==='started'){
            requestId=event.id;
            if(signal.aborted)interrupt();
          }
          if(event.type==='timed-out')interrupt();
        });
        signal.addEventListener('abort',interrupt,{once:true});
      }
      try{
        const result=await client.sendRequest(method,params,options,signal);
        if(signal.aborted&&!sampling)problem('cancel');
        return result;
      }catch(e){
        if(signal.aborted||e?.name==='AbortError')problem('cancel');
        if(!current())problem('stale');
        const code=sampler.errorKind(e?.message);
        if(code==='timeout')interrupt();
        problem(code);
      }finally{
        remove?.();
        signal.removeEventListener('abort',interrupt);
      }
    }};
  }
  return {
    firstDraft,selectedModel,images,
    // Monitor new instructions even when the compact reader is running
    // against an earlier persisted snapshot of the same turn.
    async model(editor,id,signal,live,observe){
      if(!id)problem('context');
      const client=await connection(editor,id,signal,live);
      observe?.(client.watch);
      const meta=await sampler.metadata(client,id);
      if(!client.current())problem('stale');
      return {model:meta.model,provider:meta.provider};
    },
    async generate(editor,value,presets,signal,live,observe,meter,describeImages){
      if(!value?.id)problem('context');
      const client=await connection(editor,value.id,signal,live);
      observe?.(client.watch);
      return sampler.sample(client,value,presets,signal,client.current,meter,describeImages);
    },
    async confirm(editor,id,source,signal,live){
      const client=await connection(editor,id,signal,live);
      await sampler.confirm(client,id,source);
      if(signal.aborted)problem('cancel');
      if(!client.current())problem('stale');
    }
  };
}
module.exports={createDesktop};
