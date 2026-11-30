import {test} from "node:test";
import assert from "node:assert/strict";
import {Schema} from "@tiptap/pm/model";
import {promptContent,promptText,promptTextOffset,promptTextPosition,promptSkillRefs,skillLabel,SKILL_NODE} from "../src/renderer/agent-prompt-document.ts";
import {recallPrompt,sentPrompts} from "../src/renderer/composer-history.ts";
import type {SessionMessage} from "../src/agent-session-contract.ts";

const schema=new Schema({nodes:{doc:{content:"paragraph+"},paragraph:{group:"block",content:"inline*"},text:{group:"inline"},hardBreak:{inline:true,group:"inline"},[SKILL_NODE]:{inline:true,group:"inline",atom:true,selectable:true,attrs:{token:{default:""},path:{default:""}}}}});
const skill={name:"work-pets:create-pet",path:"/approved/skills/SKILL.md"};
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
