'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawn}=require('node:child_process');
const {pathToFileURL}=require('node:url');
const {connect}=require('../src/bridge.cjs');
const prefix='这两组实验的平均分差不多，但我更担心的是，';
const example={id:'01988888-0000-7000-a000-111111111111',text:prefix+'。先别改代码。',start:prefix.length,end:prefix.length};
function launch({ready,onFailure,makeInput,logs}){
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'lens-host-'));
  const file=path.join(tmp,'input.html');
  const html=`<!doctype html><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <style>*{box-sizing:border-box}body{margin:0;font:14px/1.65 system-ui}
      .entry{position:fixed;bottom:20px;left:5%;width:90%;padding:16px}
      textarea{width:100%;height:80px}button{font:inherit;border:none}</style>
    <div class="entry" data-codex-composer-root data-conversation-id="${example.id}">
      <div data-composer-input><textarea rows="3"></textarea></div><div class="bar"></div>
    </div>
    <script>
      const editor=document.querySelector('textarea');
      function choose(){
        editor.value=${JSON.stringify(example.text)};
        editor.focus();
        editor.setSelectionRange(${example.start},${example.end});
        editor.dispatchEvent(new Event('input',{bubbles:true}));
      }
      choose();
    </script>`;
  fs.writeFileSync(file,html,{mode:0o600});
  const url=pathToFileURL(file).href;
  const exe=['Microsoft Edge','Google Chrome','Chromium'].map(name=>'/Applications/'+name+'.app/Contents/MacOS/'+name).find(x=>fs.existsSync(x));
  const cleanup=()=>fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4});
  if(!exe){cleanup();throw Error('请先安装 Microsoft Edge 或 Google Chrome。')}
  const child=spawn(exe,['--user-data-dir='+path.join(tmp,'browser'),'--no-first-run','--no-default-browser-check',
    '--disable-background-networking','--disable-sync','--disable-extensions','--disable-background-mode',
    '--window-size=822,842','--remote-debugging-pipe','--headless=new',url],
    {stdio:['ignore','ignore','ignore','pipe','pipe']});
  child.once('close',cleanup);
  child.on('error',()=>onFailure?.());
  const startup=setTimeout(()=>{onFailure?.();child.kill('SIGKILL')},8500);
  child.once('exit',()=>clearTimeout(startup));
  const send=connect(child,logs??{panel:()=>null},u=>u===url,sid=>{clearTimeout(startup);ready?.({send,sid,child,url,tmp})},
    ()=>{onFailure?.();child.kill()},makeInput);
  return child;
}
module.exports={launch,example};
