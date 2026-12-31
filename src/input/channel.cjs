'use strict';
const fs=require('node:fs');
const path=require('node:path');
const {homedir}=require('node:os');
const {randomUUID}=require('node:crypto');
const {defaults,scenes,problem,imageBudget}=require('./prompts.cjs');
const {generate,describe:readPhotos}=require('./codex.cjs');
const home=path.join(homedir(),'Library','Application Support','Context Lens');
const publicErrors=new Set(['cancel','quota','network','login','unsupported','model','startup','large',
  'context','provider','stale','timeout','settings','output','empty','format','sensitive','changed','busy',
  'missingModel','desktop','unloaded','active','noHistory','image','imageSize','imageRead']);
function settings(directory){
  const file=path.join(directory,'input-scenes.json');
  function read(){
    try{
      const meta=fs.lstatSync(file);
      if(!meta.isFile()||meta.size>170000)problem('settings');
      const {rev,rows}=JSON.parse(fs.readFileSync(file,'utf8'));
      if(typeof rev!=='string'||rev.length!==36)problem('settings');
      return {rows:scenes(rows,rows?.[3]?.name==='方案取舍'),rev};
    }catch(e){
      if(e.code==='ENOENT')return {rows:defaults,rev:''};
      problem('settings');
    }
  }
  function load(){
    const data=read();
    if(data.rows[3].name!=='方案取舍')return data;
    // A same-named custom prompt must stay manual, never join auto routing.
    const {rows}=data,name=defaults[3].name;
    const custom=rows.find(r=>r.name===name);
    if(custom){
      const names=new Set(rows.map(r=>r.name));
      let n=1;
      do{custom.name=name+'（自建'+(n===1?'':n)+'）';n++}while(names.has(custom.name));
    }
    rows[3]={...defaults[3]};
    return data;
  }
  function save(value){
    const before=read();
    if(before.rev!==value?.rev)problem('changed');
    const data={rows:scenes(value.rows),rev:randomUUID()};
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    const tmp=file+'.'+randomUUID();
    try{
      fs.writeFileSync(tmp,JSON.stringify(data,null,2)+'\n',{mode:0o600,flag:'wx'});
      // Loading old settings is read-only. Preserve any edited retired prompt
      // before the first explicit save, even with all ten custom slots filled.
      if(before.rows[3].name==='方案取舍')
        fs.writeFileSync(tmp+'.bak',JSON.stringify(before,null,2)+'\n',{mode:0o600,flag:'wx'});
      fs.renameSync(tmp,file);
    }finally{fs.rmSync(tmp,{force:true})}
    return data;
  }
  return {load,save};
}
function channel({directory=home,run=generate,describe=readPhotos,logs,meter=require('./accounting.cjs').accounting(directory,logs)}={}){
  const store=settings(directory);
  const source=name=>fs.readFileSync(path.join(__dirname,name),'utf8');
  const adapter=source('editor.js'),ui=source('composer.js'),css=source('composer.css');
  const {createRules}=require('./prompts.cjs'),{createSampler}=require('./sampler.cjs');
  const {createDesktop}=require('./desktop.cjs'),{uuid}=require('../usage.cjs');
  const native='(function(){const rules=('+createRules+')('+uuid+');return ('+createDesktop+
    ')(rules,('+createSampler+')(rules))})()';
  let running=0;
  // Session nonce stays in a closure in the main frame. The public binding
  // accepts bounded messages only, never an RPC, path or shell command.
  return function create(){
    const nonce=randomUUID();
    const script=';if(window===top && !window.__contextLensInput){try{('+ui+
      ')(window.__contextLens.scope,('+adapter+'),'+JSON.stringify({nonce,defaults,css,imageBudget})+
      ','+native+')}catch{}}';
    let pending,lastRequest=0,dead=false,canceledThrough=0,lastReceipt=0;
    function stop(){
      pending?.abort.abort();
      pending=null;
    }
    function decode(payload){
      if(dead||typeof payload!=='string'||payload.length>170000+imageBudget)return;
      try{
        const m=JSON.parse(payload);
        if(m?.nonce!==nonce||!Number.isSafeInteger(m.seq)||m.seq<=0)return;
        if(payload.length>170000){
          const canRead=m.value?.engine==='compact'||(m.value?.engine==='deep'&&m.value.first===true&&m.value.id===null);
          if(!(m.op==='describe'||(m.op==='generate'&&canRead))||!Array.isArray(m.value?.images))return;
          let rest=payload.length;
          for(const url of m.value.images)if(typeof url==='string')rest-=url.length;
          if(rest>170000)return;
        }
        if(payload.length<1600&&['receipt','limit'].includes(m.op))return m;
        if(['generate','describe','save','load','cancel'].includes(m.op))return m;
      }catch{}
    }
    async function handle(m,respond){
      if(dead||m?.nonce!==nonce)return;
      const {seq,op,value}=m;
      if(op==='cancel'){
        canceledThrough=Math.max(canceledThrough,seq);
        if(pending?.seq===seq)stop();
        return;
      }
      const reply=body=>{if(!dead)respond(JSON.stringify([seq,body]))};
      try{
        if(op==='load')return reply(store.load());
        if(op==='save')return reply(store.save(value));
        if(op==='limit'){meter.limit(value);return}
        if(op==='receipt'){
          if(seq<=lastReceipt)return;
          lastReceipt=seq;
          return reply({usd:await meter.record(value)});
        }
        if((op!=='generate'&&op!=='describe')||seq<=canceledThrough)return;
        if(pending||running>=2||Date.now()-lastRequest<450)problem('busy');
        const {rows,rev}=store.load();
        if(m.rev!==rev)problem('changed');
        lastRequest=Date.now();
        const abort=new AbortController();
        pending={abort,seq};
        running++;
        try{
          const data=op==='describe'?await describe(value,abort.signal,{meter}):await run(value,rows,abort.signal,{meter});
          if(!abort.signal.aborted)reply(data);
        }finally{
          running--;
          if(pending?.abort===abort)pending=null;
        }
      }catch(e){
        reply({error:publicErrors.has(e?.message)?e.message:op==='describe'?'imageRead':op==='generate'?'model':'settings'});
      }
    }
    return {script,decode,handle,close(){dead=true;stop()}};
  };
}
module.exports={channel,settings};
