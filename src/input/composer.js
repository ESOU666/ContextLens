(function installInput(scope,snapshot,optionsData,desktop){
  'use strict';
  const {nonce,defaults,css,imageBudget}=optionsData;
  if(typeof scope!=='function'||!window.__lensInputRequest)return;
  const compose='[data-codex-composer-root]',slot='[data-context-lens-input]';
  const plus='[data-composer-navigation-target="add-context"]',permissions='[data-composer-navigation-target="permissions"]';
  const controls=plus+','+permissions,tools=controls+',[data-composer-navigation-target="reasoning"]';
  const fields='[data-composer-input] :is([contenteditable="true"],textarea),.ProseMirror[contenteditable="true"],textarea[data-codex-composer]';
  const glyph='<svg width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" viewBox="0 0 24 24" aria-hidden="true"><path d="m4 16 9.5-9.5a2.12 2.12 0 0 1 3 3L7 19l-4 1zM12 8l3 3M6 3v5M3.5 5.5h5M18.5 13v7M15 16.5h7"/></svg>';
  const labels={next:'猜下一句',append:'接着写',rewrite:'理清问题'};
  const engines={deep:'深度上下文',compact:'精简上下文'};
  const errors={
    settings:'场景设置无效或不可读',changed:'场景已在别处更改',cancel:'已取消',busy:'请求处理中',
    startup:'无法连接内置 Codex',unsupported:'当前 Codex 不支持此请求',quota:'额度不足或请求过于频繁',
    login:'Codex 未登录',network:'未能连接模型',timeout:'请求超时',context:'无法读取会话上下文',noHistory:'暂无可参考的对话',
    provider:'供应商不匹配',model:'生成失败',unloaded:'本地会话未加载',desktop:'无法连接本地会话',
    missingModel:'会话模型不可用或不匹配',active:'执行中采样不可用',
    stale:'草稿或会话已变化',sensitive:'检测到疑似密钥或口令',empty:'草稿为空',large:'内容过长',
    output:'未获得有效建议',format:'输入格式无效或超出限制',editor:'无法读取输入框',
    rich:'暂不支持此引用、链接或格式',composition:'输入法组字中',
    image:'图片未就绪或无法读取',imageSize:'图片过大，请减少图片或裁剪后再试',
    imageRead:'未获得完整的读图结果，请重试'
  };
  const composing=new WeakSet(),owners=new WeakMap(),preferences=new Map();
  const dirty=new Set(),watched=new WeakMap();
  let current=null,serial=0,queued=false,scanAll=false,sheet;
  const visible=e=>!!e?.isConnected&&!!e.getClientRects().length&&getComputedStyle(e).visibility!=='hidden'&&!e.closest('[inert],[hidden],[aria-hidden="true"]');
  const own=(root,selector)=>Array.from(root.querySelectorAll(selector)).filter(e=>e.closest(compose)===root&&visible(e));
  function editorFor(root){
    const editors=own(root,fields);
    return editors.find(e=>e===document.activeElement)||editors[0];
  }
  function identity(root,editor){
    const ids=new Set();
    for(const field of own(root,'[data-above-composer-conversation-id]')){
      const id=field.dataset.aboveComposerConversationId;
      if(/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id))ids.add(id);
    }
    const draft=desktop.firstDraft(editor);
    if(draft!==undefined){
      const assigned=[root.dataset.conversationId,root.dataset.threadId].some(id=>id&&!id.startsWith('client-new-thread:'));
      return ids.size||assigned?null:draft;
    }
    for(const el of [editor,...own(root,tools)]){
      const id=scope(el)?.id;
      if(id)ids.add(id);
    }
    return ids.size===1?[...ids][0]:null;
  }
  function live(s,synced=false){
    if(s!==current||location.href!==s.url||!visible(s.editor)||s.editor.closest(compose)!==s.root||
       editorFor(s.root)!==s.editor||identity(s.root,s.editor)!==s.source)return false;
    // A reply or IME commit can arrive before the scheduled toolbar render.
    // Reattach only after checking the original editor and conversation.
    if(!s.anchor.isConnected&&s.source){
      if(!synced)syncRoot(s.root);
      const replacement=own(s.root,slot).find(b=>owners.get(b)?.root===s.root);
      if(!replacement)return false;
      s.anchor.setAttribute('aria-expanded','false');
      s.anchor=replacement;
      replacement.setAttribute('aria-expanded','true');
      position(s);
    }
    return visible(s.anchor)&&s.anchor.closest(compose)===s.root;
  }
  function notify(op,seq,value,rev){
    window.__lensInputRequest(JSON.stringify({op,seq,value,rev,nonce}));
  }
  const dollars=usd=>!Number.isFinite(usd)?'—':usd>0&&usd<0.0001?'<$0.0001':'$'+usd.toFixed(usd<1?4:2);
  // The ring receives the two receipts separately. Combine only for the
  // panel, including when the source model's USD estimate arrives later.
  function totalUsage(data){
    const a=data.usage,b=data.visionUsage;
    if(!b||!a)return a;
    return Object.fromEntries(['input','cached','fresh','output','usd'].map(k=>[k,
      Number.isFinite(a[k])&&Number.isFinite(b[k])?a[k]+b[k]:null]));
  }
  function refreshRing(){window.__contextLens?.refresh?.()}
  function meter(s){
    return {
      record(value){
        // Price feedback may arrive before or after the preview. Never
        // regenerate, replace a newer answer, or wait for the receipt.
        if(s!==current){notify('receipt',++serial,value);return}
        ask(s,'receipt',value,data=>{
          value.usage.usd=data.usd??null;
          if(s.results?.usage===value.usage){
            const field=s.$('.usd');
            if(field)field.textContent=dollars(totalUsage(s.results).usd);
          }
          refreshRing();
        });
      },
      limit(value){notify('limit',++serial,value);refreshRing()}
    };
  }
  function ask(s,op,value,cb){
    const seq=++serial;
    const inference=op==='generate'||op==='describe';
    const twoSteps=op==='generate'&&value.first&&value.engine==='deep'&&value.images?.length;
    const timer=setTimeout(()=>{
      if(s.jobs.delete(seq)&&s===current){
        if(inference)notify('cancel',seq);
        cb({error:'timeout'});
      }
    },twoSteps?220000:inference?120000:op==='receipt'?30000:4500);
    s.jobs.set(seq,{timer,cb,op});
    notify(op,seq,value,s.rev);
  }
  window.__contextLensInput=(seq,data)=>{
    const s=current,job=s?.jobs.get(seq);
    if(!job)return;
    clearTimeout(job.timer);s.jobs.delete(seq);
    if(!live(s))return close();
    job.cb(data);
  };
  function unwatch(s){
    s.unwatch?.();
    s.unwatch=null;
  }
  const watchPreview=s=>s.results?.snapshot||s.results?.engine==='compact';
  function cancel(s,keepPreview=false){
    // Cancelling a refresh can leave the previous candidate on screen.
    // Keep its native Steer invalidation until the preview is discarded.
    if(!keepPreview||!watchPreview(s))unwatch(s);
    s.check?.abort();s.check=null;
    s.operation?.abort();s.operation=null;
    for(const [seq,job] of s.jobs){
      if(job.op!=='generate'&&job.op!=='describe')continue;
      clearTimeout(job.timer);s.jobs.delete(seq);
      notify('cancel',seq);
    }
    s.busy=false;
  }
  function close(focus=false){
    const s=current;
    if(!s)return;
    current=null;
    cancel(s);
    for(const job of s.jobs.values())clearTimeout(job.timer);
    s.jobs.clear();
    if(s.frame)cancelAnimationFrame(s.frame);
    if(s.imeFrame)cancelAnimationFrame(s.imeFrame);
    if(s.draftFrame)cancelAnimationFrame(s.draftFrame);
    s.edits?.disconnect();
    stopImages(s);
    s.observer.disconnect();s.anchor.setAttribute('aria-expanded','false');s.box.remove();
    if(focus&&visible(s.editor))s.editor.focus({preventScroll:true});
  }
  // A single layout pass covers all updates in this frame.
  function position(s,showResult=false,moved=false){
    if(s!==current||(s.pin&&!moved&&!showResult))return;
    // A background WebView can defer animation frames indefinitely. Position
    // the first render immediately, then coalesce subsequent updates.
    if(!s.box.style.top){place(s);return}
    if(showResult)s.reveal=true;
    if(s.frame)return;
    s.frame=requestAnimationFrame(()=>{
      s.frame=0;
      if(current!==s)return;
      place(s);
      if(s.reveal){s.reveal=false;reveal(s)}
    });
  }
  function place(s){
    const w=s.box.offsetWidth;
    if(s.pin){
      // Hold the title in place as suggestions or settings grow. Scroll the
      // body in the space below it, keeping the footer inside the viewport.
      const y=bounded(s.pin.y,innerHeight,246);
      s.panel.style.maxHeight=(innerHeight-y-10)+'px';
      s.box.style.left=bounded(s.pin.x,innerWidth,w)+'px';
      s.box.style.top=y+'px';
      return;
    }
    const a=s.root.getBoundingClientRect(),b=s.anchor.getBoundingClientRect();
    const top=a.top-18,bottom=innerHeight-a.bottom-18;
    const above=top>=bottom,space=above?top:bottom;
    s.panel.style.maxHeight=Math.min(innerHeight-20,Math.max(246,space))+'px';
    const h=s.box.offsetHeight;
    s.box.style.left=bounded(b.left+b.width/2-42,innerWidth,w)+'px';
    s.box.style.top=bounded(above?a.top-h-8:a.bottom+8,innerHeight,h)+'px';
  }
  function bounded(value,space,size){
    return Math.max(10,Math.min(space-size-10,value));
  }
  function draggable(s){
    const header=s.$('header');
    let drag;
    header.onpointerdown=e=>{
      if(!e.isTrusted||!e.isPrimary||e.button!==0||e.target.closest('button'))return;
      e.preventDefault(); // Keep the native selection and focus.
      const r=s.box.getBoundingClientRect();
      header.setPointerCapture(e.pointerId);
      drag={id:e.pointerId,x:e.clientX,y:e.clientY,r};
      header.classList.add('dragging');
    };
    header.onpointermove=e=>{
      if(e.pointerId!==drag?.id||s!==current)return;
      const dx=e.clientX-drag.x,dy=e.clientY-drag.y;
      if(!dx&&!dy&&!s.pin)return;
      if(!s.pin)s.observer.disconnect();
      const {r}=drag;
      s.pin={x:bounded(r.x+dx,innerWidth,r.width),y:bounded(r.y+dy,innerHeight,r.height)};
      position(s,false,true);
    };
    header.onpointerup=header.onpointercancel=header.onlostpointercapture=e=>{
      if(e.pointerId!==drag?.id)return;
      drag=null;
      header.classList.remove('dragging');
      if(header.hasPointerCapture(e.pointerId))header.releasePointerCapture(e.pointerId);
    };
  }
  // Attach beside the two controls, never inside a native button or menu trigger.
  function toolbar(root){
    const items=own(root,controls);
    if(items.length!==2||!items[0].matches(plus)||!items[1].matches(permissions))return;
    const [add,access]=items;
    if(add.contains(access))return;
    let left=add;
    while(!left.parentElement.contains(access))left=left.parentElement;
    const row=left.parentElement;
    if(row.closest('button,[role="button"]'))return;
    return {add,access,left,row};
  }
  function fits({add,access,row},pen){
    const a=add.getBoundingClientRect(),b=pen.getBoundingClientRect(),c=access.getBoundingClientRect();
    return a.width>0&&b.width>0&&c.width>0&&a.right<=b.left+1&&b.right<=c.left+1&&
      b.bottom>Math.max(a.top,c.top)&&b.top<Math.min(a.bottom,c.bottom)&&
      (!row.clientWidth||row.scrollWidth<=row.clientWidth+1);
  }
  function removePen(b){
    // The host may rebuild the toolbar in the same render. Decide whether
    // the panel is still attached after reconciling the entire composer.
    owners.delete(b);
    b.remove();
  }
  function detach(root){
    if(current?.root===root)close();
    const watch=watched.get(root);
    watch?.style.disconnect();
    watch?.size.disconnect();
    watched.delete(root);
    dirty.delete(root);
    for(const b of root.querySelectorAll(slot))if(owners.get(b)?.root===root)removePen(b);
  }
  function syncRoot(root){
    if(!root.isConnected||!root.matches(compose))return detach(root);
    if(!watched.has(root)){
      // Scope style monitoring to this composer, away from the message stream.
      const style=new MutationObserver(records=>{
        if(dirty.has(root)||scanAll)return;
        if(records.some(({target})=>target.matches(controls)||
          (target.firstElementChild&&!owners.has(target)&&!target.closest(fields)&&target.querySelector(controls))))schedule(root);
      });
      style.observe(root,{subtree:true,attributes:true,attributeFilter:['style','class']});
      const size=new ResizeObserver(()=>schedule(root));
      size.observe(root);
      watched.set(root,{style,size});
    }
    const pair=toolbar(root);
    const ready=pair&&editorFor(root);
    let existing;
    for(const b of root.querySelectorAll(slot)){
      if(b.closest(compose)!==root)continue;
      if(!existing&&ready&&owners.get(b)?.add===pair.add&&b.previousElementSibling===pair.left)existing=b;
      else removePen(b);
    }
    if(!ready)return;
    if(existing){if(!fits(pair,existing))removePen(existing);return}
    const b=document.createElement('button');
    b.type='button';b.dataset.contextLensInput='';b.innerHTML=glyph;
    b.title='输入助手  ⌃⇧J';b.setAttribute('aria-label','Context Lens 输入助手');
    b.setAttribute('aria-haspopup','dialog');b.setAttribute('aria-expanded','false');
    b.style.cssText='display:inline-flex;align-self:center;align-items:center;justify-content:center;flex:0 0 28px;width:28px;height:28px;padding:0;border:0;border-radius:50%;background:transparent;color:inherit;opacity:.8;cursor:pointer;-webkit-app-region:no-drag';
    b.onpointerenter=()=>b.style.background='color-mix(in srgb,currentColor 8%,transparent)';
    b.onpointerleave=()=>b.style.background='transparent';
    b.onmousedown=e=>e.preventDefault();
    b.onclick=e=>{if(e.isTrusted){e.preventDefault();e.stopPropagation();toggle(root,b)}};
    owners.set(b,{root,add:pair.add});
    pair.left.after(b);
    if(!fits(pair,b))removePen(b);
  }
  function sync(){
    queued=false;
    const roots=scanAll?document.querySelectorAll(compose):dirty;
    for(const root of roots)syncRoot(root);
    if(current&&(scanAll||dirty.has(current.root))&&!live(current,true))close();
    dirty.clear();scanAll=false;
  }
  function schedule(root){
    if(root)dirty.add(root);else scanAll=true;
    if(!queued){queued=true;requestAnimationFrame(sync)}
  }
  function element(tag,cls,text){
    const el=document.createElement(tag);
    if(cls)el.className=cls;
    if(text!=null)el.textContent=text;
    return el;
  }
  function action(text,cls,fn){
    const b=element('button',cls,text);b.type='button';
    b.onclick=e=>{if(e.isTrusted)fn()};return b;
  }
  function options(select,rows,index,auto=false){
    select.replaceChildren();
    if(auto)select.add(new Option('自动判断','-1'));
    rows.forEach((r,i)=>select.add(new Option(r.name,String(i))));
    select.value=String(index);
  }
  function message(s,text='',error=false){
    const status=s.$('.status');
    status.textContent=text;
    status.dataset.error=error;
    position(s);
  }
  function problem(s,code){message(s,errors[code]||errors.model,true)}
  function stopImages(s){
    s.photoWatch?.disconnect();
    if(s.photoFrame)cancelAnimationFrame(s.photoFrame);
    s.photoFrame=0;s.photoWatch=null;s.photoRead=null;s.photos=[];
  }
  // The model picker and attachments are siblings of the editor. Recheck
  // them at async boundaries even if the editor text itself did not change.
  function checkInputs(s){
    if(!s.photoRead)return false;
    let changed=false;
    if(s.first){
      const model=desktop.selectedModel(s.editor);
      if(model!==s.selectedModel){
        s.selectedModel=model;
        if(s.engine==='deep'){
          changed=s.busy||!!s.results;
          if(changed)resetResults(s);
          refresh(s);
        }
      }
    }
    let next=null;
    try{next=s.photoRead()}catch{}
    if(next&&s.photos&&next.length===s.photos.length&&
      next.every(({id,src},i)=>id===s.photos[i].id&&src===s.photos[i].src))return !changed;
    if(!next&&!s.photos)return false;
    const stale=s.busy||s.results;
    s.photos=next;
    resetResults(s);refresh(s);
    if(stale&&next)message(s,'图片已变化');
    return false;
  }
  function watchInputs(s){
    if(!s.source)return;
    s.photoRead=desktop.images(s.editor,s.id,s.first?s.source:null);
    const watch=s.photoWatch=new MutationObserver(records=>{
      if(!s.photoRead||s.photoFrame||!records.some(r=>!s.editor.contains(r.target)))return;
      s.photoFrame=requestAnimationFrame(()=>{
        s.photoFrame=0;
        if(s===current&&s.photoWatch===watch)checkInputs(s);
      });
    });
    const attributeFilter=['src','srcset'];
    if(s.first)attributeFilter.push('data-model-picker-pending','aria-label','aria-busy');
    watch.observe(s.root,{subtree:true,childList:true,characterData:s.first,attributeFilter});
    // An upload can finish without replacing its thumbnail. Recheck on
    // contact with the panel, without an idle timer or image decoding.
    s.panel.addEventListener('pointerenter',()=>{if(s===current)checkInputs(s)});
    checkInputs(s);
  }
  // Decode only on Generate. Redraw to remove metadata and retain a crisp
  // lossless screenshot where possible. Never open paths or remote URLs.
  async function encodePhoto(src,budget,signal){
    let blob;
    if(/^data:image\/(?:png|jpe?g|webp|gif|avif|bmp);base64,/i.test(src)){
      const comma=src.indexOf(','),body=src.slice(comma+1);
      const bytes=Uint8Array.fromBase64?Uint8Array.fromBase64(body):Uint8Array.from(atob(body),c=>c.charCodeAt(0));
      blob=new Blob([bytes],{type:src.slice(5,comma-7)});
    }else if(location.origin!=='null'&&src.startsWith('blob:'+location.origin+'/')){
      blob=await (await fetch(src,{signal,redirect:'error'})).blob();
      if(!/^image\/(?:png|jpe?g|webp|gif|avif|bmp)$/i.test(blob.type))throw Error('image');
    }else throw Error('image');
    const bitmap=await createImageBitmap(blob);
    const canvas=document.createElement('canvas');
    const encode=(type,q)=>new Promise(resolve=>canvas.toBlob(resolve,type,q));
    const fits=b=>b&&b.size>0&&4*Math.ceil(b.size/3)+32<=budget;
    try{
      const {width:w,height:h}=bitmap;
      let scale=Math.min(1,2560/Math.max(w,h),Math.sqrt(4194304/(w*h)));
      for(let pass=0;pass<4;pass++){
        signal.throwIfAborted();
        canvas.width=Math.max(1,Math.round(w*scale));
        canvas.height=Math.max(1,Math.round(h*scale));
        const ctx=canvas.getContext('2d',{alpha:false});
        ctx.fillStyle='white';ctx.fillRect(0,0,canvas.width,canvas.height);
        ctx.imageSmoothingQuality='high';
        ctx.drawImage(bitmap,0,0,canvas.width,canvas.height);
        let out=pass===0?await encode('image/png'):null;
        signal.throwIfAborted();
        if(!fits(out))out=await encode('image/jpeg',pass===0?0.94:0.86);
        if(fits(out)){
          const reader=new FileReader();
          return await new Promise((resolve,reject)=>{
            reader.onload=()=>resolve(reader.result);
            reader.onerror=()=>reject(Error('image'));
            reader.readAsDataURL(out);
          });
        }
        scale*=0.72;
      }
      throw Error('imageSize');
    }finally{bitmap.close();canvas.width=canvas.height=0}
  }
  function resetResults(s){
    cancel(s);
    s.results=null;s.back=null;
    s.$('.results').replaceChildren();
    s.$('.undo').hidden=true;
    message(s);
  }
  function read(s){
    try{
      if(composing.has(s.editor))throw Error('composition');
      s.snap=snapshot(s.editor);
      s.readError=null;
      return true;
    }catch(e){
      s.snap=null;s.readError=e.message;return false;
    }
  }
  function draftState(snap){
    if(!snap)return 'unavailable';
    const {text,start,end}=snap;
    if(start!==end)return text.slice(start,end).trim()?'selection':'whitespace';
    if(!text.trim())return 'empty';
    return text.slice(0,start).trim()?'cursor':'prefix';
  }
  function refresh(s){
    const $=s.$,inSettings=!$('.form').hidden;
    $('.mainbar').hidden=inSettings;
    $('.formbar').hidden=!inSettings;
    if(!inSettings&&!s.snap&&s.readError&&!composing.has(s.editor))problem(s,s.readError);
    else if(!inSettings&&!s.photos)problem(s,'image');
    const state=draftState(s.snap),cursor=state==='cursor'||state==='prefix';
    const able={next:(state==='empty'||cursor)&&(!s.first||!!s.photos?.length),
      append:state==='cursor',rewrite:state==='selection'||cursor};
    $('.tabs').querySelectorAll('button').forEach(b=>{
      b.setAttribute('aria-pressed',String(b.dataset.mode===s.mode));
      b.disabled=!s.source||s.busy||!able[b.dataset.mode];
    });
    const engine=s.engine;
    for(const b of $('.engines').querySelectorAll('button')){
      b.setAttribute('aria-pressed',String(b.dataset.engine===engine));
      b.disabled=!s.source;
    }
    $('.range').hidden=s.first||engine!=='compact';
    $('.history').disabled=!s.id||s.busy||engine!=='compact';
    $('.history').value=String(s.count);
    $('.scene').disabled=s.busy;
    $('.hint').disabled=s.busy;
    $('.pair').disabled=s.busy;
    $('.settings').disabled=s.busy||!s.rows;
    $('.settings').hidden=inSettings;
    const waiting=s.first&&engine==='deep'&&!s.selectedModel;
    $('.generate').disabled=waiting||!s.source||!s.rows||!s.snap||!able[s.mode]||composing.has(s.editor)||!!s.imeFrame||
      !s.photoRead||!s.photos;
    $('.generate').textContent=s.busy?'取消生成':state==='whitespace'?'选区为空':
      s.results?'再写一版':'生成建议';
    const model=engine==='compact'?'GPT-6-Luna':s.first?s.selectedModel:s.results?.model||'会话模型';
    const effort=engine==='compact'?'Max 推理':s.results?.overrideUncertain?'请求高推理':'高推理';
    const stage=engine==='deep'&&s.photos?.length?'Luna Max → ':'';
    $('.model').textContent=waiting?'模型未就绪':s.source?stage+model+' · '+effort:'未关联会话';
    s.panel.classList.toggle('busy',s.busy);
    position(s);
  }
  function changeDraft(s,committed=false){
    if(s!==current||s.applying||s.imeFrame||composing.has(s.editor)||!s.$('.form').hidden)return;
    const stale=s.busy||s.results,oldState=draftState(s.snap);
    const reset=stale||s.back!=null||s.$('.status').textContent;
    if(reset)resetResults(s);
    const ok=read(s);
    if(ok){
      // Ordinary typing only updates the snapshot. ResizeObserver takes care
      // of placement if the composer grows onto a new line.
      const state=draftState(s.snap);
      if(!reset&&state===oldState){
        if(committed)refresh(s);
        return;
      }
      if(state==='empty')s.mode='next';
      else if(state!=='cursor')s.mode='rewrite';
      else if(s.mode==='next')s.mode='append';
      if(stale)message(s,'草稿已变化');
    }
    refresh(s);
  }
  // ProseMirror can commit after the input capture listener, or replace a
  // mark without an input event. Recheck only this editor, once per frame.
  function checkDraft(s){
    if(s!==current||s.applying||s.draftFrame||s.imeFrame||composing.has(s.editor))return;
    s.draftFrame=requestAnimationFrame(()=>{
      s.draftFrame=0;
      if(s===current&&!s.snap?.same())changeDraft(s);
    });
  }
  function insert(s,choice,undo=false){
    if(!live(s))return close();
    if(composing.has(s.editor)||!s.snap?.same())return changeDraft(s);
    const {text,start,end}=s.snap;
    const replace=s.mode==='rewrite'&&start===end;
    const a=replace?0:start,b=replace?text.length:s.mode==='next'?start:end;
    const original=s.snap;
    s.applying=true;
    try{
      const after=undo?s.back.restore(original):original.apply(a,b,choice);
      if(!after){
        if(!s.snap.same(false))changeAfter();
        else message(s,'输入框不支持回填',true);
        return;
      }
      resetResults(s);s.snap=after;
      if(!undo){s.back=original;s.$('.undo').hidden=false}
      message(s,undo?'已恢复':'已填入');
      if(after.text.trim()&&s.mode==='next')s.mode='append';
      if(!after.text.trim())s.mode='next';
      refresh(s);
    }catch{changeAfter()}
    finally{s.applying=false}
    function changeAfter(){
      resetResults(s);read(s);refresh(s);
      message(s,'编辑器已调整草稿',true);
    }
  }
  async function takeChoice(s,data,text){
    if(s!==current||s.busy||s.check||s.results!==data||!checkInputs(s))return;
    if(!data.snapshot||!desktop)return insert(s,text);
    // An active task can finish after preview and before the click. Recheck
    // just the source headers here, never the history or the model response.
    const check=s.check=new AbortController();
    const valid=()=>s.check===check&&s.results===data&&!s.busy&&live(s)&&!composing.has(s.editor)&&s.snap?.same();
    try{
      await desktop.confirm(s.editor,s.id,data.snapshot,check.signal,valid);
      if(valid())insert(s,text);
    }catch(e){
      if(s.check!==check||s!==current)return;
      if(!live(s))return close();
      if(!s.snap?.same())return changeDraft(s);
      const code=['timeout','network','login','desktop','unloaded'].includes(e?.message)?e.message:'stale';
      resetResults(s);problem(s,code);refresh(s);
    }finally{if(s.check===check)s.check=null}
  }
  function display(s,data){
    const target=s.$('.results');
    target.replaceChildren();
    const {text,start,end}=s.snap;
    const selected=start!==end;
    const editing=s.mode==='rewrite';
    const insertion=s.mode==='append'||(editing&&selected);
    if(data.question)target.append(element('div','question',data.question));
    if(!data.choices.length&&!data.question)target.append(element('div','question','暂无建议'));
    for(const choice of data.choices){
      const card=element('article'),caption=element('strong','caption',choice.title),p=element('p'),bar=element('div','actions');
      if(insertion){
        const left=text.slice(0,start),right=text.slice(end);
        p.append(element('span','context',left.length>58?'…'+[...left].slice(-54).join(''):left),
          element('mark','',choice.text),element('span','context',right.length>58?[...right].slice(0,54).join('')+'…':right));
      }else p.textContent=choice.text;
      const copy=action('复制','copy',async()=>{
        if(s!==current||s.results!==data||!checkInputs(s))return;
        try{
          await navigator.clipboard.writeText(choice.text);
          copy.textContent='已复制';
        }
        catch{message(s,'复制失败',true)}
      });
      const take=action(editing?(selected?'替换选段':'替换草稿'):'插入草稿','take',()=>takeChoice(s,data,choice.text));
      take.disabled=s.busy||(s.mode==='next'&&selected);
      if(data.choices.length>1){
        const refine=action('沿此细化','refine',()=>{
          if(s!==current||s.results!==data||!checkInputs(s))return;
          const hint=s.$('.hint');
          hint.value=('沿「'+choice.title+'」的方向写得更清楚。参考这版表达，保留原稿的限制。'+choice.text)
            .slice(0,390).replace(/[\ud800-\udbff]$/,'');
          s.$('.pair').setAttribute('aria-pressed','false');
          hint.focus();hint.setSelectionRange(0,0);
          message(s);
        });
        refine.disabled=s.busy;
        bar.append(refine);
      }
      bar.append(copy,take);
      card.append(caption,p);
      if(choice.caution)card.append(element('div','caution',choice.caution));
      card.append(bar);
      target.append(card);
    }
    if(editing&&data.choices.length){
      const original=element('details');
      original.append(element('summary','','对照原稿'),element('p','',selected?text.slice(start,end):text));
      target.append(original);
    }
    const meta=element('div','meta');
    const rounds=!s.first&&(data.engine||s.engine)==='compact'?'精简 '+data.rounds+' 轮':null;
    meta.append(element('span','',[data.scene,rounds,(data.elapsed/1000).toFixed(1)+' 秒'].filter(Boolean).join(' · ')));
    const u=totalUsage(data);
    if(u){
      const fmt=x=>Number.isFinite(x)?x.toLocaleString('en-US'):'—';
      const rate=u.input&&Number.isFinite(u.cached)?(100*u.cached/u.input).toFixed(1)+'%':'—';
      const stats=element('div','usage');
      for(const [name,v] of [['输入',fmt(u.input)],['缓存',fmt(u.cached)],['命中率',rate],['未缓存',fmt(u.fresh)],['输出',fmt(u.output)]]){
        const col=element('div');col.append(element('span','',name),element('strong','',v));stats.append(col);
      }
      target.append(stats);
      meta.append(element('span','usd',dollars(u.usd)));
    }
    target.append(meta);
    position(s,true);
  }
  function reveal(s){
    const main=s.$('.main'),target=s.$('.results');
    if(s.results&&!s.busy&&main.scrollHeight>main.clientHeight)
      main.scrollTop+=target.getBoundingClientRect().top-main.getBoundingClientRect().top-8;
  }
  async function generate(s){
    if(!live(s))return close();
    if(!s.source)return message(s,'未关联会话',true);
    if(s.busy){cancel(s,true);message(s,errors.cancel);refresh(s);if(s.results)display(s,s.results);return}
    if(!s.snap||composing.has(s.editor)||!s.snap.same())return changeDraft(s);
    s.check?.abort();s.check=null;
    const engine=s.engine;
    if(!checkInputs(s)||(s.first&&engine==='deep'&&!s.selectedModel))return;
    const photos=s.photos;
    const next=s.mode==='next'&&engine==='compact'&&!photos.length;
    const {text,start,end}=s.snap;
    const value={id:s.id,mode:s.mode,engine,draft:next?'':text,start:next?0:start,end:next?0:end,
      hint:s.$('.hint').value,scene:Number(s.$('.scene').value),count:engine==='compact'&&!s.first?s.count:0,
      ...(s.first?{first:true}:{}),
      ...(s.first&&engine==='deep'?{selectedModel:s.selectedModel}:{}),
      pair:s.$('.pair').getAttribute('aria-pressed')==='true'};
    const operation=s.operation=new AbortController(),signal=operation.signal;
    const valid=()=>!signal.aborted&&s.operation===operation&&live(s)&&!composing.has(s.editor)&&s.snap?.same()&&checkInputs(s);
    s.busy=true;
    refresh(s);
    if(s.results)display(s,s.results);
    message(s,'正在生成…');
    function finish(data){
      if(signal.aborted||s.operation!==operation)return;
      if(!live(s))return close();
      if(!checkInputs(s))return;
      s.busy=false;s.operation=null;
      if(!s.snap?.same()||composing.has(s.editor))return changeDraft(s);
      if(data.error){
        if(['stale','changed','context','noHistory','active','provider','missingModel','unloaded','desktop'].includes(data.error))
          resetResults(s);
        if(engine==='compact'&&data.error==='missingModel')message(s,'GPT-6-Luna 不可用或不匹配',true);
        else problem(s,data.error);
      }
      else if(data.invalid&&s.results)problem(s,'output');
      else{message(s);s.results=data}
      if(!watchPreview(s))unwatch(s);
      if(s.results)display(s,s.results);
      refresh(s);
    }
    function observe(watch){
      if(signal.aborted||s.operation!==operation)return;
      unwatch(s);
      s.unwatch=watch(()=>{
        if(s!==current)return;
        resetResults(s);problem(s,'stale');refresh(s);
      });
    }
    async function prepare(){
      const images=[];
      let remaining=imageBudget;
      for(const {src} of photos){
        if(!valid())throw Error('stale');
        const budget=Math.floor(remaining/(photos.length-images.length));
        let url;
        try{url=await encodePhoto(src,budget,signal)}
        catch(e){throw Error(e.message==='imageSize'?'imageSize':'image')}
        if(!valid())throw Error('stale');
        remaining-=url.length;
        images.push(url);
      }
      return images;
    }
    async function describeImages({turn,provider}){
      const images=await prepare();
      if(!valid())throw Error('stale');
      message(s,'正在读图…');
      return new Promise((resolve,reject)=>{
        const abort=()=>reject(Error('cancel'));
        signal.addEventListener('abort',abort,{once:true});
        ask(s,'describe',{id:s.id,turn,provider,images},data=>{
          signal.removeEventListener('abort',abort);
          refreshRing();
          if(!valid())return reject(Error('stale'));
          if(data.error)return reject(Error(data.error));
          if(data.descriptions?.length!==photos.length)return reject(Error('imageRead'));
          message(s,'正在生成…');
          resolve(data);
        });
      });
    }
    try{
      if(engine==='deep'&&!s.first){
        if(!desktop)return finish({error:'desktop'});
        const deadline=setTimeout(()=>{
          if(s.operation===operation){cancel(s,true);problem(s,'timeout');refresh(s);if(s.results)display(s,s.results)}
        },photos.length?185000:59000);
        try{finish(await desktop.generate(s.editor,value,s.rows,signal,valid,observe,meter(s),
          photos.length?describeImages:undefined))}
        finally{clearTimeout(deadline)}
        return;
      }
      if(desktop&&!s.first){
        try{
          const {provider}=await desktop.model(s.editor,s.id,signal,valid,observe);
          value.liveModel={provider};
        }
        catch(e){
          if(!['desktop','unloaded','missingModel'].includes(e.message))throw e;
          // The CLI also verifies the provider against the saved thread.
        }
      }
      if(!valid())return finish({error:'stale'});
      if(photos.length)value.images=await prepare();
      if(!valid())return finish({error:'stale'});
      ask(s,'generate',value,data=>{refreshRing();finish(data)});
      delete value.images;
    }catch(e){finish({error:Object.hasOwn(errors,e.message)?e.message:'desktop'})}
  }
  function customize(s){
    cancel(s,true);message(s);
    const $=s.$,form=$('.form');
    $('.main').hidden=true;form.hidden=false;
    $('.brand span').textContent='场景提示词';
    const list=structuredClone(s.rows);
    const picker=$('.preset');
    const fields=['name',...Object.keys(labels)];
    const input=k=>form.querySelector('[name="'+k+'"]');
    let idx=Math.max(0,Number($('.scene').value));
    function show(i){
      idx=i;
      options(picker,list,idx);
      for(const k of fields)input(k).value=list[idx][k];
      const name=input('name');
      name.disabled=idx<defaults.length;
      name.closest('label').hidden=name.disabled;
      $('.remove').hidden=idx<defaults.length;
      $('.reset').hidden=idx>=defaults.length;
      $('.add').disabled=list.length>=16;
      refresh(s);
    }
    const keep=()=>{for(const k of fields)list[idx][k]=input(k).value.trim()};
    picker.onchange=()=>{const i=Number(picker.value);keep();show(i)};
    $('.add').onclick=()=>{keep();list.push({...list[idx],name:'新场景 '+(list.length-defaults.length+1)});show(list.length-1);input('name').select()};
    $('.remove').onclick=()=>{list.splice(idx,1);show(0)};
    $('.reset').onclick=()=>{list[idx]={...defaults[idx]};show(idx)};
    function back(){
      form.hidden=true;$('.main').hidden=false;$('.brand span').textContent='输入助手';
      message(s);
      if(!s.snap?.same())changeDraft(s);
      refresh(s);
    }
    $('.back').onclick=back;
    $('.save').onclick=e=>{
      if(!e.isTrusted)return;
      keep();
      if(list.some(r=>fields.some(k=>!r[k]))||new Set(list.map(r=>r.name)).size!==list.length)
        return problem(s,'settings');
      $('.save').disabled=true;
      ask(s,'save',{rows:list,rev:s.rev},data=>{
        $('.save').disabled=false;
        if(data.error)return problem(s,data.error);
        s.rows=data.rows;s.rev=data.rev;
        options($('.scene'),s.rows,idx,true);
        resetResults(s);back();remember(s);message(s,'已保存');
      });
    };
    show(idx);
  }
  function remember(s){
    if(!s.id)return;
    preferences.set(s.id,s.$('.scene').selectedOptions[0]?.textContent);
    if(preferences.size>100)preferences.delete(preferences.keys().next().value);
  }
  function toggle(root,anchor){
    const same=current?.root===root;
    close();
    const editor=editorFor(root);
    if(same||!editor||composing.has(editor))return;
    const box=element('div');box.id='context-lens-input-panel';
    const shadow=box.attachShadow({mode:'open'});
    if(!sheet){sheet=new CSSStyleSheet();sheet.replaceSync(css)}
    shadow.adoptedStyleSheets=[sheet];
    const dark=document.documentElement.matches('.dark,[data-theme="dark"]')||document.body.matches('.dark,[data-theme="dark"]');
    if(dark||document.documentElement.matches('.light,[data-theme="light"]'))box.style.colorScheme=dark?'dark':'light';
    const panel=element('section');
    panel.setAttribute('role','dialog');panel.setAttribute('aria-label','Context Lens 输入助手');
    // Only fixed UI strings go into this template. Model output, presets and
    // drafts are inserted as text nodes or field values, never as HTML.
    panel.innerHTML='<header><div class="brand">'+glyph+'<span>输入助手</span></div>'+
      '<div class="row"><button class="settings">场景提示词</button><button class="close" aria-label="关闭">×</button></div></header>'+
      '<div class="main"><nav class="tabs" aria-label="输入方式"></nav>'+
      '<nav class="engines" aria-label="上下文模式"></nav>'+
      '<div class="filters">'+
      '<label>场景<select class="scene" aria-label="场景"></select></label>'+
      '<label class="range">参考<select class="history" aria-label="参考对话"></select></label></div>'+
      '<div class="row"><input class="hint" maxlength="400" placeholder="补充方向" aria-label="补充方向" autocomplete="off">'+
      '<button class="pair" aria-pressed="false">给我两个方向</button></div>'+
      '<div class="results"></div></div>'+
      '<div class="form" hidden><div class="row"><div class="chooser"><select class="preset" aria-label="编辑场景"></select></div>'+
      '<button class="add">＋ 新建场景</button></div><label>场景名<input name="name" maxlength="24" autocomplete="off"></label>'+
      '<div class="prompts"></div><div class="note">每种写法单独设置，仅存本机。</div></div>'+
      '<div role="status" aria-live="polite" class="status"></div>'+
      '<footer class="mainbar"><div class="model"></div>'+
      '<div class="actions"><button class="undo" hidden>恢复原稿</button><button class="primary generate" disabled>生成建议</button></div></footer>'+
      '<footer class="formbar" hidden><button class="reset">恢复默认</button><button class="remove danger" hidden>删除场景</button>'+
      '<div class="actions"><button class="back">取消</button><button class="primary save">保存并使用</button></div></footer>';
    const $=q=>panel.querySelector(q);
    for(const count of [8,16,32])$('.history').add(new Option('最近 '+count+' 轮',String(count)));
    shadow.append(panel);
    document.body.append(box);
    const source=identity(root,editor),id=typeof source==='string'?source:null,first=!!source&&!id;
    const s=current={source,id,first,editor,root,anchor,box,panel,$,url:location.href,jobs:new Map(),
      observer:new ResizeObserver(()=>position(s)),busy:false,mode:'next',count:16,engine:'deep',photos:[]};
    anchor.setAttribute('aria-expanded','true');
    s.observer.observe(panel);s.observer.observe(root);
    draggable(s);
    if(!(editor instanceof HTMLTextAreaElement)){
      s.edits=new MutationObserver(()=>checkDraft(s));
      s.edits.observe(editor,{subtree:true,childList:true,characterData:true});
    }
    for(const [mode,label] of Object.entries(labels)){
      const b=action(label,'',()=>{
        if(mode===s.mode)return;
        resetResults(s);s.mode=mode;refresh(s);
      });
      b.dataset.mode=mode;
      $('.tabs').append(b);
      const l=element('label','',label),t=element('textarea');
      t.name=mode;t.rows=2;t.maxLength=800;l.append(t);$('.prompts').append(l);
    }
    for(const [engine,label] of Object.entries(engines)){
      const b=action(label,'',()=>{
        if(s.engine===engine)return;
        const wasBusy=s.busy;
        resetResults(s);
        s.engine=engine;
        refresh(s);
        if(wasBusy)message(s,errors.cancel);
      });
      b.dataset.engine=engine;
      $('.engines').append(b);
    }
    $('.close').onclick=()=>close(true);
    $('.generate').onclick=e=>{if(e.isTrusted)generate(s)};
    $('.scene').onchange=()=>{remember(s);resetResults(s);refresh(s)};
    $('.history').onchange=()=>{
      const n=Number($('.history').value);
      s.count=n;
      resetResults(s);refresh(s);
    };
    $('.pair').onclick=()=>{
      const b=$('.pair');
      b.setAttribute('aria-pressed',String(b.getAttribute('aria-pressed')!=='true'));
      resetResults(s);refresh(s);
    };
    $('.undo').onclick=e=>{if(e.isTrusted&&s.back)insert(s,null,true)};
    $('.settings').onclick=()=>customize(s);
    panel.addEventListener('keydown',e=>{
      e.stopPropagation();
      if(e.isComposing||e.keyCode===229)return;
      if(e.key==='Escape'){e.preventDefault();close(true)}
      if(e.key==='Enter'&&e.target===$('.hint'))e.preventDefault();
    });
    panel.addEventListener('pointerdown',e=>e.stopPropagation());
    if(read(s)&&s.snap.text.trim()){
      const {text,start,end}=s.snap;
      s.mode=start!==end||!text.slice(0,start).trim()||(start===text.length&&text.includes('\n'))?'rewrite':'append';
    }
    options($('.scene'),defaults,-1,true);
    watchInputs(s);
    refresh(s);
    ask(s,'load',null,data=>{
      if(data.error)return problem(s,data.error);
      s.rows=data.rows;s.rev=data.rev;
      options($('.scene'),s.rows,s.rows.findIndex(r=>r.name===preferences.get(s.id)),true);
      refresh(s);
    });
  }
  function activeEditor(e){
    return e.target instanceof Element&&e.target.matches(fields)&&e.target.closest(compose);
  }
  document.addEventListener('compositionstart',e=>{
    if(!activeEditor(e))return;
    composing.add(e.target);
    const s=current;
    if(s?.editor!==e.target)return;
    if(s.imeFrame){cancelAnimationFrame(s.imeFrame);s.imeFrame=0}
    // Discard predictions for the previous text, not the user's settings.
    resetResults(s);
    refresh(s);
  },true);
  document.addEventListener('compositionend',e=>{
    if(!composing.delete(e.target))return;
    const s=current;
    if(s?.editor!==e.target)return;
    // Let the native editor commit the composition and update its selection
    // before reading the final text. A new composition supersedes this frame.
    s.imeFrame=requestAnimationFrame(()=>{
      s.imeFrame=0;
      if(s!==current)return;
      if(!live(s))return close();
      changeDraft(s,true);
    });
  },true);
  document.addEventListener('input',e=>{
    const s=current;
    if(s?.editor!==e.target||e.isComposing)return;
    if(s.edits)checkDraft(s);
    else changeDraft(s);
  },true);
  document.addEventListener('selectionchange',()=>{
    const s=current;
    if(s&&!s.applying&&!s.imeFrame&&!composing.has(s.editor)&&document.activeElement===s.editor&&!s.snap?.same())changeDraft(s);
  });
  window.addEventListener('keydown',e=>{
    if(!e.isTrusted||e.isComposing||e.keyCode===229||e.defaultPrevented||composing.has(e.target))return;
    if(current&&e.key==='Escape'&&(e.target===document.body||e.target===current.box||e.target===current.editor||current.anchor.contains(e.target))){
      e.preventDefault();e.stopImmediatePropagation();close(true);return;
    }
    if(!e.ctrlKey||!e.shiftKey||e.altKey||e.metaKey||e.code!=='KeyJ'||e.repeat||!activeEditor(e)||composing.has(e.target))return;
    const root=activeEditor(e),anchor=own(root,slot)[0];
    if(!anchor)return;
    e.preventDefault();e.stopImmediatePropagation();toggle(root,anchor);
  },true);
  const changes=new MutationObserver(records=>{
    if(current){
      if(!current.root.isConnected||!current.editor.isConnected)close();
      else if(!current.anchor.isConnected)schedule(current.root);
    }
    for(const rec of records){
      // Plain text edits cannot add or remove a composer, button or editor.
      if(rec.type==='childList'&&rec.addedNodes.length<=1&&rec.removedNodes.length<=1&&
        rec.addedNodes[0]?.nodeType!==1&&rec.removedNodes[0]?.nodeType!==1)continue;
      if(rec.attributeName==='data-codex-composer-root'&&!rec.target.matches(compose)){
        detach(rec.target);
        continue;
      }
      const root=rec.target.closest?.(compose);
      if(root){
        // Editor text, placeholder decorations and our own insertion do not
        // change which toolbar we belong to. The open panel tracks its editor.
        if(rec.type==='childList'){
          if(rec.target.closest(fields))continue;
          const added=Array.from(rec.addedNodes).some(n=>n.nodeType===1&&!owners.has(n));
          const removed=Array.from(rec.removedNodes).some(n=>n.nodeType===1&&(!n.matches(slot)||owners.has(n)));
          if(!added&&!removed)continue;
        }
        schedule(root);
        if(rec.type==='attributes')continue;
      }
      if(rec.type==='attributes'){
        for(const el of rec.target.querySelectorAll(compose))schedule(el);
        continue;
      }
      for(const el of rec.addedNodes){
        if(el.nodeType!==1)continue;
        if(el.matches(compose))schedule(el);
        if(el.firstElementChild)for(const child of el.querySelectorAll(compose))schedule(child);
      }
    }
  });
  changes.observe(document,{childList:true,subtree:true,attributes:true,
    attributeFilter:['data-conversation-id','data-above-composer-conversation-id','data-thread-id','data-composer-placement',
      'data-codex-composer-root','data-composer-navigation-target','contenteditable','hidden','inert','aria-hidden']});
  window.addEventListener('resize',()=>{schedule();if(current)position(current,true)});
  window.addEventListener('scroll',()=>{if(current)position(current)},true);
  window.addEventListener('popstate',()=>{close();schedule()});
  window.addEventListener('pagehide',()=>close());
  document.addEventListener('visibilitychange',()=>{
    if(document.hidden)return;
    schedule();
    if(current)position(current,false,true);
  });
  // Background windows may defer the first animation frame.
  scanAll=true;
  if(document.body)sync();else document.addEventListener('DOMContentLoaded',sync,{once:true});
})
