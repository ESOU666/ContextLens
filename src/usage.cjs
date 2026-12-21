'use strict';
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {createZstdDecompress}=require('node:zlib');
const {pipeline}=require('node:stream/promises');
const {Writable}=require('node:stream');
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
const number = n => Number.isSafeInteger(n) && n >= 0 ? n : null;

// Personal subscription, included usage. Standard USD equivalents per 1M
// uncached input, cached input, output. https://learn.chatgpt.com/docs/pricing
const sol = [2, 0.10, 10];
// Archived models use OpenAI's published Standard USD token rates.
// https://developers.openai.com/api/docs/models/<model-id>
const gpt5 = [1.25, 0.125, 10], gpt5mini = [0.25, 0.025, 2], gpt52 = [1.75, 0.175, 14];
const prices = new Map(Object.entries({
  '6.3-astra': sol.map(rate => rate * 1.8), // user override
  '6.2-sol': sol, '6.2-sol-work': sol, '6.2-astra': [8, 0.40, 40],
  '6.1-sol': sol, '6.1-terra': [1, 0.05, 5],
  '6-astra': [10, 1, 50], '6-sol': [2, 0.2, 10], '6-luna': [0.1, 0.01, 0.5],
  '5.6-sol': [5, 0.5, 30], '5.6-terra': [2, 0.2, 12], '5.6-luna': [0.2, 0.02, 1.2],
  '5.5': [5, 0.5, 30], '5.4': [2.5, 0.25, 15],
  '5.4-mini': [0.75, 0.075, 4.5], '5.4-nano': [0.2, 0.02, 1.25],
  '5.3-codex': gpt52, '5.2': gpt52, '5.2-codex': gpt52,
  '5.1': gpt5, '5.1-codex': gpt5, '5.1-codex-max': gpt5, '5.1-codex-mini': gpt5mini,
  '5': gpt5, '5-codex': gpt5, '5-mini': gpt5mini, '5-nano': [0.05, 0.005, 0.4],
  '6.2-astra-law': [8, 0.4, 40], '6-astra-law': [10, 1, 50],
  '6-rosalind-research': [10, 1, 50],
  '5.5-rosalind-research': [5, 0.5, 25], '5.5-rosalind-discovery': [5, 0.5, 25],
}));

function estimateUSD(v, model, tier='default') {
  if (v?.cached == null || typeof model !== 'string') return null;
  // Reasoning effort does not change token rates. Only match known base IDs.
  const slug = model.trim().toLowerCase().replace(/^gpt-/, '')
    .replace(/-(?:minimal|low|medium|high|xhigh)$/, '').replace(/-\d{4}-\d{2}-\d{2}$/, '');
  const rate = prices.get(slug);
  if (!rate) return null;
  let factor = 1;
  if (['fast','priority'].includes(tier)) {
    if (/^6\.[23]-/.test(slug)) factor = 2;
    else if (/^6(?:\.1)?-/.test(slug)) factor = 2.5;
    else return null;
  } else if (['ultrafast','ultra_fast'].includes(tier)) {
    if (slug.startsWith('6.2-')) factor = 6;
    else if (slug === '6.1-sol' || slug === '6-astra') factor = 8;
    else return null;
  } else if (!['default','standard','auto'].includes(tier)) return null;
  return ((v.input-v.cached)*rate[0] + v.cached*rate[1] + v.output*rate[2]) * factor / 1e6;
}

function addCost(previous, usd) {
  return previous === null || usd === null ? null : (previous ?? 0) + usd;
}

function metrics(x) {
  if (!x) return null;
  const input = number(x.input_tokens), output = number(x.output_tokens);
  if (input == null || output == null) return null;
  const cached = number(x.cached_input_tokens), reasoning = number(x.reasoning_output_tokens);
  return {input, output, cached: cached <= input ? cached : null,
    reasoning: reasoning <= output ? reasoning : null, total: number(x.total_tokens) ?? input + output};
}

// The DB stores the logical .jsonl name even after compression. A resumed
// or rewritten thread may use a newer rollout with a second UUID suffix.
function matches(file,id) {
  const name=path.basename(file).replace(/\.zst$/,'');
  if(!name.startsWith('rollout-') || !name.endsWith('.jsonl')) return false;
  const base=name.slice(0,-6);
  const k=base.lastIndexOf('_');
  return base.endsWith('-'+id) || (k>=0 && base.slice(0,k).endsWith('-'+id) && uuid.test(base.slice(k+1)));
}
function checked(root,file,id) {
  if(!file || !matches(file,id)) return;
  const real=fs.realpathSync(file);
  if (['sessions','archived_sessions'].some(dir=>real.startsWith(path.join(root,dir)+path.sep))
      && matches(real,id)) return real;
}
function locate(root,id) {
  const dbPath=path.join(root,'state_5.sqlite');
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      const {DatabaseSync}=require('node:sqlite');
      db=new DatabaseSync(dbPath,{readOnly:true});
      const file=db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id)?.rollout_path;
      if (file && matches(file,id)) {
        const plain=file.replace(/\.zst$/,'');
        for (const candidate of [plain,plain+'.zst']) {
          if (fs.existsSync(candidate)) return checked(root,candidate,id);
        }
      }
    } catch {} finally {db?.close()}
  }
  const ms=parseInt(id.replaceAll('-','').slice(0,12),16);
  const dirs=[0,-1,1].map(days=>{
    const d=new Date(ms+days*86400000);
    return path.join(root,'sessions',String(d.getFullYear()),String(d.getMonth()+1).padStart(2,'0'),String(d.getDate()).padStart(2,'0'));
  });
  dirs.push(path.join(root,'archived_sessions'));
  for(const dir of dirs){
    try {
      const names=fs.readdirSync(dir).filter(f=>matches(f,id)).sort();
      if(names.length) {
        const latest=names.at(-1).replace(/\.zst$/,'');
        return checked(root,path.join(dir,names.includes(latest)?latest:latest+'.zst'),id);
      }
    } catch {}
  }
}

// Old clients emit cumulative token_count snapshots, including repeated
// snapshots on rate-limit changes. Price each increment at that turn's rate.
function legacyUsage(s,info,stamp) {
  const last=metrics(info.last_token_usage), total=metrics(info.total_token_usage);
  if (!last) return;
  if (total && s.total && total.input===s.total.input && total.output===s.total.output &&
      total.cached===s.total.cached) return;
  const previous=s.total;
  s.last=last; s.total=total; s.stamp=stamp;
  const model=s.contextModel ?? s.model;
  const tier=s.contextTier ?? s.tier;
  // Early forks can begin with inherited, context-only snapshots before
  // their first task. Keep the baseline for subtraction, not billing.
  if (s.fork && !s.turnId && !model && !last.input && !last.output && last.total>0) return;
  // A compaction snapshot may contain context size but no last-request breakdown.
  if (last.total===last.input+last.output) last.usd=estimateUSD(last,model,tier);
  if(!total) return;
  const input=total.input-(previous?.input??0), output=total.output-(previous?.output??0);
  const cached=total.cached==null || (previous && previous.cached==null)
    ? null : total.cached-(previous?.cached??0);
  const complete=input>=0 && output>=0 && cached!=null && cached>=0 && cached<=input &&
    (previous || (input===last.input && output===last.output && cached===last.cached));
  const delta=complete ? {input,output,cached} : null;
  const usd=estimateUSD(delta,model,tier);
  s.legacyUSD=addCost(s.legacyUSD,usd);
  if (s.legacyUSD!=null) {
    total.usd=s.legacyUSD;
    s.checkpoints?.set(signature(total),s.legacyUSD);
  }
  if (!s.turnId || !delta) return;
  const prior=s.turn;
  const reasoning=total.reasoning==null || (previous && previous.reasoning==null)
    ? null : total.reasoning-(previous?.reasoning??0);
  s.turn={input:(prior?.input??0)+input,cached:(prior?.cached??0)+cached,
    output:(prior?.output??0)+output,total:(prior?.total??0)+input+output,
    reasoning:reasoning==null || reasoning<0 || (prior && prior.reasoning==null)
      ? null : (prior?.reasoning??0)+reasoning,
    usd:addCost(prior?.usd,usd)};
  // Exact request counts cannot be recovered from a merged increment.
  if (last.input!==input || last.output!==output || last.cached!==cached) {
    s.count=null; if(!prior) s.first=null;
  } else if (s.count!=null) {
    s.first??=last; s.count++;
  }
  s.pending=false;
}

function signature(v) {
  return v && v.cached!=null ? [v.input,v.cached,v.output].join('/') : null;
}
function opening(total,last) {
  if (!total || total.cached==null || last.cached==null) return null;
  const input=total.input-last.input, cached=total.cached-last.cached, output=total.output-last.output;
  return input>=cached && cached>=0 && output>=0 ? {input,cached,output,total:input+output} : null;
}

function consume(s, line) {
  // Never parse or store chat text, tool responses, auth data, or prompts.
  const head = line.subarray(0,200).toString();
  // Read only the fork flag from the metadata header (not its instructions).
  if (/^\{[^{}]*"type"\s*:\s*"session_meta"/.test(head)) {
    const meta=line.subarray(0,2048).toString().split('"base_instructions"')[0];
    if (meta.includes(s.id) && /"forked_from_id"\s*:\s*"[a-f0-9-]{36}"/i.test(meta)) s.fork=true;
    return;
  }
  if (line.length > 65536 || !/"type"\s*:\s*"(token_usage_record|event_msg|turn_context)"/.test(head)) return;
  if (!/token_usage_record|token_count|task_started|thread_settings_applied|turn_context/.test(head)) return;
  let row;
  try {row=JSON.parse(line.toString())} catch {return}
  const p=row.payload;
  if (!p) return;
  if (row.type==='turn_context') {
    s.contextModel=p.model;
    s.contextTier=p.service_tier;
    s.contextTurn=p.turn_id;
    return;
  }
  if (row.type==='event_msg') {
    if (p.type==='thread_settings_applied' && p.thread_id===s.id) {
      s.tier=p.thread_settings?.service_tier ?? 'default';
      s.model=p.thread_settings?.model;
    }
    if (p.type==='task_started' && p.turn_id && s.turnId!==p.turn_id) {
      s.turnId=p.turn_id; s.turn=null; s.first=null; s.count=0; s.pending=true;
      if (s.contextTurn!==p.turn_id) s.contextModel=s.contextTier=undefined;
      s.limit=number(p.model_context_window) ?? s.limit;
    }
    if (p.type==='token_count' && p.info) {
      s.limit=number(p.info.model_context_window) ?? s.limit;
      if (!s.modern && !s.foreign) legacyUsage(s,p.info,Date.parse(row.timestamp));
    }
    return;
  }
  if (row.type!=='token_usage_record') return;
  if (p.thread_id!==s.id) {s.foreign=true;return}
  const last=metrics(p.usage);
  if (!last) return;
  if (p.response_id) {
    s.seen ??= new Set();
    if (s.seen.has(p.response_id)) return;
    s.seen.add(p.response_id);
  }
  if (!s.modern) {
    s.opening=opening(metrics(p.thread_token_usage),last);
    if (s.opening && signature(s.opening)===signature(s.total) && s.legacyUSD!=null) {
      s.pricedTokens=s.total.total;
      s.threadUSD=s.legacyUSD;
      s.opening=null;
    }
  }
  if (!s.modern || p.turn_id!==s.turnId) {s.turnId=p.turn_id;s.count=0;s.first=null}
  s.modern=true; s.pending=false;
  // Price each request before summing, even when the model or speed changes.
  const sameTurn=!s.contextTurn || s.contextTurn===p.turn_id;
  last.usd=estimateUSD(last, p.model ?? (sameTurn ? s.contextModel : null) ?? s.model,
    p.service_tier ?? (sameTurn ? s.contextTier : null) ?? s.tier);
  s.turnUSD=addCost(s.count ? s.turnUSD : 0, last.usd);
  s.threadUSD=addCost(s.threadUSD, last.usd);
  s.first ??= last; s.count++; s.last=last; s.turn=metrics(p.turn_token_usage);
  s.total=metrics(p.thread_token_usage); s.stamp=Date.parse(row.timestamp);
  s.requestSum=s.count===1 ? last.total : s.requestSum+last.total;
  if (s.turn) s.turn.usd=s.turn.total===s.requestSum ? s.turnUSD : null;
  // Never label the price of one surviving segment as the cost of the whole chat.
  s.pricedTokens=(s.pricedTokens??0)+last.total;
  if (s.total) {
    s.total.usd=s.total.total===s.pricedTokens ? s.threadUSD : null;
    if (s.checkpoints && s.total.cached!=null && s.total.total===s.pricedTokens+(s.opening?.total??0))
      s.checkpoints.set(signature(s.total),s.threadUSD);
  }
}

// Stream through the same bounded line reader for compressed and plain files.
// The only retained data is usage metadata, never a decompressed transcript.
async function scan(s,st,compressed) {
  let carry=Buffer.alloc(0),skip=false,pos=s.offset;
  const sink=new Writable({write(bytes,encoding,done){
    try {
      let from=0;
      while(from<bytes.length) {
        const end=bytes.indexOf(10,from);
        if(end<0) {
          if(carry.length+bytes.length-from>65536) skip=true;
          if(!skip) carry=Buffer.concat([carry,bytes.subarray(from)]);
          break;
        }
        if(!skip) consume(s,carry.length?Buffer.concat([carry,bytes.subarray(from,end)]):bytes.subarray(from,end));
        carry=Buffer.alloc(0);skip=false;from=end+1;s.offset=pos+from;
      }
      pos+=bytes.length;
      done();
    } catch(err) {done(err)}
  }});
  const file=fs.createReadStream(s.file,{flags:fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW,
    highWaterMark:128*1024,start:s.offset,end:st.size-1});
  if(compressed) {
    await pipeline(file,createZstdDecompress({chunkSize:128*1024}),sink);
    if(!skip && carry.length) consume(s,carry);
    s.offset=st.size;
  } else await pipeline(file,sink);
}

// A resumed chat can be split across files, sometimes with a discarded tail.
// Only join identical thread IDs at exact input, cache and output checkpoints.
async function priorCost(root,s) {
  const basename=path.basename(s.file);
  if (!basename.includes('-'+s.id+'_')) return s.fork ? 0 : null;
  const candidates=[];
  for (const name of ['sessions','archived_sessions']) {
    const dir=path.join(root,name);
    if(!fs.existsSync(dir)) continue;
    const files=await fs.promises.readdir(dir,{recursive:name==='sessions'});
    for (const f of files) {
      if (!matches(f,s.id) || path.basename(f)>=basename) continue;
      const file=checked(root,path.join(dir,f),s.id);
      if(file && file!==s.file && !(file.endsWith('.zst') && fs.existsSync(file.slice(0,-4)))) candidates.push(file);
    }
  }
  candidates.sort((a,b)=>path.basename(b).localeCompare(path.basename(a)));
  let target=s.opening,usd=0;
  for (const file of candidates) {
    const part={file,id:s.id,count:0,offset:0,checkpoints:new Map()};
    await scan(part,fs.statSync(file),file.endsWith('.zst'));
    const price=part.checkpoints.get(signature(target));
    if(price==null) continue;
    usd+=price;
    target=part.opening;
    if(!target?.total || (part.fork && !path.basename(file).includes('-'+s.id+'_'))) return usd;
  }
  return null;
}

class Logs {
  constructor(root=process.env.CODEX_HOME || path.join(os.homedir(),'.codex')) {
    this.root=fs.realpathSync(root);this.cache=new Map();this.pending=new Map();
  }
  read(id) {
    if(!uuid.test(id)) return Promise.resolve(null);
    if(!this.pending.has(id)) {
      this.pending.set(id,this.load(id).finally(()=>this.pending.delete(id)));
    }
    return this.pending.get(id);
  }
  async load(id) {
    let s=this.cache.get(id);
    const now=Date.now();
    let file=s?.file;
    if(!file || now-s.checkedAt>5000 || !fs.existsSync(file) ||
       (file.endsWith('.zst') && fs.existsSync(file.slice(0,-4)))) {
      file=locate(this.root,id);
      if(!file) {this.cache.delete(id);return null}
      if (s?.file===file) s.checkedAt=now;
    }
    const st=fs.statSync(file);
    if(!st.isFile()) return null;
    const compressed=file.endsWith('.zst');
    if(s?.file!==file || s.ino!==st.ino || s.size>st.size ||
        (s.mtime!==st.mtimeMs && (compressed || st.size===s.size)) || (compressed && s.size!==st.size))
      s={id,file,ino:st.ino,offset:0,count:0,checkedAt:now};
    this.cache.delete(id);
    if(s.offset<st.size) await scan(s,st,compressed);
    if(s.opening?.total && s.prefixUSD===undefined) {
      try {s.prefixUSD=await priorCost(this.root,s)} catch {s.prefixUSD=null}
    }
    if(s.opening?.total && s.total && s.total.total===s.opening.total+s.pricedTokens)
      s.total.usd=addCost(s.prefixUSD,s.threadUSD);
    s.size=st.size;s.mtime=st.mtimeMs;
    this.cache.set(id,s);
    if(this.cache.size>8) this.cache.delete(this.cache.keys().next().value);
    if(!s.last) return null;
    const {last,turn,total,first,count,limit,stamp,pending}=s;
    return {last,turn,total,first,count,limit,stamp,pending};
  }
}
module.exports={Logs,uuid,metrics,estimateUSD};
