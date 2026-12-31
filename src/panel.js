// Installed in the local desktop renderer only. No network, no keystrokes, no prompt parsing.
(() => {
  if (window.__contextLens || !window.__lensRequest) return;
  const idPattern=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
  const fmt = n => Number.isFinite(n) ? n.toLocaleString('en-US') : '—';
  const pct = v => !v?.input || v.cached == null ? '—' : (100*v.cached/v.input).toFixed(1)+'%';
  const miss = v => v?.cached==null ? null : v.input-v.cached;
  const cost = v => {
    const usd=v?.usd;
    if (!Number.isFinite(usd)) return '—';
    if (usd>0 && usd<0.0001) return '&lt;$0.0001';
    return '$'+usd.toFixed(usd<1 ? 4 : 2);
  };
  const style = `
  :host{all:initial;position:fixed;z-index:2147483647;pointer-events:none;display:block;
    font:12px/1.45 -apple-system,BlinkMacSystemFont,"PingFang SC",sans-serif;color:#f8f9fa;
    font-variant-numeric:tabular-nums;letter-spacing:0;direction:ltr;text-align:left;color-scheme:dark}
  *{box-sizing:border-box}
  section{background:#1c1e21;border:1px solid #ffffff18;border-radius:16px;padding:15px 17px 13px;
    width:382px;box-shadow:0 9px 26px #0003,0 2px 5px #0002}
  header,footer,.pair,.stats{display:flex;align-items:center;justify-content:space-between}
  header{font-size:14px;font-weight:550}
  small,footer,.head,.sub{font-size:11px;color:#adb2b9;font-weight:400}
  header span{font-weight:500;font-size:13px}
  .bar{height:5px;background:#ffffff22;border-radius:9px;overflow:hidden;margin:10px 0 7px}
  .bar div{height:100%;border-radius:9px;background:#83d9c3}
  .stats{padding:11px 0 12px;border-block:1px solid #ffffff17;margin:12px 0 8px}
  .stats div+div{text-align:right}
  strong{display:block;font-size:16px;font-weight:560;margin-top:2px}
  .mint{color:#84dfc9}.gold{color:#ffca87}
  .line{display:grid;grid-template-columns:76px repeat(3,1fr);text-align:right;
    line-height:23px;font-weight:450;white-space:nowrap}
  .line span:first-child{text-align:left;color:#c1c5cb}
  .line.sub{line-height:19px}.line.sub span:first-child{padding-left:8px;color:#9ca3ac}
  .total{border-top:1px solid #ffffff17;margin-top:7px;padding-top:6px;font-weight:600}
  .cost{font-weight:600;color:#84dfc9}
  footer{margin-top:6px}
  footer span:last-child{margin-left:auto}
  `;
  // Match only the desktop composer's context card. The rule is in place
  // before a tooltip is mounted, including while logs load and during exit.
  const nativeTip = new CSSStyleSheet();
  nativeTip.replaceSync(`
    :is([data-radix-popper-content-wrapper],[role="tooltip"],[class*="Tooltip-"],[data-side][data-state])
      :is(div.flex.w-38.flex-col.text-center[class~="gap-0.5"]) { visibility:hidden !important; }
    :is([data-radix-popper-content-wrapper],[role="tooltip"],[class*="Tooltip-"],[data-side][data-state]):has(div.flex.w-38.flex-col.text-center[class~="gap-0.5"]) {
      opacity:0 !important; visibility:hidden !important;
      transition:none !important; pointer-events:none !important;
    }
  `);
  document.adoptedStyleSheets=[...document.adoptedStyleSheets,nativeTip];

  let anchor, box, root, timer, key, sheet, seq=0, accepted=0, lastHTML='';
  let lastData,liveWindow,liveUsed;
  const fallbackTargets=new WeakMap();
  const validUsage=(limit,used)=>Number.isSafeInteger(limit)&&limit>0&&Number.isSafeInteger(used)&&used>=0;
  function context(el) {
    // A fallback ring is ours, so its React context belongs to the adjacent control.
    el=fallbackTargets.get(el) || el;
    const reactKey=Object.keys(el).find(k=>k.startsWith('__reactFiber$'));
    let id, usage;
    let fiber=el[reactKey], top=fiber;
    while(top?.return) top=top.return;
    if(fiber?.alternate && top?.alternate && top.stateNode?.current===top.alternate) fiber=fiber.alternate;
    for(let node=fiber,i=0;node && i<85;node=node.return,i++){
      const p=node.memoizedProps;
      if (!p) continue;
      const live=p.contextUsage;
      if (live && validUsage(live.contextWindow,live.usedTokens)) usage??=live;
      const values=[p.value?.kind==="local" ? p.value.conversationId : null,p.conversationId,p.threadId,p.thread?.id,p.conversation?.id,p['data-conversation-id'],p.routeConversationId];
      if (!id) id=values.find(v=>typeof v==='string' && idPattern.test(v));
      // In the current React compiler's composer cache the conversation ID is
      // immediately before the token usage struct. Do not search arbitrary strings.
      if (id && usage) break;
      for (const a of node.updateQueue?.memoCache?.data ?? []) {
        if (!Array.isArray(a)) continue;
        const scope=a[0]?.value;
        if (scope?.kind==='local' && typeof scope.conversationId==='string' && idPattern.test(scope.conversationId)) id??=scope.conversationId;
        const idx=a.findIndex(v=>v?.modelContextWindow>0 && v?.last?.totalTokens!=null);
        if (idx>0 && typeof a[idx-1]==='string' && idPattern.test(a[idx-1])) id??=a[idx-1];
      }
    }
    for(let node=el;node && !id;node=node.parentElement){
      const value=node.dataset?.conversationId || node.dataset?.threadId;
      if (value && idPattern.test(value)) id=value;
    }
    if(!id){
      const field=el.closest('[data-codex-composer-root]')?.querySelector('[data-conversation-id]');
      if(field && idPattern.test(field.dataset.conversationId)) id=field.dataset.conversationId;
    }
    if(!id) {
      const match=location.href.match(/\/local\/([0-9a-f-]{36})(?:[/?#&]|$)/i);
      if (match && idPattern.test(match[1])) id=match[1];
    }
    return {id,usage};
  }
  const composerSelector='[data-codex-composer-root]';
  const modelSelector='[data-composer-navigation-target="reasoning"]';
  const nativeSelector='span[role="img"][aria-label]';
  const fallbackSelector='[data-context-lens-ring]';
  const percent=(used,limit)=>Math.min(100,100*used/limit);
  const painted=new WeakMap();
  function paint(ring,pc){
    if(painted.get(ring)===pc)return;
    const style=ring.firstElementChild.style;
    style.border=pc==null?'2px dotted currentColor':'none';
    style.background=pc==null?'':'conic-gradient(currentColor '+pc+'%, color-mix(in srgb,currentColor 24%,transparent) 0)';
    style.mask=pc==null?'':'radial-gradient(closest-side,transparent 66%,black 72%)';
    painted.set(ring,pc);
  }
  function paintLive(ring,usage){
    paint(ring,usage?percent(usage.usedTokens,usage.contextWindow):null);
  }
  const visible=el=>el.getClientRects().length && getComputedStyle(el).visibility!=='hidden';
  function isNative(el) {
    return !fallbackTargets.has(el) && /\d\s*[%％]/.test(el.ariaLabel||'') &&
      (/(context usage|上下文|背景信息)/i.test(el.ariaLabel) || !!context(el).usage);
  }
  function syncRings(){
    queued=false;
    if(anchor && !anchor.isConnected) end();
    for (const composer of document.querySelectorAll(composerSelector)) {
      const own=selector=>Array.from(composer.querySelectorAll(selector))
        .filter(el=>el.closest(composerSelector)===composer);
      const old=own(fallbackSelector);
      const native=own(nativeSelector).some(el=>isNative(el) && visible(el));
      const target=!native && (own(modelSelector).find(visible) ||
        own('[data-composer-navigation-target="permissions"],[data-composer-navigation-target="add-context"]').find(visible));
      const {id,usage}=target?context(target):{};
      let ring;
      for(const el of old){
        if(id && !ring && fallbackTargets.get(el)===target && el.dataset.contextLensRing===id){
          ring=el;
        } else {
          if(anchor===el) end();
          el.remove();
        }
      }
      if (!id) continue;
      if (ring) {
        if (ring!==anchor) paintLive(ring,usage);
        continue;
      }
      ring=document.createElement('span');
      ring.dataset.contextLensRing=id;
      ring.setAttribute('role','img');
      ring.ariaLabel='Context Lens 用量明细';
      ring.style.cssText='display:inline-flex;align-items:center;justify-content:center;align-self:center;flex:0 0 20px;width:20px;height:22px;vertical-align:middle;cursor:help;color:inherit;opacity:.74';
      const arc=document.createElement('span');
      arc.style.cssText='display:block;width:13px;height:13px;border-radius:50%;box-sizing:border-box;border:2px dotted currentColor;pointer-events:none';
      ring.append(arc);
      fallbackTargets.set(ring,target);
      if(usage)paintLive(ring,usage);
      if(target.matches(modelSelector)) target.before(ring);
      else target.after(ring);
    }
    if(anchor)refreshLive(context(anchor));
  }
  // Avoid polling the page or reading session files while idle.
  let queued=false;
  function scheduleRings(){
    if(!queued){queued=true;requestAnimationFrame(syncRings)}
  }
  const changes=new MutationObserver(records=>{
    if (queued) return;
    for(const r of records){
      // Editing a paragraph does not replace a toolbar or a usage ring.
      if(r.type==='childList'){
        if(r.addedNodes.length<=1 && r.removedNodes.length<=1 &&
           r.addedNodes[0]?.nodeType!==1 && r.removedNodes[0]?.nodeType!==1)continue;
        if(r.target.closest?.('.ProseMirror[contenteditable="true"],textarea'))continue;
      }else if(r.attributeName==='aria-label' && !r.target.matches('span[role="img"]'))continue;
      if(r.target.nodeType===1 && r.target.closest(composerSelector)) return scheduleRings();
      for(const node of r.addedNodes){
        if(node.nodeType===1 && (node.matches(composerSelector) || (node.firstElementChild && node.querySelector(composerSelector))))
          return scheduleRings();
      }
    }
  });
  changes.observe(document,{subtree:true,childList:true,attributes:true,
    attributeFilter:['data-conversation-id','data-thread-id','data-composer-placement','aria-label']});
  window.addEventListener('resize',scheduleRings);
  window.addEventListener('popstate',scheduleRings);
  document.addEventListener('pointerover',e=>{
    const composer=e.target.closest?.(composerSelector);
    if(composer && !composer.contains(e.relatedTarget) && !e.target.closest(fallbackSelector)) scheduleRings();
  },true);
  scheduleRings();
  function clearPanel(){
    box?.remove();box=root=null;lastHTML='';
  }
  function resetView(){
    accepted=seq;
    lastData=liveWindow=liveUsed=undefined;
    clearPanel();
  }
  function end(){
    // A log-only arc is a hover snapshot. Never leave it frozen after
    // polling stops. A live native reading can still drive the fallback.
    if(anchor?.isConnected && fallbackTargets.has(anchor))paintLive(anchor,context(anchor).usage);
    clearInterval(timer);anchor=key=null;resetView();
  }
  function position(){
    const r=anchor.getBoundingClientRect(), w=box.offsetWidth,h=box.offsetHeight;
    const scale=Math.min(1,(innerWidth-16)/w,Math.max(r.top-14,innerHeight-r.bottom-14)/h);
    if (scale<0.65) {clearPanel();return}
    box.style.transformOrigin='top left'; box.style.transform='scale('+scale+')';
    box.style.left=Math.max(8,Math.min(innerWidth-w*scale-8, r.left+r.width/2-w*scale/2))+'px';
    box.style.top=(r.top>=h*scale+14 ? r.top-h*scale-6 : r.bottom+6)+'px';
  }
  function draw(data,notice,usage){
    liveWindow=usage?.contextWindow;
    liveUsed=usage?.usedTokens;
    // Take both numbers from the same source. A prediction can be the
    // latest paid request without occupying any space in the main chat.
    const logged=data && 'contextTokens' in data ? data.contextTokens : data?.last?.total;
    const limit=usage?usage.contextWindow:data?.limit;
    const used=usage?usage.usedTokens:logged;
    const hasWindow=validUsage(limit,used);
    const pc=hasWindow?percent(used,limit):null;
    if(fallbackTargets.has(anchor))paint(anchor,pc);
    if (!hasWindow && !data?.last) {
      return render('<section><header>上下文窗口</header><small>'+(notice || '缺少上下文数据')+'</small></section>');
    }
    const cols=[data?.last,data?.turn,data?.total];
    function row(label,get,cls=''){
      return '<div class="line '+cls+'"><span>'+label+'</span>'+cols.map(v=>'<span>'+get(v)+'</span>').join('')+'</div>';
    }
    const heading=!hasWindow?'<section><header>上下文窗口<span>—</span></header>':`<section>
      <header>${usage?'上下文窗口':'上下文窗口 · 最近记录'}<span>${pc.toFixed(1)}% 已用</span></header>
      <div class="bar"><div style="width:${pc}%;${pc>85?'background:#ffca87':''}"></div></div>
      <div class="pair"><small>${fmt(used)} / ${fmt(limit)}</small><small>剩余 ${fmt(Math.max(0,limit-used))}</small></div>`;
    const remaining=Number.isFinite(data?.remaining) ? data.remaining+'%' : '—';
    const quota='<span>剩余额度 '+remaining+'</span>';
    if (!data?.last) {
      const summary=data ? '<div class="pair"><small>近三小时总消费</small><strong>'+cost({usd:data.recentUSD})+'</strong></div>' : '';
      return render(heading+summary+'<footer>'+(data?quota:'')+'<span>'+notice+'</span></footer></section>');
    }
    const stamp=Number.isFinite(data.stamp)?new Date(data.stamp).toTimeString().slice(0,8):'—';
    render(heading+`<div class="stats"><div><small>本轮首请求命中率</small><strong class="${data.first?.input && data.first.cached<data.first.input/2?'gold':'mint'}">${pct(data.first)}</strong></div>
      <div><small>近三小时总消费</small><strong>${cost({usd:data.recentUSD})}</strong></div>
      <div><small>本轮请求数</small><strong>${data.pending?'等待中':fmt(data.count||null)}</strong></div></div>
      <div class="line head"><span>Token</span><span>最近请求</span><span>本轮</span><span>会话累计</span></div>
      ${row('输入',v=>fmt(v?.input))}
      ${row('缓存命中',v=>fmt(v?.cached),'sub')}
      ${row('未缓存',v=>fmt(miss(v)),'gold')}
      ${row('命中率',pct,'mint')}
      ${row('输出',v=>fmt(v?.output))}
      ${row('含推理',v=>fmt(v?.reasoning),'sub')}
      ${row('合计',v=>fmt(v?.total),'total')}
      ${row('消费',cost,'cost')}
      <footer>${quota}<span>更新于 ${stamp}</span></footer>
    </section>`);
  }
  function render(html){
    if(!box){
      box=document.createElement('div');box.id='context-lens-panel';
      root=box.attachShadow({mode:'open'});
      if(!sheet){sheet=new CSSStyleSheet();sheet.replaceSync(style)}
      root.adoptedStyleSheets=[sheet];
      document.body.append(box);
    }
    if(lastHTML!==html){
      // All interpolations above are numbers, locally formatted time, or fixed text.
      const template=document.createElement('template');template.innerHTML=html;
      root.replaceChildren(template.content);lastHTML=html;
    }
    position();
  }
  function refreshLive({id,usage}){
    if(key!==id) {resetView();key=id}
    if(!box||liveWindow!==usage?.contextWindow||liveUsed!==usage?.usedTokens)
      draw(lastData,!id?'暂时无法识别此会话':lastData===undefined?'正在读取用量…':'未找到本地用量明细',usage);
  }
  function request(){
    if (!anchor?.isConnected) return end();
    refreshLive(context(anchor));
    if(key)window.__lensRequest(JSON.stringify([key,++seq]));
  }
  function over(e){
    const icon=e.target.closest?.(nativeSelector);
    if (!icon || icon===anchor || (!fallbackTargets.has(icon) && !isNative(icon))) return;
    end();anchor=icon;timer=setInterval(request,1000);request();
  }
  document.addEventListener('pointerover',over,true);
  document.addEventListener('pointerout',e=>{
    if(anchor && anchor.contains(e.target) && !anchor.contains(e.relatedTarget)) end();
  },true);
  window.addEventListener('blur',end);
  window.addEventListener('pagehide',end);
  document.addEventListener('visibilitychange',()=>{if(document.hidden)end()});
  window.__contextLens=(id,n,data)=>{
    // Slow reads may overlap. Accept each reply only if it moves the view
    // forward, even when the next one-second poll has already started.
    if(!Number.isSafeInteger(n)||n<=accepted||n>seq||key!==id||!anchor?.isConnected)return;
    const state=context(anchor);
    if(state.id!==id)return;
    accepted=n;lastData=data;
    try { draw(data,'未找到本地用量明细',state.usage) } catch { clearPanel() }
  };
  window.__contextLens.scope=context;
  window.__contextLens.refresh=()=>{if(anchor){accepted=seq;request()}};
})();
