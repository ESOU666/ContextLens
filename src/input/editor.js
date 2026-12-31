// Return an immutable snapshot of a single editor. The caller also checks
// the root, thread, URL and composition state before using its write closure.
(function snapshot(editor){
  if(!editor?.isConnected||editor.closest('[inert],[hidden]'))throw Error('editor');
  const area=editor instanceof HTMLTextAreaElement;
  if(area?(editor.disabled||editor.readOnly):!editor.isContentEditable)throw Error('editor');
  let control;
  if(!area){
    // The ProseMirror DOM is mounted beneath React's composer controller.
    // Match the editor by identity, never by which chat last had focus.
    for(let el=editor;el&&!control;el=el.parentElement){
      const key=Object.keys(el).find(k=>k.startsWith('__reactFiber$'));
      if(!key)continue;
      for(let f=el[key],n=0;f&&n<60&&!control;f=f.return,n++){
        for(const c of [f.memoizedProps?.composerController,f.memoizedProps?.value?.composerController]){
          if(c?.view?.dom===editor&&!c.view.isDestroyed){control=c;break}
        }
      }
      if(el.hasAttribute?.('data-codex-composer-root'))break;
    }
  }
  let text='',start,end,write,unchanged,restore;
  const full=(a,b)=>a===0&&b===text.length;
  if(control){
    const view=control.view,{doc,selection,storedMarks}=view.state;
    if(!view.editable||view.composing||control.isInputActive===false)throw Error('composition');
    // Keep presentation in this local snapshot. Only visible text and UTF-16
    // offsets are passed to the model. References are not just text styles.
    const style=m=>/^(?:strong|bold|em|italic|underline|strikethrough|strike|code)$/.test(m.type.name);
    let styled=false;
    function inspect(marks){
      if(!marks)return;
      for(const mark of marks){
        if(style(mark))styled=true;
        else if(mark.type.name!=='startend'&&mark.type.name!=='literalPaste')throw Error('rich');
      }
    }
    inspect(storedMarks);
    doc.descendants(n=>{
      if(!n.isText&&!['paragraph','hard_break','hardBreak'].includes(n.type.name))throw Error('rich');
      inspect(n.marks);
    });
    const plain=pos=>doc.textBetween(0,pos,'\n','\n');
    text=plain(doc.content.size);
    // The common case is a collapsed caret at the end of the last
    // paragraph. Avoid walking the full document twice more on every key.
    const offset=pos=>pos===doc.content.size-1?text.length:plain(pos).length;
    start=offset(selection.from);
    end=selection.from===selection.to?start:offset(selection.to);
    const usable=()=>control.view===view&&!view.isDestroyed&&view.editable&&!view.composing&&control.isInputActive!==false;
    unchanged=caret=>usable()&&view.state.doc===doc&&
      (!caret||(view.state.selection.eq(selection)&&view.state.storedMarks===storedMarks));
    // Compute spans only when applying a rewrite. Ignore metadata boundaries
    // and preserve the formatting of unchanged or uniquely relocated phrases.
    function formatted(a,b,value){
      const old=text.slice(a,b),runs=[];
      let pos=0,first=true;
      doc.descendants(n=>{
        if(n.isTextblock){if(!first)pos++;first=false;return}
        if(!n.isText){pos++;return}
        const left=Math.max(pos,a)-a;
        pos+=n.text.length;
        const right=Math.min(pos,b)-a;
        if(left>=right||!n.marks.length)return;
        const marks=n.marks.filter(style),prev=runs.at(-1);
        if(!marks.length)return;
        if(prev?.end===left&&marks.length===prev.marks.length&&marks.every((m,i)=>m.eq(prev.marks[i])))prev.end=right;
        else runs.push({start:left,end:right,marks});
      });
      const at=new Array(value.length);
      let prefix=0,suffix=0;
      while(prefix<old.length&&old[prefix]===value[prefix])prefix++;
      while(suffix<old.length-prefix&&suffix<value.length-prefix&&old.at(-suffix-1)===value.at(-suffix-1))suffix++;
      for(const {start,end,marks} of runs){
        if(start===0&&end===old.length)at.fill(marks);
        else if(end<=prefix)at.fill(marks,start,end);
        else if(start>=old.length-suffix)at.fill(marks,start+value.length-old.length,end+value.length-old.length);
        else{
          const phrase=old.slice(start,end),i=value.indexOf(phrase);
          if(i>=0&&i===value.lastIndexOf(phrase)&&old.indexOf(phrase)===old.lastIndexOf(phrase))
            at.fill(marks,i,i+phrase.length);
        }
      }
      // Use native text nodes, never parse model output as HTML or Markdown.
      const {schema}=view.state;
      let base=0;
      const blocks=value.split('\n').map(line=>{
        const nodes=[];
        for(let i=0,j;i<line.length;i=j){
          j=i+1;
          while(j<line.length&&at[base+j]===at[base+i])j++;
          nodes.push(schema.text(line.slice(i,j),at[base+i]));
        }
        base+=line.length+1;
        return schema.nodes.paragraph.create(null,nodes);
      });
      return doc.type.create(null,blocks);
    }
    restore=current=>{
      if(!usable()||!current.same()||view.state.doc.type!==doc.type)return null;
      const tr=view.state.tr.replaceWith(0,view.state.doc.content.size,doc.content);
      tr.setSelection(selection.getBookmark().resolve(tr.doc)).setStoredMarks(storedMarks);
      view.dispatch(tr);
      view.focus();
      return view.state.doc.eq(doc)?snapshot(editor):null;
    };
    write=(a,b,value,expected)=>{
      if(!unchanged(true)||(!full(a,b)&&(a!==start||b!==end)))return false;
      if(styled&&a<b){
        const replacement=formatted(a,b,value),tr=view.state.tr;
        if(full(a,b)){
          tr.replaceWith(0,doc.content.size,replacement.content);
          tr.setSelection(selection.constructor.atEnd(tr.doc));
        }else tr.replaceSelection(replacement.slice(1,replacement.content.size-1,true));
        if(tr.doc.textBetween(0,tr.doc.content.size,'\n','\n')!==expected)return false;
        view.dispatch(tr);
        view.focus();
        return true;
      }
      if(full(a,b)){
        if(typeof control.setPromptText!=='function')return false;
        control.setPromptText(value,{format:'plain'});
      }else{
        if(typeof control.insertTextAtSelection!=='function')return false;
        control.insertTextAtSelection(value);
      }
      view.focus();
      return true;
    };
  }else if(area){
    text=editor.value;
    start=editor.selectionStart;end=editor.selectionEnd;
    // Chromium can reset an unfocused textarea to 0:0 while the user is
    // pressing a panel button. A real move inside the editor still expires
    // the suggestion. write() restores the saved range before insertion.
    unchanged=caret=>!editor.disabled&&!editor.readOnly&&editor.value===text&&
      (!caret||(editor.selectionStart===start&&editor.selectionEnd===end)||
       (document.activeElement?.id==='context-lens-input-panel'&&!editor.selectionStart&&!editor.selectionEnd));
    write=(a,b,value)=>{
      editor.focus({preventScroll:true});
      if(document.activeElement!==editor||editor.value!==text)return false;
      editor.setSelectionRange(a,b);
      if(document.execCommand('insertText',false,value))return true;
      if(editor.value!==text)return false;
      editor.setRangeText(value,a,b,'end');
      editor.dispatchEvent(new InputEvent('input',{bubbles:true,inputType:'insertText',data:value}));
      return true;
    };
  }else{
    // Read through inline style wrappers even if the native controller is
    // unavailable. Skip prediction decorations and never copy HTML.
    const sel=window.getSelection();
    const range=sel?.rangeCount?sel.getRangeAt(0).cloneRange():null;
    const active=range&&editor.contains(range.startContainer)&&editor.contains(range.endContainer);
    const mark=(node,offset)=>{
      if(!active)return;
      if(range.startContainer===node&&range.startOffset===offset)start=text.length;
      if(range.endContainer===node&&range.endOffset===offset)end=text.length;
    };
    function visit(node){
      if(node.nodeType===3){
        if(active&&range.startContainer===node)start=text.length+range.startOffset;
        if(active&&range.endContainer===node)end=text.length+range.endOffset;
        text+=node.data;return;
      }
      if(node.nodeType!==1)return;
      if(node!==editor){
        if(node.matches('.ProseMirror-widget,.ProseMirror-trailingBreak,.ProseMirror-separator,[data-cumberbatch],[data-placeholder-widget]'))return;
        if(node.matches('[contenteditable=false],[data-mention],[data-attachment]')||
          !['P','DIV','BR','SPAN','STRONG','B','EM','I','U','S','DEL','STRIKE','CODE'].includes(node.tagName))throw Error('rich');
        if(node.tagName==='BR'){
          if(node.parentElement.childNodes.length!==1)text+='\n';
          return;
        }
        if((node.tagName==='P'||node.tagName==='DIV')&&node.previousSibling)text+='\n';
      }
      let i=0;
      for(const child of node.childNodes){mark(node,i++);visit(child)}
      mark(node,i);
    }
    visit(editor);
    const anchored=active&&Number.isInteger(start)&&Number.isInteger(end);
    if(!anchored)start=end=text.length;
    write=(a,b,value)=>{
      if(!editor.isConnected)return false;
      const r=document.createRange();
      if(full(a,b))r.selectNodeContents(editor);
      else if(anchored&&a===start&&b===end){
        if(!editor.contains(range.startContainer)||!editor.contains(range.endContainer))return false;
        r.setStart(range.startContainer,range.startOffset);r.setEnd(range.endContainer,range.endOffset);
      }else if(a===text.length&&b===a){r.selectNodeContents(editor);r.collapse(false)}
      else return false;
      editor.focus({preventScroll:true});
      if(document.activeElement!==editor)return false;
      const current=window.getSelection();
      current.removeAllRanges();current.addRange(r);
      return document.execCommand('insertText',false,value);
    };
  }
  if(text.length>8000||start>end||end>text.length)throw Error('large');
  const draft=Object.freeze({text,start,end});
  function same(caret=true){
    try{
      if(!editor.isConnected||editor.closest('[inert],[hidden]'))return false;
      if(unchanged)return unchanged(caret);
      const other=snapshot(editor);
      return text===other.text&&(!caret||document.activeElement!==editor||
        (start===other.start&&end===other.end));
    }catch{return false}
  }
  function apply(a,b,value){
    if(!same()||typeof value!=='string'||(!value&&!full(a,b))||a<0||a>b||b>text.length)return null;
    const expected=text.slice(0,a)+value+text.slice(b);
    if(expected.length>8000||!write(a,b,value,expected))return null;
    const after=snapshot(editor);
    return after.text===expected?after:null;
  }
  return {...draft,same,apply,restore:restore??(current=>current.apply(0,current.text.length,text))};
})
