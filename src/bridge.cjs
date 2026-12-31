'use strict';
const {spawn} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const {Logs,uuid} = require('./usage.cjs');

function local(url){
  return /^app:\/\/-\/(?!application-network)/.test(url) ||
    /^codex-frame:\/\/prod\/desktop-frame\//.test(url);
}

// Private inherited pipes, no debugging socket, HTTP server or remote endpoint.
function connect(child, logs, allowed=local, onReady=()=>{}, onFailure=()=>{}, makeInput=null){
  const input=child.stdio[3], output=child.stdio[4];
  const panel=fs.readFileSync(path.join(__dirname,'panel.js'),'utf8');
  if(require.main===module)makeInput=require('./input/channel.cjs').channel({logs});
  const targets=new Map(), sessions=new Map(), pending=new Map();
  let serial=0, ready=false;
  const fail=()=>{ if(!ready){ready=true;onFailure()} };
  const deadline=setTimeout(fail,25000); deadline.unref();
  const send=(method,params={},sessionId,then)=>{
    if(input.destroyed) return;
    const id=++serial;
    if(then) pending.set(id,then);
    input.write(JSON.stringify({id,method,params,sessionId})+'\0');
  };
  function install(sid) {
    if (!sessions.has(sid)) return;
    // Evaluate only on the packaged local surface. Never run in external web content.
    const target=sessions.get(sid);
    if (!allowed(target.url)) return;
    send('Runtime.evaluate',{expression:'location.href',returnByValue:true},sid,res=>{
      const url=res?.result?.value;
      if (!url || !allowed(url) || !sessions.has(sid)) return;
      if(makeInput)target.writing??=makeInput();
      const js='if(window===top && location.href==='+JSON.stringify(url)+'){'+panel+
        '\n'+(target.writing?.script||'')+'\n}';
      send('Runtime.evaluate',{expression:js+';!!window.__contextLens',returnByValue:true},sid,r=>{
        if(r?.result?.value===true && !ready){ready=true;clearTimeout(deadline);onReady(sid)}
      });
    });
  }
  function target(info){
    if(info.type!=='page'||!allowed(info.url)) return;
    const id=info.targetId;
    if (targets.has(id)) return;
    targets.set(id,null);
    send('Target.attachToTarget',{targetId:id,flatten:true},undefined,r=>{
      const sid=r?.sessionId;
      if (!sid) {targets.delete(id);return}
      targets.set(id,sid);sessions.set(sid,{url:info.url,id,time:0});
      send('Page.enable',{},sid);
      if(makeInput)send('Runtime.addBinding',{name:'__lensInputRequest'},sid);
      send('Runtime.addBinding',{name:'__lensRequest'},sid,()=>install(sid));
    });
  }
  function message(m){
    if(m.id){
      const cb=pending.get(m.id);pending.delete(m.id);cb?.(m.result);return;
    }
    const p=m.params, sid=m.sessionId;
    if(m.method==='Target.targetCreated'||m.method==='Target.targetInfoChanged') return target(p.targetInfo);
    if(m.method==='Target.detachedFromTarget'||m.method==='Target.targetDestroyed'){
      const id=p.targetId||sessions.get(p.sessionId)?.id;
      const key=p.sessionId||targets.get(id);
      sessions.get(key)?.writing?.close();
      sessions.delete(key);targets.delete(id);return;
    }
    const s=sessions.get(sid);
    if (!s) return;
    if(m.method==='Page.frameNavigated' && !p.frame.parentId){
      s.writing?.close();s.writing=null;s.url=p.frame.url;
    }
    if(m.method==='Page.domContentEventFired') return install(sid);
    if(m.method==='Runtime.bindingCalled'&&p.name==='__lensInputRequest'&&allowed(s.url)){
      const writing=s.writing, request=writing?.decode(p.payload);
      if(!request)return;
      const contextId=p.executionContextId;
      send('Runtime.evaluate',{expression:'window===top && window.__contextLensInput ? location.href : null',
        contextId,returnByValue:true},sid,r=>{
        const url=r?.result?.value;
        if(!url||!allowed(url)||sessions.get(sid)?.writing!==writing)return;
        writing.handle(request,args=>{
          if(sessions.get(sid)?.writing!==writing)return;
          send('Runtime.evaluate',{expression:'if(window===top && location.href==='+JSON.stringify(url)+
            '){window.__contextLensInput?.(...'+args+')}',contextId},sid);
        });
      });
      return;
    }
    if(m.method!=='Runtime.bindingCalled'||p.name!=='__lensRequest'||!allowed(s.url)||p.payload.length>96) return;
    let a;
    try {a=JSON.parse(p.payload)} catch {return}
    if(!Array.isArray(a)||typeof a[0]!=='string'||!uuid.test(a[0])||!Number.isSafeInteger(a[1])) return;
    const [id,n]=a;
    if(Date.now()-s.time<50) return;
    s.time=Date.now();
    // The binding also exists in embedded frames. Never send usage back to an iframe.
    const contextId=p.executionContextId;
    send('Runtime.evaluate',{expression:'window===top ? location.href : null',contextId,returnByValue:true},sid,async r=>{
      const url=r?.result?.value;
      if(!url || !allowed(url) || !sessions.has(sid)) return;
      let data=null;
      try {data=await logs.panel(id)} catch {}
      if (!sessions.has(sid)) return;
      const args=JSON.stringify([id,n,data]);
      send('Runtime.evaluate',{expression:'window.__contextLens?.(...'+args+')',contextId},sid);
    });
  }
  input.on('error',fail);output.on('error',fail);
  // Decode split UTF-8 sequences in the stream. Scan each chunk once, joining
  // a large attachment frame only when its terminating NUL arrives.
  const fragments=[];
  output.setEncoding('utf8');
  output.on('data',chunk=>{
    let start=0;
    for(let end;(end=chunk.indexOf('\0',start))!==-1;){
      let frame=chunk.slice(start,end);
      start=end+1;
      if(fragments.length){
        fragments.push(frame);
        frame=fragments.join('');
        fragments.length=0;
      }
      if(frame)message(JSON.parse(frame));
    }
    if(start<chunk.length)fragments.push(chunk.slice(start));
  });
  child.once('exit',()=>{
    clearTimeout(deadline);
    for(const s of sessions.values())s.writing?.close();
    sessions.clear();
  });
  send('Target.setDiscoverTargets',{discover:true,filter:[{type:'page'}]});
  return send;
}
if(require.main===module){
  const bin='/Applications/ChatGPT.app/Contents/MacOS/ChatGPT';
  const app=spawn(bin,['--remote-debugging-pipe'],{stdio:['ignore','ignore','ignore','pipe','pipe'],cwd:require('os').homedir()});
  function warn(){
    const ui=path.resolve(__dirname,'../MacOS/ContextLens');
    if(fs.existsSync(ui)) spawn(ui,['--warn'],{stdio:'ignore'}).unref();
  }
  app.on('error',warn);
  connect(app,new Logs(),local,()=>{},warn);
}
module.exports={connect,local};
