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
function indexedLog(root,id,file) {
  if (!uuid.test(id) || typeof file!=='string' || !matches(file,id)) return;
  const plain=file.replace(/\.zst$/,'');
  for (const candidate of [plain,plain+'.zst']) {
    if (fs.existsSync(candidate)) return checked(root,candidate,id);
  }
}
function locate(root,id) {
  const dbPath=path.join(root,'state_5.sqlite');
  if (fs.existsSync(dbPath)) {
    let db;
    try {
      const {DatabaseSync}=require('node:sqlite');
      db=new DatabaseSync(dbPath,{readOnly:true});
      const file=db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(id)?.rollout_path;
      const indexed=indexedLog(root,id,file);
      if (indexed) return indexed;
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
function legacyUsage(s,info,stamp,ordinal) {
  const last=metrics(info.last_token_usage), total=metrics(info.total_token_usage);
  if (!last) return;
  if (total && s.total && total.input===s.total.input && total.output===s.total.output &&
      total.cached===s.total.cached) return;
  let previous=s.total;
  s.last=last; s.total=total; s.stamp=stamp;
  const model=s.contextModel ?? s.model;
  const tier=s.contextTier ?? s.tier;
  // Old forks either replay the whole prefix or begin with a cumulative
  // baseline. Only the latter needs an external price for inherited use.
  if (s.fork && !s.turnId && !model && !last.input && !last.output && last.total>0) {
    s.opening=total;
    s.legacyUSD=0;
    return;
  }
  // A compaction snapshot may contain context size but no last-request breakdown.
  if (last.total===last.input+last.output) last.usd=estimateUSD(last,model,tier);
  if(!total) return;
  if (s.fork && !previous && last.total===last.input+last.output) {
    const baseline=opening(total,last);
    if (baseline?.total) previous=s.opening=baseline;
  }
  const input=total.input-(previous?.input??0), output=total.output-(previous?.output??0);
  const cached=total.cached==null || (previous && previous.cached==null)
    ? null : total.cached-(previous?.cached??0);
  const complete=input>=0 && output>=0 && cached!=null && cached>=0 && cached<=input &&
    (previous || (input===last.input && output===last.output && cached===last.cached));
  const delta=complete ? {input,output,cached} : null;
  const usd=estimateUSD(delta,model,tier);
  if (s.recent && stamp>=s.since && (delta || last.input || last.output))
    s.recent.push({stamp,usd,key:s.id+'/'+stamp+'/'+signature(total)});
  s.legacyUSD=addCost(s.legacyUSD,usd);
  if (s.legacyUSD!=null) {
    total.usd=s.opening?.total ? null : s.legacyUSD;
    s.checkpoints?.set(signature(total),{usd:s.legacyUSD,ordinal});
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
  // Read only the current thread's ancestry, never instructions or a replayed header.
  if (/^\{[^{}]*"type"\s*:\s*"session_meta"/.test(head)) {
    const meta=line.subarray(0,2048).toString().split('"base_instructions"')[0];
    if (meta.match(/"id"\s*:\s*"([^"]+)"/)?.[1]===s.id) {
      const parent=meta.match(/"forked_from_id"\s*:\s*"([a-f0-9-]{36})"/i)?.[1];
      if (parent && uuid.test(parent)) {
        s.fork=parent;
        s.boundary=number(Number(meta.match(/"forked_from_ordinal_exclusive"\s*:\s*(\d+)/)?.[1]));
      }
    }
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
    if (p.type==='token_count' && s.recent) {
      const limits=p.rate_limits, primary=limits?.primary, stamp=Date.parse(row.timestamp);
      if ((!limits?.limit_id || limits.limit_id==='codex') && Number.isFinite(primary?.used_percent)
          && primary.used_percent>=0 && primary.used_percent<=100 && stamp>=(s.quota?.stamp??0)) {
        s.quota={stamp,remaining:Math.round(100-primary.used_percent),
          expires:number(primary.resets_at)*1000 || stamp+(number(primary.window_minutes)||180)*60000};
      }
    }
    if (p.type==='token_count' && p.info) {
      s.limit=number(p.info.model_context_window) ?? s.limit;
      if (!s.modern && !s.foreign) legacyUsage(s,p.info,Date.parse(row.timestamp),row.ordinal);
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
    const baseline=opening(metrics(p.thread_token_usage),last);
    if (baseline && signature(baseline)===signature(s.total) && s.legacyUSD!=null) {
      s.pricedTokens=baseline.total-(s.opening?.total??0);
      s.threadUSD=s.legacyUSD;
    } else s.opening=baseline;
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
  if (s.recent && s.stamp>=s.since)
    s.recent.push({stamp:s.stamp,usd:last.usd,key:p.response_id || s.id+'/'+s.stamp+'/'+signature(s.total)});
  s.requestSum=s.count===1 ? last.total : s.requestSum+last.total;
  if (s.turn) s.turn.usd=s.turn.total===s.requestSum ? s.turnUSD : null;
  // Never label the price of one surviving segment as the cost of the whole chat.
  s.pricedTokens=(s.pricedTokens??0)+last.total;
  if (s.total) {
    s.total.usd=s.total.total===s.pricedTokens ? s.threadUSD : null;
    if (s.checkpoints && s.total.cached!=null && s.total.total===s.pricedTokens+(s.opening?.total??0))
      s.checkpoints.set(signature(s.total),{usd:s.threadUSD,ordinal:row.ordinal});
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

// Keep only numerical checkpoints and lineage for an old log. Sibling forks
// can reuse the same decompression, even when their split points differ.
class HistoryCosts {
  constructor(root) {
    this.root=root;
    this.parts=new Map();
  }
  async index(file,id) {
    const st=fs.statSync(file);
    const prev=this.parts.get(file);
    this.parts.delete(file);
    if (prev && prev.ino===st.ino && prev.size===st.size && prev.mtime===st.mtimeMs) {
      this.parts.set(file,prev);
      return prev.value;
    }
    const part={file,id,count:0,offset:0,checkpoints:new Map()};
    const value=scan(part,st,file.endsWith('.zst')).then(()=>{
      const {fork,boundary,opening,checkpoints}=part;
      return {fork,boundary,opening,checkpoints};
    });
    this.parts.set(file,{ino:st.ino,size:st.size,mtime:st.mtimeMs,value});
    if (this.parts.size>32) this.parts.delete(this.parts.keys().next().value);
    try {return await value}
    catch (err) {
      if (this.parts.get(file)?.value===value) this.parts.delete(file);
      throw err;
    }
  }
  async priorCost(s) {
    let target=s.opening,usd=0,id=s.id,current=s.file,limit=null;
    const visited=new Set();
    // A resumed chat can have older segments with a discarded tail. List
    // candidate names once per lookup, only if a split segment is involved.
    let names;
    while (current && !visited.has(id)) {
      visited.add(id);
      const files=id===s.id ? [] : [current];
      const base=path.basename(current);
      if (base.includes('-'+id+'_')) {
        if (!names) {
          names=[];
          for (const name of ['sessions','archived_sessions']) {
            const dir=path.join(this.root,name);
            if (!fs.existsSync(dir)) continue;
            for (const f of await fs.promises.readdir(dir,{recursive:name==='sessions'}))
              if (/\.jsonl(?:\.zst)?$/.test(f)) names.push(path.join(dir,f));
          }
          names.sort((a,b)=>path.basename(b).localeCompare(path.basename(a)));
        }
        for (const f of names) {
          if (!matches(f,id) || path.basename(f)>=base) continue;
          if (f.endsWith('.zst') && fs.existsSync(f.slice(0,-4))) continue;
          const file=checked(this.root,f,id);
          if (file && file!==current) files.push(file);
        }
      }
      let parent=id===s.id ? s.fork : null;
      let boundary=id===s.id ? s.boundary : null;
      for (const file of files) {
        const part=await this.index(file,id);
        parent??=part.fork;
        boundary??=part.boundary;
        // Match all three counters, never a parent's current price. Reject
        // records at or beyond the fork even if a later rewrite has a match.
        const hit=part.checkpoints.get(signature(target));
        if (!hit || (limit!=null && hit.ordinal!=null && hit.ordinal>=limit)) continue;
        if (hit.usd==null) return null;
        usd+=hit.usd;
        target=part.opening;
        if (!target?.total) return usd;
      }
      if (!parent || visited.has(parent)) return null;
      id=parent;
      current=locate(this.root,id);
      limit=boundary;
    }
    return null;
  }
}

const threeHours=180*60000;
// Use the updated_at index for discovery. The per-request model, cache,
// timestamp and quota are in the indexed rollout, not the thread totals.
function recentThreads(root,cutoff) {
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(path.join(root,'state_5.sqlite'),{readOnly:true});
  try {
    const active=db.prepare(`SELECT id,rollout_path FROM threads
      WHERE updated_at >= ? ORDER BY updated_at DESC`).all(cutoff);
    // After a long idle period the last quota snapshot may still be valid.
    const older=db.prepare(`SELECT id,rollout_path FROM threads
      WHERE updated_at < ? ORDER BY updated_at DESC LIMIT 8`).all(cutoff);
    return {active,older};
  } finally {db.close()}
}

class RecentUsage {
  constructor(root) {
    this.root=root;
    this.files=new Map();
  }
  read(now=Date.now()) {
    return this.pending??=this.load(now).finally(()=>{this.pending=null});
  }
  async load(now) {
    const since=now-threeHours;
    let rows;
    try { rows=recentThreads(this.root,Math.floor(since/1000)) }
    catch { return {recentUSD:null,remaining:null} }
    let quota,usd=0;
    const keep=new Map(),seen=new Set();
    for (const [index,{id,rollout_path}] of rows.active.concat(rows.older).entries()) {
      const active=index<rows.active.length;
      if (!active && quota?.stamp>=since) break;
      const file=indexedLog(this.root,id,rollout_path);
      const st=file && fs.statSync(file,{throwIfNoEntry:false});
      if (!st?.isFile()) {
        if (active) usd=null;
        continue;
      }
      if (!active && quota?.stamp>=st.mtimeMs) continue;
      const compressed=file.endsWith('.zst');
      let s=this.files.get(file);
      if (!s || s.ino!==st.ino || s.size>st.size || (compressed && s.size!==st.size) ||
          (s.mtime!==st.mtimeMs && (compressed || s.size===st.size))) {
        s={id,file,ino:st.ino,offset:0,count:0,recent:[]};
      }
      s.since=since;
      try {
        if (s.offset<st.size) await scan(s,st,compressed);
      } catch {
        this.files.delete(file);
        if (active) usd=null;
        continue;
      }
      s.size=st.size;s.mtime=st.mtimeMs;
      keep.set(file,s);
      if (s.quota && s.quota.stamp<=now && (!quota || s.quota.stamp>quota.stamp)) quota=s.quota;
      if (!active) continue;
      s.recent=s.recent.filter(r=>r.stamp>=since);
      for (const r of s.recent) {
        if (r.stamp>now || seen.has(r.key)) continue;
        seen.add(r.key);
        usd=addCost(usd,r.usd);
      }
    }
    this.files=keep;
    return {recentUSD:usd,remaining:quota?.expires>now ? quota.remaining : null};
  }
}

class Logs {
  constructor(root=process.env.CODEX_HOME || path.join(os.homedir(),'.codex')) {
    this.root=fs.realpathSync(root);this.cache=new Map();this.pending=new Map();
    this.recent=new RecentUsage(this.root);
    this.history=new HistoryCosts(this.root);
  }
  async panel(id) {
    const [usage,summary]=await Promise.all([this.read(id).catch(()=>null),this.recent.read().catch(()=>null)]);
    return {...usage,...summary};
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
    if (s.opening?.total && s.total) {
      // Price inherited usage once. Later appends only change the branch cost.
      const key=signature(s.opening);
      if (key && (key!==s.prefixKey || (s.prefixUSD==null && now>=s.retryAfter))) {
        s.prefixKey=key;
        try {s.prefixUSD=await this.history.priorCost(s)} catch {s.prefixUSD=null}
        s.retryAfter=Date.now()+60000;
      }
      const complete=!s.modern || s.total.total===s.opening.total+s.pricedTokens;
      const own=s.modern ? s.threadUSD : s.legacyUSD;
      s.total.usd=complete && key && s.prefixUSD!=null ? addCost(s.prefixUSD,own) : null;
    }
    s.size=st.size;s.mtime=st.mtimeMs;
    this.cache.set(id,s);
    if(this.cache.size>8) this.cache.delete(this.cache.keys().next().value);
    if(!s.last) return null;
    const {last,turn,total,first,count,limit,stamp,pending}=s;
    return {last,turn,total,first,count,limit,stamp,pending};
  }
}
module.exports={Logs,uuid,metrics,estimateUSD};
