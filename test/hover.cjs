const assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'), os=require('node:os');
const {spawn}=require('node:child_process');
const {connect}=require('../src/bridge.cjs');
const {estimateUSD,Logs,uuid}=require('../src/usage.cjs');
const sampleIds=process.argv.slice(2);
assert.ok(sampleIds.every(i=>uuid.test(i)));
const logs=sampleIds.length ? new Logs() : null;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'lens-fixture-'));
const file=path.join(dir,'index.html');
const url=require('node:url').pathToFileURL(file).href;
const id='01988888-0000-7000-a000-111111111111';
const second='01988888-0000-7000-a000-222222222222';
fs.writeFileSync(file,`<meta charset="UTF-8"><style>body{background:#fbfbfc;font:14px system-ui;color:#202124}#composer{position:absolute;left:51px;top:461px;width:418px;padding:17px 20px;text-align:right;border-radius:20px;background:white;border:1px solid #0002;box-shadow:0 3px 9px #0001}
#icon{display:inline-block;width:12px;height:12px;margin-right:10px;border-radius:50%;border:3px solid #ddd;border-top-color:#757879;vertical-align:middle}
#native{background:black;color:white;position:absolute;left:220px;top:415px;padding:10px;border-radius:10px}</style>
<div id="composer"><span id="icon" role="img" aria-label="背景信息使用率：25%"></span>GPT-6.3 Astra　高</div>
<script>
const el=document.querySelector('#icon');
const nativeInterval=window.setInterval;
window.setInterval=(fn,delay,...args)=>{
  window.lastInterval=delay;
  return nativeInterval(fn,delay,...args);
};
el.__reactFiber$test={memoizedProps:{},return:{memoizedProps:{contextUsage:{usedTokens:121600,contextWindow:486400}},
  updateQueue:{memoCache:{data:[[{value:{kind:'local',conversationId:'${id}'}},'${id}',{last:{totalTokens:121600},modelContextWindow:486400}]]}}}};
function nativeTip(){
  const t=document.createElement('div');
  t.id='native';t.setAttribute('data-radix-popper-content-wrapper','');
  t.innerHTML='<div class="Tooltip-QFtnx6" data-side="top" data-state="delayed-open"><div class="flex w-38 flex-col gap-0.5 text-center">背景信息窗口：25% 已用</div></div>';
  document.body.append(t);
  window.initialOpacity=getComputedStyle(t).opacity;
}
el.onpointerenter=nativeTip;
el.onpointerleave=()=>document.querySelector('#native')?.remove();
</script>`);
const child=spawn('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',['--user-data-dir='+dir,'--no-first-run','--no-default-browser-check','--disable-background-networking','--headless=new','--window-size=700,740','--force-device-scale-factor=2','--remote-debugging-pipe',url],{stdio:['ignore','ignore','pipe','pipe','pipe']});
child.stderr.on('data',()=>{});
const usage=(input,cached,output,reasoning)=>({input,cached,output,reasoning,total:input+output});
// Fixed synthetic metrics and local display time for the public preview.
const data={last:usage(120800,118000,800,320),turn:usage(800000,700000,5000,2000),
  total:usage(3500000,3100000,24000,8000),first:usage(96000,84000,400,120),
  count:8,limit:486400,stamp:new Date(2020,0,1,12,34,56).getTime()};
for(const col of [data.last,data.turn,data.total]) col.usd=estimateUSD(col,'gpt-6.3-astra');
data.recentUSD=3.75;data.remaining=64;
let reads=0,success=false,pause;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
const timeout=setTimeout(()=>{console.error('test timeout');child.kill();process.exitCode=1},35000);
child.on('exit',()=>{fs.rmSync(dir,{recursive:true,force:true});clearTimeout(timeout);if(!success)process.exitCode=1});
const send=connect(child,{panel(i){
  reads++;
  if(pause){const ticket=pause;pause=null;ticket.started.resolve();return ticket.promise}
  return sampleIds.includes(i) ? logs.panel(i) : i===id?data:{recentUSD:0,remaining:null};
}},u=>u===url,async sid=>{
  function call(method,params={}){return new Promise(resolve=>send(method,params,sid,resolve))}
  async function run(expression){const r=await call('Runtime.evaluate',{expression,returnByValue:true});return r?.result?.value}
  try{
    await call('Page.bringToFront');
    await call('Emulation.setFocusEmulationEnabled',{enabled:true});
    await wait(400);
    const [x,y]=await run('(()=>{let r=document.querySelector("#icon").getBoundingClientRect();return [r.x+7,r.y+7]})()');
    const move=(x,y)=>call('Input.dispatchMouseEvent',{type:'mouseMoved',x,y});
    // A tooltip created before the first log response must never paint.
    await run('nativeTip()');
    assert.equal(await run('window.initialOpacity'),'0');
    await run('document.querySelector("#native").remove()');
    assert.equal(await run(`(()=>{ const t=document.createElement('div'); t.setAttribute('role','tooltip');
      t.textContent='模型切换';document.body.append(t);const v=getComputedStyle(t).opacity;t.remove();return v; })()`),'1');
    await move(x,y);await wait(1100);
    assert.equal(await run('window.lastInterval'),1000);
    assert.equal(await run('window.initialOpacity'),'0');
    const content='document.querySelector("#context-lens-panel")?.shadowRoot.textContent';
    async function waitForPanel(text) {
      const deadline=Date.now()+3000;
      let value;
      do {
        await wait(50);
        value=await run(content);
        if (value?.includes(text)) return value;
      } while (Date.now()<deadline);
      assert.fail('No refresh for '+text+' after '+reads+' reads: '+value);
    }
    const actual=await run(content);

    console.log('reads',reads,'panel',actual?.replace(/\s+/g,' '));
    assert.ok(actual?.includes('87.5%'));
    assert.ok(actual.includes('近三小时总消费$3.75') && !actual.includes('首请求未缓存'));
    assert.ok(actual.includes('剩余额度 64%') && actual.includes('更新于'));
    assert.ok(await run(`(()=>{
      const root=document.querySelector('#context-lens-panel').shadowRoot;
      const [a,b]=Array.from(root.querySelectorAll('footer span'),el=>el.getBoundingClientRect());
      const h=root.querySelector('header').getBoundingClientRect();
      return a.left===h.left && b.right===h.right && a.top===b.top;
    })()`));
    assert.ok(actual.includes('消费$0.0445$0.5600$2.36'),actual);
    assert.ok(!actual.includes('输入已含缓存'));
    assert.equal(await run('getComputedStyle(document.querySelector("#native")).opacity'),'0');
    console.log(await run(`[innerWidth,innerHeight,document.elementFromPoint(${x},${y})?.id,JSON.stringify(document.querySelector('#context-lens-panel').getBoundingClientRect())]`));
    const snap=await call('Page.captureScreenshot',{format:'png',clip:{x:104,y:26,width:496,height:512,scale:1}});
    fs.writeFileSync('preview.png',Buffer.from(snap.data,'base64'));
    data.count=9;data.remaining=0;data.recentUSD=6.25;
    const updated=await waitForPanel('本轮请求数9');
    assert.ok(updated.includes('本轮请求数9') && updated.includes('剩余额度 0%') && updated.includes('近三小时总消费$6.25'));
    await run('el.__reactFiber$test.return.updateQueue.memoCache.data[0][0].value.conversationId="'+second+'"');
    const missing=await waitForPanel('未找到本地用量明细');
    assert.ok(missing.includes('未找到本地用量明细') && missing.includes('121,600'));
    assert.ok(missing.includes('近三小时总消费$0.0000') && missing.includes('剩余额度 —'));
    assert.equal(await run('getComputedStyle(document.querySelector("#native")).opacity'),'0');
    await run('el.onpointerleave=null');
    await move(10,10);
    assert.equal(await run('getComputedStyle(document.querySelector("#native")).opacity'),'0');
    const end=reads;await wait(1150);assert.equal(reads,end);
    await run(`document.getElementById('native')?.remove();
      const composer=document.getElementById('composer');
      composer.setAttribute('data-codex-composer-root','');
      const target=document.createElement('button');
      target.dataset.composerNavigationTarget='reasoning';
      target.textContent='GPT-6.3 Astra';
      target.__reactFiber$test={memoizedProps:{},return:{memoizedProps:{conversationId:'${id}'}}};
      composer.replaceChildren(el,target)`);
    const ring='[data-context-lens-ring]';
    const quantity=()=>run(`document.querySelectorAll('${ring}').length`);
    await wait(200);
    assert.equal(await quantity(),0);
    await run('el.remove()');
    await wait(180);
    assert.equal(await quantity(),1);
    for(const sample of [id,...sampleIds]){
      if(sample!==id){
        await run(`target.__reactFiber$test.return.memoizedProps.conversationId='${sample}';target.dataset.threadId='${sample}'`);
        await wait(180);
      }
      const point=await run(`(()=>{const r=document.querySelector('${ring}').getBoundingClientRect();return [r.x+r.width/2,r.y+r.height/2]})()`);
      await move(...point);
      let report;
      for(let attempt=0;attempt<30;attempt++){
        await wait(100);report=await run(content);
        if(report?.includes('会话累计')) break;
      }
      const v=sample===id ? data : await logs.read(sample);
      const label=(100*v.last.total/v.limit).toFixed(1)+'%';
      assert.ok(report?.includes('最近记录') && report.includes(label) && report.includes(v.total.total.toLocaleString('en-US')));
      console.log('fallback hover verified', label);
      if(sample===id){
        const arc=`document.querySelector('${ring}').firstElementChild.style`;
        const props='target.__reactFiber$test.return.memoizedProps';
        data.contextTokens=197600;
        await waitForPanel('40.6% 已用');
        const before={...data};
        const hold=pause={...Promise.withResolvers(),started:Promise.withResolvers()};
        await hold.started.promise;
        data.limit=395200;
        assert.ok((await waitForPanel('50.0% 已用')).includes('197,600 / 395,200'));
        assert.match(await run(arc+'.background'),/50%/);
        hold.resolve(before);await wait(150);
        assert.ok((await run(content)).includes('50.0% 已用'),'a late result must not revert the window');
        // Incomplete native state must not combine a new denominator with
        // the log numerator. Trigger the same render as a toolbar update.
        await run(props+'.contextUsage={contextWindow:486400};target.dataset.threadId="'+id+'"');
        await wait(150);
        assert.ok((await run(content)).includes('197,600 / 395,200'));
        await run(props+'.contextUsage.usedTokens=121600;target.removeAttribute("data-thread-id")');
        await waitForPanel('25.0% 已用');
        assert.match(await run(arc+'.background'),/25%/);
        await run('delete '+props+'.contextUsage;target.dataset.threadId="'+id+'"');
        await waitForPanel('50.0% 已用');
        data.contextTokens=0;
        await waitForPanel('剩余 395,200');
        assert.match(await run(arc+'.background'),/\s0%/);
        data.contextTokens=null;
        await waitForPanel('上下文窗口—');
        assert.equal(await run(arc+'.borderStyle'),'dotted');
        assert.equal(await run(arc+'.background'),'');
        data.contextTokens=98800;
        await waitForPanel('98,800 / 395,200');
        await move(10,10);await wait(100);
        assert.equal(await run(arc+'.borderStyle'),'dotted');
        const idleReads=reads;
        await run(props+'.contextUsage={contextWindow:395200,usedTokens:197600};target.removeAttribute("data-thread-id")');
        await wait(180);
        assert.match(await run(arc+'.background'),/50%/);
        await run('delete '+props+'.contextUsage;target.dataset.threadId="'+id+'"');
        await wait(100);
        assert.equal(await run(arc+'.borderStyle'),'dotted');
        assert.equal(reads,idleReads);
        console.log('same-turn limit, late response, native pair, zero, missing snapshot and idle fallback passed');
      }
      await move(10,10);
    }
    await run('composer.insertBefore(el,target)');
    await wait(200);assert.equal(await quantity(),0);
    await run('el.remove();target.dataset.composerNavigationTarget="permissions"');
    await wait(200);assert.equal(await quantity(),1);
    await run('composer.replaceChildren()');
    await wait(200);assert.equal(await quantity(),0);
    console.log('native hidden before data, during hover, without logs and after leave / other tooltips / refresh / idle OK'); success=true;
  }catch(e){console.error(e);process.exitCode=1}finally{send('Browser.close');}
},()=>{console.error('pipe unavailable');child.kill()});
