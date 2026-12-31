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
  '6.3-astra': sol.map(rate => rate * 1.75), // user override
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

// For child threads keep only their own request deltas. Their cumulative
// counters can include a copy of the context from the spawning thread.
function recordUsage(s,stamp,key,usage,model,count=1) {
  if (!s.recent) return;
  // This list is shared with agent totals. Exclude review requests only
  // when summing the rolling window, never when pricing a thread.
  const autoReview=typeof model==='string' && model.trim().toLowerCase()==='codex-auto-review';
  if (s.agent) {
    s.recent.push({stamp,key,usd:usage.usd,autoReview,usage,count,root:s.rootTurn,turn:s.turnId});
  } else if (stamp>=s.since) s.recent.push({stamp,key,usd:usage.usd,autoReview});
}

function checkpoint(s,total,usd,ordinal,stamp,response) {
  if (s.checkpoints && total.cached!=null)
    s.checkpoints.set(signature(total),{usd,ordinal,stamp,response,root:s.rootTurn??s.turnId});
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
  s.contextTokens=last.total;
  if (!total && !last.input && !last.output) return;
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
  const exact=last.input===input && last.output===output && last.cached===cached;
  const reasoning=total.reasoning==null || (previous && previous.reasoning==null)
    ? null : total.reasoning-(previous?.reasoning??0);
  if (s.recent && (delta || last.input || last.output)) {
    const usage=delta ? {...delta,reasoning:number(reasoning),total:input+output,usd} : {...last,usd:null};
    recordUsage(s,stamp,s.id+'/'+stamp+'/'+signature(total),usage,model,exact?1:null);
  }
  s.legacyUSD=addCost(s.legacyUSD,usd);
  if (s.legacyUSD!=null) {
    total.usd=s.opening?.total ? null : s.legacyUSD;
    checkpoint(s,total,s.legacyUSD,ordinal,stamp);
  }
  if (!s.turnId || !delta) return;
  const prior=s.turn;
  s.turn={input:(prior?.input??0)+input,cached:(prior?.cached??0)+cached,
    output:(prior?.output??0)+output,total:(prior?.total??0)+input+output,
    reasoning:reasoning==null || reasoning<0 || (prior && prior.reasoning==null)
      ? null : (prior?.reasoning??0)+reasoning,
    usd:addCost(prior?.usd,usd)};
  // Exact request counts cannot be recovered from a merged increment.
  if (!exact) {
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
      if (/"parent_thread_id"\s*:\s*"[a-f0-9-]{36}"/i.test(meta)) s.agent=true;
      const parent=meta.match(/"forked_from_id"\s*:\s*"([a-f0-9-]{36})"/i)?.[1];
      if (parent && uuid.test(parent)) {
        s.fork=parent;
        s.forkStamp=Date.parse(meta.match(/"timestamp"\s*:\s*"([^"]+)"/)?.[1]);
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
    s.contextRoot=p.root_turn_id??p.parent_turn_id;
    if (s.turnId===p.turn_id && s.contextRoot) s.rootTurn=s.contextRoot;
    return;
  }
  if (row.type==='event_msg') {
    if (p.type==='thread_settings_applied' && p.thread_id===s.id) {
      s.tier=p.thread_settings?.service_tier ?? 'default';
      s.model=p.thread_settings?.model;
    }
    if (p.type==='task_started' && p.turn_id) {
      // A repeated header can change the window without resetting the turn.
      if (number(p.model_context_window)>0) s.limit=p.model_context_window;
      if (s.turnId===p.turn_id) return;
      s.turnId=p.turn_id; s.turn=null; s.first=null; s.count=0; s.pending=true;
      s.lastTier=undefined;
      s.rootTurn=p.root_turn_id??p.parent_turn_id??(s.contextTurn===p.turn_id?s.contextRoot:null);
      if (s.contextTurn!==p.turn_id) s.contextModel=s.contextTier=undefined;
    }
    if (p.type==='token_count' && s.recent) {
      const limits=p.rate_limits, primary=limits?.primary, stamp=Date.parse(row.timestamp);
      if ((!limits?.limit_id || limits.limit_id==='codex') && Number.isFinite(primary?.used_percent)
          && primary.used_percent>=0 && primary.used_percent<=100 && stamp>=(s.quota?.stamp??0)) {
        s.quota={stamp,remaining:Math.round(100-primary.used_percent),
          expires:number(primary.resets_at)*1000 || stamp+(number(primary.window_minutes)||180)*60000};
      }
    }
    if (p.type==='token_count' && p.info && (!p.thread_id || p.thread_id===s.id)) {
      // A compaction or window change can update either value without
      // billing a new request. Never replace the last receipt with it.
      if (number(p.info.model_context_window)>0) s.limit=p.info.model_context_window;
      const tokens=number(p.info.last_token_usage?.total_tokens);
      if (tokens!=null) s.contextTokens=tokens;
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
  if (s.turnId!==p.turn_id) s.rootTurn=s.contextTurn===p.turn_id?s.contextRoot:null;
  s.rootTurn=p.root_turn_id??p.parent_turn_id??s.rootTurn;
  if (!s.modern || p.turn_id!==s.turnId) {s.turnId=p.turn_id;s.count=0;s.first=null}
  s.modern=true; s.pending=false; s.contextTokens=last.total;
  // Price each request before summing, even when the model or speed changes.
  const sameTurn=!s.contextTurn || s.contextTurn===p.turn_id;
  const model=p.model ?? (sameTurn ? s.contextModel : null) ?? s.model;
  s.lastTier=p.service_tier ?? (sameTurn ? s.contextTier : null) ?? s.tier;
  last.usd=estimateUSD(last,model,s.lastTier);
  s.turnUSD=addCost(s.count ? s.turnUSD : 0, last.usd);
  s.threadUSD=addCost(s.threadUSD, last.usd);
  s.first ??= last; s.count++; s.last=last; s.turn=metrics(p.turn_token_usage);
  s.total=metrics(p.thread_token_usage); s.stamp=Date.parse(row.timestamp);
  if (s.recent)
    recordUsage(s,s.stamp,p.response_id || s.id+'/'+s.stamp+'/'+signature(s.total),last,model);
  s.requestSum=s.count===1 ? last.total : s.requestSum+last.total;
  if (s.turn) s.turn.usd=s.turn.total===s.requestSum ? s.turnUSD : null;
  // Never label the price of one surviving segment as the cost of the whole chat.
  s.pricedTokens=(s.pricedTokens??0)+last.total;
  if (s.total) {
    s.total.usd=s.total.total===s.pricedTokens ? s.threadUSD : null;
    if (s.total.total===s.pricedTokens+(s.opening?.total??0))
      checkpoint(s,s.total,s.threadUSD,row.ordinal,s.stamp,p.response_id);
  }
}

// Stream through the same bounded line reader for compressed and plain files.
// The only retained data is usage metadata, never a decompressed transcript.
async function scan(s,st,compressed) {
  const empty=Buffer.alloc(0);
  let carry=empty,skip=false,pos=s.offset;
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
        carry=empty;skip=false;from=end+1;s.offset=pos+from;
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
      const {fork,forkStamp,boundary,opening,checkpoints}=part;
      return {fork,forkStamp,boundary,opening,checkpoints};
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
    let until=Infinity;
    const inherited=new Map(),responses=new Set();
    s.inherited=s.historyResponses=undefined;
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
      let parent=id===s.id && !s.agent ? s.fork : null;
      let boundary=id===s.id ? s.boundary : null;
      let forkStamp=id===s.id ? s.forkStamp : null;
      for (const file of files) {
        const part=await this.index(file,id);
        if (!s.agent) parent??=part.fork;
        boundary??=part.boundary;
        // Resuming a fork may produce a fresh metadata header. Preserve
        // the original split time when an older segment is available.
        if (Number.isFinite(part.forkStamp) && (!Number.isFinite(forkStamp) || part.forkStamp<forkStamp))
          forkStamp=part.forkStamp;
        // Match all three counters, never a parent's current price. Reject
        // records at or beyond the fork even if a later rewrite has a match.
        const hit=part.checkpoints.get(signature(target));
        if (!hit || (limit!=null && hit.ordinal!=null && hit.ordinal>=limit)) continue;
        if (hit.usd==null) return null;
        // Only inherit agent work belonging to turns actually kept at the
        // fork. Remember parent response IDs to suppress replayed usage.
        for (const entry of part.checkpoints.values()) {
          if (entry.response) responses.add(entry.response);
          if (id!==s.id && entry.root) {
            if (!inherited.has(id)) inherited.set(id,{
              until:Number.isFinite(until)?until:hit.stamp,turns:new Set()
            });
            inherited.get(id).turns.add(entry.root);
          }
          if (entry===hit) break;
        }
        usd+=hit.usd;
        target=part.opening;
        if (!target?.total) {
          s.inherited=inherited;
          s.historyResponses=responses;
          return usd;
        }
      }
      if (!parent || visited.has(parent)) return null;
      id=parent;
      current=locate(this.root,id);
      limit=boundary;
      if (Number.isFinite(forkStamp)) until=Math.min(until,forkStamp);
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

// A conversation, its agent tree and rolling usage share one reader per file.
// No timers or filesystem watchers: work is driven solely by panel requests.
class IndexedFiles {
  constructor(root) {
    this.root=root;
    this.files=new Map();
    this.pending=new Map();
    this.version=0;
    this.activeCount=0;
    this.agentCount=0;
  }
  async read(row,now,agent=false,resolved) {
    // SQLite can contain an alias of the resolved root (e.g. /var on
    // macOS). Only pay for canonicalization when the prefix differs.
    if (typeof row.rollout_path!=='string') return null;
    if (!row.rollout_path.startsWith(this.root+path.sep)) {
      const file=indexedLog(this.root,row.id,row.rollout_path);
      if (!file) return null;
      row={id:row.id,rollout_path:file};
    }
    const key=row.rollout_path.replace(/\.zst$/,'');
    if (key!==row.rollout_path) row={id:row.id,rollout_path:key};
    // Always coalesce with an in-flight scan for the same logical file.
    // An agent needs full deltas and a foreground chat needs response IDs.
    while (this.pending.has(key)) {
      const state=await this.pending.get(key);
      if (state && state.id===row.id && (!agent || state.agent) &&
          (!resolved || (state.file===resolved && (state.foreground || !resolved.endsWith('.zst'))))) return state;
    }
    const task=this.load(row,now,agent,resolved).finally(()=>this.pending.delete(key));
    this.pending.set(key,task);
    return task;
  }
  async load({id,rollout_path},now,agent,resolved) {
    let s=this.files.get(rollout_path);
    this.files.delete(rollout_path);
    if (s?.id!==id || (agent && !s.agent) ||
        (resolved?.endsWith('.zst') && !s.foreground)) s=null;
    const fresh=s && now>=s.checked && now-s.checked<10000;
    if (!resolved && fresh && s.file.endsWith('.zst') && now-s.mtime>60000) {
      this.files.set(rollout_path,s);
      return s;
    }
    let file=resolved || (fresh?s.file:indexedLog(this.root,id,rollout_path));
    if (!file) return null;
    let st=fs.statSync(file,{throwIfNoEntry:false});
    if (!st && fresh && !resolved) {
      file=indexedLog(this.root,id,rollout_path);
      st=file && fs.statSync(file,{throwIfNoEntry:false});
    }
    if (!st?.isFile()) return null;
    const compressed=file.endsWith('.zst');
    if (s?.file!==file || s.ino!==st.ino || s.size>st.size ||
        (compressed && s.size!==st.size) ||
        (s.mtime!==st.mtimeMs && (compressed || s.size===st.size))) {
      s={id,file,ino:st.ino,offset:0,count:0,recent:[],agent,checked:now};
    }
    if (!fresh) s.checked=now;
    s.since=now-threeHours;
    // An incomplete trailing line will be read again when more bytes arrive.
    if (s.size!==st.size || s.mtime!==st.mtimeMs) {
      const previousCount=s.recent.length;
      if (s.offset<st.size) await scan(s,st,compressed);
      s.version=++this.version;
      // Streaming progress and window-only events do not change agent costs.
      if (s.agent && (s.deltaVersion==null || s.recent.length!==previousCount)) s.deltaVersion=s.version;
    }
    s.size=st.size;s.mtime=st.mtimeMs;
    // Retain full response IDs for the foreground chat to deduplicate
    // prediction receipts and child requests, even in compressed archives.
    if (resolved) s.foreground=true;
    if (compressed && !s.foreground) s.seen=undefined;
    if (!s.agent && s.recent.some(r=>r.stamp<s.since))
      s.recent=s.recent.filter(r=>r.stamp>=s.since);
    this.files.set(rollout_path,s);
    // A fixed cap below the size of a single tree evicts every entry on
    // every refresh. Keep the working set plus a small margin for switches.
    const capacity=this.agentCount+this.activeCount+64;
    while (this.files.size>capacity) this.files.delete(this.files.keys().next().value);
    return s;
  }
}

class RecentUsage {
  constructor(root,files) {
    this.root=root;
    this.files=files;
  }
  read(now=Date.now()) {
    return this.pending??=this.load(now).finally(()=>{this.pending=null});
  }
  async load(now) {
    const since=now-threeHours;
    let rows,usd=0;
    try { rows=recentThreads(this.root,Math.floor(since/1000)) }
    catch {
      // An independent account reading can still be valid, but a partial
      // sum cannot stand in for all of the user's recent model calls.
      rows={active:[],older:[]};
      usd=null;
    }
    this.files.activeCount=rows.active.length;
    const extra=this.supplement?.recent(since,now);
    let quota=extra?.quota;
    const seen=new Set();
    for (const [index,row] of rows.active.concat(rows.older).entries()) {
      const active=index<rows.active.length;
      if (!active && quota?.stamp>=since) break;
      const s=await this.files.read(row,now).catch(()=>null);
      if (!s) {
        if (active) usd=null;
        continue;
      }
      if (s.quota && s.quota.stamp<=now && (!quota || s.quota.stamp>quota.stamp)) quota=s.quota;
      if (!active) continue;
      for (const r of s.recent) {
        if (r.autoReview || !(r.stamp>=since && r.stamp<=now) || seen.has(r.key)) continue;
        seen.add(r.key);
        usd=addCost(usd,r.usd);
      }
    }
    // Prefer the native request, including its explicit service tier, if a
    // client also writes a prediction receipt into an indexed rollout.
    if (extra) {
      for (const r of extra.records) {
        if (seen.has(r.key)) continue;
        seen.add(r.key);
        usd=addCost(usd,r.usd);
      }
    }
    return {recentUSD:usd,remaining:quota?.expires>now ? quota.remaining : null};
  }
}

// Follow only spawn relationships, including archived and nested agents.
// UNION also terminates on cycles. Forks and side chats are not spawn edges.
function descendants(root,owners) {
  const dbPath=path.join(root,'state_5.sqlite');
  if (!fs.existsSync(dbPath)) return [];
  const {DatabaseSync}=require('node:sqlite');
  const db=new DatabaseSync(dbPath,{readOnly:true});
  try {
    return db.prepare(`WITH RECURSIVE tree(owner,id) AS (
      SELECT value,value FROM json_each(?)
      UNION
      SELECT tree.owner,e.child_thread_id FROM tree
        JOIN thread_spawn_edges e ON e.parent_thread_id=tree.id
    )
    SELECT tree.owner,tree.id,t.rollout_path,t.updated_at FROM tree
      LEFT JOIN threads t ON t.id=tree.id WHERE tree.id<>tree.owner`).all(JSON.stringify(owners));
  } finally {db.close()}
}

function plus(a,b) {
  const out={};
  for (const k of ['input','cached','output','reasoning','total','usd'])
    out[k]=a?.[k]==null || b[k]==null ? null : a[k]+b[k];
  return out;
}

function mergeAgents(s,base,entries) {
  const seen=new Set(),parents=new Map();
  // New clients provide root_turn_id directly. Some logs reference an
  // intermediate agent turn instead, including when an agent gets reused.
  for (const {state} of entries) {
    for (const r of state?.recent??[])
      if (r.turn && r.root && r.root!==r.turn) parents.set(r.turn,r.root);
  }
  const current=s.rootTurn??s.turnId;
  let {total,turn,count,stamp,pending}=base;
  let incomplete=false;
  for (const {owner,state} of entries) {
    const inherited=s.inherited?.get(owner);
    if (!state) {if (!inherited) incomplete=true;continue}
    for (const r of state.recent) {
      if (seen.has(r.key) || s.seen?.has(r.key) || s.historyResponses?.has(r.key)) continue;
      let root=r.root;
      for (let i=0;parents.has(root) && i<parents.size;i++) root=parents.get(root);
      if (inherited && (!inherited.turns.has(root) ||
          (Number.isFinite(inherited.until) && !(r.stamp<=inherited.until)))) continue;
      seen.add(r.key);
      if (total) total=plus(total,r.usage);
      if (Number.isFinite(r.stamp) && (!Number.isFinite(stamp) || r.stamp>stamp)) stamp=r.stamp;
      if (!inherited && current && root===current) {
        turn=turn ? plus(turn,r.usage) : {...r.usage};
        count=count==null || r.count==null ? null : count+r.count;
        pending=false;
      }
    }
  }
  if (incomplete && total) total={...total,usd:null};
  // Cache only the fields that include agent contributions. The context
  // window, occupied tokens and last receipt always come from the parent.
  return {total,turn,count,stamp,pending};
}

async function withAgents(s,base,files) {
  const owners=new Set([s.id,...(s.inherited?.keys()??[])]);
  let rows;
  try {rows=descendants(files.root,[...owners])} catch {return base}
  files.agentCount=rows.length;
  if (!rows.length) return base;
  const entries=[],now=Date.now(),prev=s.agents;
  let changed=!prev || prev.baseTotal!==s.total || prev.baseTurn!==s.turn || prev.last!==s.last ||
    prev.turnId!==s.turnId || prev.root!==s.rootTurn || prev.inherited!==s.inherited || prev.price!==s.total?.usd;
  // Historical trees can contain hundreds of archived files. Reuse the
  // merged result while their indexed paths and timestamps are unchanged.
  // Live agents bypass this fast path even between SQLite updates.
  if (!changed && now<prev.recheck && rows.length===prev.versions.length && rows.every((r,i)=>{
    const old=prev.versions[i];
    return old.version!=null && r.updated_at>0 && r.updated_at*1000<now-threeHours &&
      r.owner===old.owner && r.id===old.id && r.rollout_path===old.file && r.updated_at===old.updated;
  })) return {...base,...prev.result};
  for (const row of rows) {
    if (owners.has(row.id)) continue;
    const state=await files.read(row,now,true).catch(()=>null);
    const old=prev?.versions[entries.length];
    if (!old || old.owner!==row.owner || old.id!==row.id || old.version!==state?.deltaVersion) changed=true;
    entries.push({owner:row.owner,id:row.id,state,file:row.rollout_path,updated:row.updated_at});
  }
  const result=!changed && entries.length===prev.versions.length ? prev.result : mergeAgents(s,base,entries);
  const versions=entries.map(({owner,id,state,file,updated})=>({owner,id,file,updated,version:state?.deltaVersion}));
  s.agents={recheck:now+60000,baseTotal:s.total,baseTurn:s.turn,last:s.last,turnId:s.turnId,root:s.rootTurn,
    inherited:s.inherited,price:s.total?.usd,versions,result};
  return {...base,...result};
}

class Logs {
  constructor(root=process.env.CODEX_HOME || path.join(os.homedir(),'.codex')) {
    this.root=fs.realpathSync(root);this.cache=new Map();this.pending=new Map();
    this.files=new IndexedFiles(this.root);
    this.recent=new RecentUsage(this.root,this.files);
    this.history=new HistoryCosts(this.root);
  }
  async panel(id) {
    const [usage,summary]=await Promise.all([this.read(id).catch(()=>null),this.recent.read().catch(()=>null)]);
    const data={...usage,...summary};
    return this.recent.supplement?.merge(id,data,this.cache.get(id))??data;
  }
  // A sample inherits the loaded thread's speed. Reuse the indexed,
  // incremental reader without pricing a branch or traversing its agents.
  async serviceTier(id,turn) {
    const file=locate(this.root,id);
    if(!file)return;
    const s=await this.files.read({id,rollout_path:file},Date.now());
    if(s?.turnId!==turn)return;
    return s.lastTier??(s.contextTurn===turn?s.contextTier:null)??s.tier;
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
    this.cache.delete(id);
    s=await this.files.read({id,rollout_path:file},now,false,file);
    if (!s) return null;
    s.checkedAt??=now;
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
    this.cache.set(id,s);
    if(this.cache.size>8) {
      const oldest=this.cache.keys().next().value, previous=this.cache.get(oldest);
      previous.foreground=false;
      if(previous.file.endsWith('.zst')) previous.seen=undefined;
      this.cache.delete(oldest);
    }
    const {last,turn,total,first,count,limit,stamp,pending,contextTokens}=s;
    if(!last) return limit && contextTokens!=null ? {limit,contextTokens} : null;
    return withAgents(s,{last,turn,total,first,count,limit,stamp,pending,contextTokens:contextTokens??last.total},this.files);
  }
}
module.exports={Logs,uuid,metrics,estimateUSD,plus};
