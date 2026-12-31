'use strict';
// Exercise the actual app-server read API in a synthetic home. Never create a
// turn or load the user's credentials, configuration or threads.
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {spawn}=require('node:child_process');
const {randomUUID}=require('node:crypto');
const assert=require('node:assert/strict');
const {withServer,context}=require('../src/input/codex.cjs');
const {defaults,compose,excerpt}=require('../src/input/prompts.cjs');
function limits(){
  const item={status:'completed',items:[
    {type:'userMessage',content:[{type:'text',text:'起'+'甲'.repeat(3000)+'末'}]},
    {type:'reasoning',summary:['可见摘要','可见摘要',{type:'summary_text',text:'第二个摘要'}],content:['禁止带入']},
    {type:'agentMessage',phase:'commentary',text:'可见摘要'},
    {type:'agentMessage',phase:'commentary',text:'对照 ~/example/禁止带入 和 https://example.org/禁止带入'},
    {type:'agentMessage',phase:'commentary',text:'api_key=禁止带入'},
    {type:'agentMessage',phase:'commentary',text:'禁止带入',delivery:'other'},
    {type:'commandExecution',aggregatedOutput:'禁止带入'},
    {type:'agentMessage',phase:'commentary',text:'检查'+'乙'.repeat(3000)+'完成'},
    {type:'agentMessage',phase:'final_answer',text:'首\n~~~js\n  fn(7)\n~~~\n~~~\n禁止带入'+'丙'.repeat(1000)+'\n~~~\n'+'丁'.repeat(9000)+'尾'}
  ]};
  const rows=excerpt(Array(32).fill(item),32),r=rows[0];
  assert.equal(r.user.length,2000);assert.equal(r.assistant.length,8000);assert.equal(r.progress.length,2000);
  assert.match(r.progress,/^摘要 可见摘要\n摘要 第二个摘要\n进度 对照 和\n进度 检查.+完成$/);
  assert.match(r.assistant,/^首 ~~~js\n  fn\(7\)\n~~~/);
  assert.doesNotMatch(JSON.stringify(rows),/禁止带入/);
  assert.match(r.user,/^起.+….*末$/);assert.match(r.assistant,/^首[\s\S]*尾$/);
  for(const count of [8,16,32]){
    const req={engine:'compact',count,draft:'',mode:'next',scene:-1,hint:''};
    const selected=rows.slice(-count);
    const {history}=JSON.parse(compose(req,selected,defaults).text);
    assert.equal(history.reduce((n,row)=>n+row.user.length+row.progress.length+row.assistant.length,0),
      count*(2000+2000+8000));
    assert.deepEqual(history,selected);
  }
}
async function main(){
  limits();
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'lens-input-history-'));
  const id=randomUUID(),stamp='2026-12-17T12:00:00.000Z';
  const dir=path.join(home,'sessions/2026/12/17');
  const file=path.join(dir,'rollout-2026-12-17T12-00-00-'+id+'.jsonl');
  const emit=(type,payload)=>fs.appendFileSync(file,JSON.stringify({type,timestamp:stamp,payload})+'\n');
  try{
    fs.mkdirSync(dir,{recursive:true});
    emit('session_meta',{id,session_id:id,timestamp:stamp,cwd:home,originator:'codex',cli_version:'0.180.0',source:'cli',model_provider:'openai'});
    const expected=[];
    for(let i=1;i<=33;i++){
      const turn_id=randomUUID(),user='想弄懂缓存 '+i,assistant='需要区分本地和网络缓存 '+i;
      const summary='比较两类缓存 '+i,progress='正在核对 '+i;
      emit('event_msg',{type:'task_started',turn_id});
      emit('response_item',{type:'message',role:'user',content:[{type:'input_text',text:user}]});
      emit('event_msg',{type:'user_message',message:user,kind:'plain'});
      emit('response_item',{type:'reasoning',summary:[{type:'summary_text',text:summary}]});
      emit('event_msg',{type:'agent_reasoning',text:summary});
      for(const [phase,message] of [['commentary',progress],['final_answer',assistant]]){
        emit('response_item',{type:'message',role:'assistant',phase,content:[{type:'output_text',text:message}]});
        emit('event_msg',{type:'agent_message',message,phase});
      }
      emit('event_msg',{type:'task_complete',turn_id,last_agent_message:assistant});
      expected.push({user,progress:'摘要 '+summary+'\n进度 '+progress,assistant});
    }
    const old=fs.readFileSync(file);
    const launch=(bin,args,opts)=>spawn(bin,args,{...opts,
      env:{HOME:home,CODEX_HOME:home,PATH:'/usr/bin:/bin:/usr/sbin:/sbin'}});
    const read=async client=>{
      for(const count of [8,16,32]){
        const {rows,provider,check,model}=await context(client,{id,count},{model:'fixture-model',provider:'openai'});
        assert.equal(model,'gpt-6-luna');
        assert.deepEqual(rows,expected.slice(-count));
        assert.equal(provider,'openai');
        await check();
      }
      assert.deepEqual(old,fs.readFileSync(file));
    };
    const run=action=>withServer(new AbortController().signal,{launch},action);
    await run(read);
    // Real rollouts also contain phase-less answers, repeated user/Steer
    // messages and unfinished tasks seen as interrupted by another reader.
    const begin=message=>{
      const turn_id=randomUUID();
      emit('event_msg',{type:'task_started',turn_id});
      emit('event_msg',{type:'user_message',message,kind:'plain'});
      return turn_id;
    };
    const turn_id=begin('<response-annotations>隐藏批注</response-annotations>\n## My request:\n想了解写入延迟');
    emit('event_msg',{type:'user_message',message:'先不改代码',kind:'plain'});
    emit('event_msg',{type:'agent_message',message:'先看写入日志'});
    emit('event_msg',{type:'task_complete',turn_id,last_agent_message:'先看写入日志'});
    begin('这个延迟要怎么测？');
    emit('event_msg',{type:'agent_message',message:'统计耗时',phase:'commentary'});
    const open=fs.readFileSync(file);
    await run(async client=>{
      const source=await context(client,{id,count:8});
      assert.deepEqual(source.rows,[...expected.slice(-6),
        {user:'想了解写入延迟\n先不改代码',assistant:'先看写入日志'},
        {user:'这个延迟要怎么测？',progress:'进度 统计耗时',partial:true}]);
      await source.check();
      assert.deepEqual(open,fs.readFileSync(file));
    });
    console.log('内置 Codex 模拟 35 轮，8/16/32 轮问答、摘要、进度、中断、追加指令与复查通过，未调用模型。');
  }finally{fs.rmSync(home,{recursive:true,force:true,maxRetries:4})}
}
main().catch(e=>{console.error(e);process.exitCode=1});
