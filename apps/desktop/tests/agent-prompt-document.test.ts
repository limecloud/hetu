import {test} from "node:test";
import assert from "node:assert/strict";
import {Schema} from "@tiptap/pm/model";
import {promptContent,promptText,promptTextOffset,promptTextPosition,promptSkillRefs,skillLabel,SKILL_NODE} from "../src/renderer/agent-prompt-document.ts";
import {recallPrompt,sentPrompts} from "../src/renderer/composer-history.ts";
import {cleanPromptPaste} from "../src/renderer/prompt-paste.ts";
import {insidePromptPath,mapPromptBlocks,promptBlocks,promptLineStyles,promptListBreak,promptFenceBreak,promptTab,type PromptBlocks} from "../src/renderer/prompt-markdown.ts";
import {Mapping,StepMap} from "@tiptap/pm/transform";
import type {SessionMessage} from "../src/agent-session-contract.ts";

const schema=new Schema({nodes:{doc:{content:"paragraph+"},paragraph:{group:"block",content:"inline*"},text:{group:"inline"},hardBreak:{inline:true,group:"inline"},[SKILL_NODE]:{inline:true,group:"inline",atom:true,selectable:true,attrs:{token:{default:""},path:{default:""}}}}});
const skill={name:"work-pets:create-pet",path:"/approved/skills/SKILL.md"};
test("文件名和通配路径内部保留标记，外层强调仍可编辑",()=>{
 for(const [word,index,length] of [["__init__.py，",6,2],["lib/*.js",4,1],["C:\\*abc*",3,1]] as const)assert.ok(insidePromptPath(word,index,index+length));
 for(const index of [1,12])assert.equal(insidePromptPath("(_src/app.ts_)",index,index+1),false);
 assert.equal(insidePromptPath("a/"+"x".repeat(256)+"*b",258,259),false);
});
test("多步编辑和组词保留未触及块的样式身份，边界和同文替换失效",()=>{
 const blocks=new Map([1,11,21,31,41].map(start=>[start,{end:start+6,id:Symbol()}]));
 const steps=[new StepMap([2,0,3]),new StepMap([26,2,2,40,0,1])];
 const result=mapPromptBlocks(blocks,new Mapping(steps));
 assert.deepEqual(result,mapPromptBlocks(mapPromptBlocks(blocks,new Mapping(steps.slice(0,1))),new Mapping(steps.slice(1))));
 assert.deepEqual([...result.keys()],[14,45]);
 assert.equal(result.get(14)?.id,blocks.get(11)?.id);
 assert.equal(result.get(45)?.end,51);
 assert.equal(blocks.get(41)?.end,47);
});
test("行样式预算计入重复标题、引用、列表、分隔线和围栏，超过阈值才降级",()=>{
 const text=["# 标题","# 标题","> 引用\n> 后续","- 项目","---","下划线\n===","```ts\nlet a\n```"].join("\n\n");
 const chunks=promptBlocks(text,new Map());
 for(const size of [20000,20001,19999])assert.equal(promptLineStyles(chunks,size,text),size<=20000);
 const long="```\n"+"x\n".repeat(199)+"```";
 assert.ok(promptLineStyles(promptBlocks(long,new Map()),10000,long));
});
test("输入样式仅解析变化的段落，重复原文共享语法树并清理已删除的段落",()=>{
 const cache:PromptBlocks=new Map();
 const lines=Array.from({length:100},(_,i)=>`**第${i}段**`);
 const before=promptBlocks(lines.join("\n\n"),cache);
 lines[20]="**这一段变长了**";
 lines.push(lines[0]);
 const text=lines.join("\n\n"),after=promptBlocks(text,cache);
 assert.equal(after.length,101);
 assert.equal(before.filter(({tree},i)=>tree===after[i].tree).length,99);
 assert.equal(after[0].tree,after[100].tree);
 assert.equal(cache.size,100);assert.ok(!cache.has("**第20段**"));
 after.forEach(({tree,offset},i)=>assert.equal(text.slice(offset,offset+tree.length),lines[i]));
 promptBlocks("",cache);assert.equal(cache.size,0);
});
test("超限段落保留原文，代码中的空行、短围栏及列表退出不污染其他段落",()=>{
 const samples=["字".repeat(5000),"字".repeat(5001),"*".repeat(200),"*".repeat(201),"**尾段**"];
 const cache:PromptBlocks=new Map();
 promptBlocks(samples.join("\n\n"),cache);
 assert.deepEqual([...cache.keys()],[samples[0],samples[2],samples[4]]);
 const large="```ts\n"+"a".repeat(34000)+"\n```\n";
 assert.deepEqual(promptBlocks(large+"**尾段**",cache).map(block=>block.offset),[large.length]);
 assert.equal(promptBlocks("```\n    ```\n\n**代码**\n```\n正文",cache).length,2);
 for(const nested of ["- 甲\n  - 乙\n    ```ts\n    x\n\n    **代码**\n    ```","- 甲\n  ```ts\n  x\n\n  **代码**"]){
  const [code,tail]=promptBlocks(nested+"\n**尾段**",cache);
  assert.match(code.tree.toString(),/FencedCode/);
  assert.doesNotMatch(code.tree.toString(),/StrongEmphasis/);
  assert.match(tail.tree.toString(),/StrongEmphasis/);
 }
 for(const code of ["````js\nconst a=1\n\n```\n**正文**\n````","~~~ts\n\n**正文**\n~~~","- ```js\n  const a=1\n\n  **正文**"]){
  const text=`开头\n${code}\n**尾段**`;
  const blocks=promptBlocks(text,cache);
  assert.equal(blocks.length,3);assert.match(blocks[1].tree.toString(),/FencedCode/);
  assert.doesNotMatch(blocks[1].tree.toString(),/StrongEmphasis/);
  assert.equal(blocks[2].offset,text.indexOf("**尾段**"));
 }
});
test("Tab 调整列表和围栏内选区，保留父级与焦点导航",()=>{
 const tab=(marked:string,back=false)=>{
   let text=marked.replaceAll("|","");
   const from=marked.indexOf("|"),to=Math.max(from,marked.lastIndexOf("|")-1);
   const changes=promptTab(text,from,to,back);
   for(const {start,end,text:replacement} of changes.reverse())text=text.slice(0,start)+replacement+text.slice(end);
   return changes.length?text:null;
 };
 assert.equal(tab("- 甲|"),null);
 assert.equal(tab("- 甲|",true),null);
 assert.equal(tab("- 甲\n- 乙|\n\t- 丙"),"- 甲\n  - 乙\n      - 丙");
 assert.equal(tab("1. 甲\n2. 乙|\n3. 丙"),"1. 甲\n   1. 乙\n2. 丙");
 assert.equal(tab("1. 甲\n   1. 乙|\n2. 丙",true),"1. 甲\n2. 乙\n3. 丙");
 assert.equal(tab("```\n|a\nb|\n```"),"```\n  a\n  b\n```");
 assert.equal(tab("- ```js\n  code|",true),null);
 assert.equal(tab("- ```js\n    code|",true),"- ```js\n  code");
});
test("列表退级只重排父级，已有闭合围栏不重复插入",()=>{
 const prefix="1. 甲\n   - 乙\n\n   - ",text=prefix+"\n2. 丙";
 const edit=promptListBreak(text,prefix.length)!;
 assert.equal(edit.text,"2. ");assert.equal(edit.start,prefix.length-5);
 assert.deepEqual(edit.changes,[{start:prefix.length+1,end:prefix.length+2,text:"3"}]);
 const code="```\nx\n\n";
 assert.equal(promptFenceBreak(code+"\n```",code.length,code.length)?.text,"\n");
 assert.equal(promptFenceBreak(code,code.length,code.length)?.text,"```\n");
 assert.equal(promptFenceBreak(code+"```",code.length+3,code.length+3),undefined);
});
test("技能显示名称与命名空间符合参考，发送仍保留原token及路径",()=>{
 assert.equal(skillLabel("$work-pets:create-pet"),"Create Pet (Work Pets)");assert.equal(skillLabel("$hetu_审阅"),"Hetu 审阅");
 const text="你好🌿 $work-pets:create-pet 核对\n\n结束\n",doc=schema.nodeFromJSON(promptContent(text,[skill]));assert.equal(promptText(doc),text);assert.deepEqual(promptSkillRefs(doc),[skill]);
});
test("只有确切获选引用恢复标签，普通变量／HTML／相近名称保持文字",()=>{
 const text="$HOME $work-pets:create-pet-other <$work-pets:create-pet>\n$work-pets:create-pet";
 assert.deepEqual(promptSkillRefs(schema.nodeFromJSON(promptContent(text))),[]);
 const doc=schema.nodeFromJSON(promptContent(text,[skill]));assert.deepEqual(promptSkillRefs(doc),[skill]);assert.equal(promptText(doc),text);assert.equal(doc.lastChild?.firstChild?.type.name,SKILL_NODE);
});
test("多行和Emoji的UTF-16位置双向一致，token内部只落在两侧",()=>{
 const text="🌿甲\n$work-pets:create-pet\n\n乙\n",doc=schema.nodeFromJSON(promptContent(text,[skill])),start=text.indexOf("$"),end=start+skill.name.length+1;
 for(let offset=0;offset<=text.length;offset++){
  const before=promptTextOffset(doc,promptTextPosition(doc,offset)),after=promptTextOffset(doc,promptTextPosition(doc,offset,"after"));
  assert.equal(before,offset>start&&offset<end?start:offset,`before ${offset}`);assert.equal(after,offset>start&&offset<end?end:offset,`after ${offset}`);
 }
 assert.equal(promptTextPosition(doc,9999),doc.content.size-1);
});
test("同名目录选中的文件不按名称猜路径，重复token只投影一个固定引用",()=>{
 const chosen={...skill,path:"/approved/second/SKILL.md"},doc=schema.nodeFromJSON(promptContent("$work-pets:create-pet 再看 $work-pets:create-pet",[chosen]));assert.deepEqual(promptSkillRefs(doc),[chosen]);assert.equal(doc.firstChild?.childCount,3);
});
test("历史回忆随原消息保存技能路径，末尾空白与同文消息不靠文字匹配",()=>{
 const other={...skill,path:"/approved/second/SKILL.md"},text="$work-pets:create-pet",message=(id:string,text:string,skillRefs?:typeof skill[]):SessionMessage=>({id,role:"user",text,at:id,delivery:"accepted",...(skillRefs?{skill_refs:skillRefs}:{})});
 const prompts=sentPrompts([message("one",text+" \n",[skill]),message("between","核对另一段"),message("two",text+"  ",[other])]);
 const latest=recallPrompt(prompts,undefined,"","back")!;assert.equal(latest.text,text);assert.deepEqual(latest.skillRefs,[other]);
 const middle=recallPrompt(prompts,latest.position,latest.text,"back")!,first=recallPrompt(prompts,middle.position,middle.text,"back")!;assert.equal(first.position?.id,"one");assert.deepEqual(first.skillRefs,[skill]);
 const doc=schema.nodeFromJSON(promptContent(first.text,first.skillRefs));assert.deepEqual(promptSkillRefs(doc),[skill]);
});
test("粘贴按上下文保留语言标记和组合表情，移除孤立标记",()=>{
  const notices:string[]=[];
  const clean=(text:string)=>cleanPromptPaste(text,message=>notices.push(message));
  for(const text of ["葛\u{e0100}","می\u200cخواهم","क\u094d\u200dष","\u200fשלום abc\u200e.","👩🏽‍💻","🏳️‍🌈","#\ufe0f\u20e3","🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}"])assert.equal(clean(text),text);
  assert.equal(clean("一\r\n二\u2028三\u2029四"),"一\n二\n三\n四");assert.equal(notices.length,0);
  assert.equal(clean("a\u200db\u200cc\u200ed\u200f\ufeff\ufe0f\u{e0100}"),"abcd");
  assert.match(notices[0],/7 个/);
  assert.equal(clean("\u05d0\u200e\u200f\u200eb"),"\u05d0\u200eb");
  assert.equal(clean("甲\ud800"+"\u200b".repeat(100000)+"\udc00葛\u{e0100}乙"),"甲葛\u{e0100}乙");
  assert.match(notices.at(-1)!,/100002 个/);
});
