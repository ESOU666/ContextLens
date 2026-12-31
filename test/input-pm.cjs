// Optional ProseMirror integration fixture for input-native-ui.cjs. Bundle only in
// the test browser. No npm package is needed to build or run the app.
const {EditorView}=require('prosemirror-view');
const {EditorState,TextSelection}=require('prosemirror-state');
const {Schema}=require('prosemirror-model');
const {schema:basic}=require('prosemirror-schema-basic');
const {history,undo}=require('prosemirror-history');
// Native plain text may carry source positions or literal-paste metadata.
const schema=new Schema({nodes:basic.spec.nodes,marks:basic.spec.marks.append({
  startend:{attrs:{start:{},end:{}},toDOM:()=>['span',0]},
  literalPaste:{inclusive:false,excludes:'',toDOM:()=>['span',{'data-prompt-literal-paste':''},0]}
})});
const doc=(text,marks=[])=>schema.node('doc',null,text.split('\n').map(line=>
  schema.node('paragraph',null,line?[schema.text(line,marks.map(name=>
    schema.marks[name].create({start:0,end:line.length})))]:[])));
const mount=document.querySelector('[data-composer-input]');
mount.replaceChildren();
const view=new EditorView(mount,{state:EditorState.create({doc:doc('请保留开头。\n我想问，。还有后缀。'),plugins:[history()]})});
let inserts=0,sets=0;
const control={
  view,isInputActive:true,
  insertTextAtSelection(text){inserts++;view.dispatch(view.state.tr.insertText(text));view.focus()},
  setPromptText(text,options){
    if(options?.format!=='plain'||options.literalMarkdown!=null)throw Error('expected plain text');
    sets++;load(text,['literalPaste']);
  }
};
mount.__reactFiber$fixture={memoizedProps:{composerController:control}};
view.dom.setAttribute('style','white-space:pre-wrap;min-height:70px;outline:0');
const caret=1+'请保留开头。'.length+2+'我想问，'.length;
function select(from,to=from){
  view.focus();
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc,from,to)));
}
function load(text,marks){
  const tr=view.state.tr.replaceWith(0,view.state.doc.content.size,doc(text,marks).content);
  view.dispatch(tr.setSelection(TextSelection.atEnd(tr.doc)));
}
select(caret);
window.pmTest={
  read:()=>({text:view.state.doc.textBetween(0,view.state.doc.content.size,'\n'),inserts,sets,
    strong:Array.from(view.dom.querySelectorAll('strong'),n=>n.textContent).join(''),
    em:Array.from(view.dom.querySelectorAll('em'),n=>n.textContent).join('')}),
  snapshot:()=>({doc:view.state.doc.toJSON(),selection:view.state.selection.toJSON()}),
  select,caret,load,undo:()=>undo(view.state,view.dispatch),
  mark:(name,from,to)=>view.dispatch(view.state.tr.addMark(from,to,schema.marks[name].create(
    name==='link'?{href:'https://example.invalid/'}:null))),
  unmark:(name,from,to)=>view.dispatch(view.state.tr.removeMark(from,to,schema.marks[name]))
};
