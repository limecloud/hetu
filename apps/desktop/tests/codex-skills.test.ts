import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {CodexSkills} from "../src/main/agent/codex-skills.ts";
import {skillTrigger,skillsInText,validateSkillRefs} from "../src/shared/agent-skills.ts";

const cwd=path.resolve("skill-test-workspace"),skill=(name:string,suffix="")=>({name,path:path.join(cwd,"skills",name+suffix,"SKILL.md"),description:"固定技能说明"});
const answer=(skills:any[],errors:any[]=[])=>({data:[{cwd,skills,errors}]});

test("原生技能说明限长保留完整字符",async()=>{
 const rows=[598,599].map(n=>({...skill("proof-"+n),description:"文".repeat(n)+"𠮷名"}));
 const catalog=new CodexSkills({cwd,isCurrent:()=>true,request:async()=>answer(rows)});
 assert.deepEqual((await catalog.refresh()).skills.map(row=>row.description),["文".repeat(598)+"𠮷","文".repeat(599)]);
});

test("技能触发保留正文位置、环境变量、Shell表达式与完整词边界",()=>{
 for(const text of ["/","/hetu","请使用 /hetu","$","使用 $hetu"]){const trigger=skillTrigger(text,text.length);assert(trigger);assert.equal(trigger.skillsOnly,text[0]!=="/");}
 for(const text of ["$HOME","echo $PATH","$(pwd)","$5","$?","$_","/tmp/file","https://host/path"]){assert.equal(skillTrigger(text,text.length),undefined,text);}
 const refs=[skill("hetu"),skill("hetu-draft")];assert.deepEqual(skillsInText("$hetu-draft 写作。",refs),[refs[1]]);assert.deepEqual(skillsInText("$hetu，核对来源。",refs),[refs[0]]);assert.deepEqual(skillsInText("原文$hetu",refs),[]);
 assert.throws(()=>validateSkillRefs([{name:"a",path:"/a"},{name:"a",path:"/b"}]),/同一名称/);assert.throws(()=>validateSkillRefs([{name:"a",path:"/a\nfile"}]),/引用/);
});

test("目录限定原cwd、过滤禁用技能、同名路径分别呈现且固定分页不重读",async()=>{
 const rows=[skill("review","-one"),skill("review","-two"),{...skill("disabled"),enabled:false},...Array.from({length:70},(_,i)=>skill("skill-"+i))];let requests=0;
 const catalog=new CodexSkills({cwd,isCurrent:()=>true,request:async(method,params)=>{requests++;assert.equal(method,"skills/list");assert.deepEqual(params,{cwds:[cwd],forceReload:true});return answer(rows);}});
 const first=await catalog.refresh();assert.equal(first.skills.length,72);const page=catalog.page(0,32,first.revision);assert.equal(page.skills.length,32);assert.equal(page.next_offset,32);assert.notEqual(page.skills[0].path,page.skills[1].path);
 assert.equal(catalog.page(32,64,first.revision).next_offset,null);assert.equal(requests,1);assert.equal((await catalog.refresh()).revision,first.revision);
});

test("并发菜单发现共享原请求，目录改变拒绝旧修订及移除路径",async()=>{
 let resolve!:(value:unknown)=>void,requests=0;const response=new Promise(done=>resolve=done);
 const selected=skill("hetu-draft"),catalog=new CodexSkills({cwd,isCurrent:()=>true,request:async()=>{requests++;return requests===1?response:answer([skill("hetu-draft","-replacement")]);}});
 const [first,second]=[catalog.refresh(),catalog.refresh()];resolve(answer([selected]));const a=await first,b=await second;assert.equal(requests,1);assert.deepEqual(a,b);
 await assert.rejects(catalog.verify([selected]),/不在当前引擎目录/);assert.throws(()=>catalog.page(0,32,a.revision),/已变化/);
});

test("迟到连接拒绝且失败保留最后目录，不把失败或别的cwd当空",async()=>{
 let mode="ready",current=true,resolve!:(value:unknown)=>void;
 const catalog=new CodexSkills({cwd,isCurrent:()=>current,request:async()=>mode==="delayed"?new Promise(done=>resolve=done):mode==="failed"?Promise.reject(Error("private provider detail")):mode==="wrong"?{data:[{cwd:cwd+"-other",skills:[]}]}:answer([skill("review")])});
 const original=await catalog.refresh();mode="failed";await assert.rejects(catalog.refresh(),error=>/无法读取/.test((error as Error).message)&&!/(private)/.test((error as Error).message));assert.equal(catalog.page().revision,original.revision);
 mode="wrong";await assert.rejects(catalog.refresh(),/无法读取/);mode="delayed";const late=catalog.refresh();current=false;resolve(answer([skill("unrelated")]));await assert.rejects(late,/迟到/);assert.deepEqual(catalog.page().skills,original.skills);
});

test("目录预算保持完整分页，未支持与空目录分开",async()=>{
 const rows=Array.from({length:40},(_,i)=>({...skill("skill-"+i),description:"长".repeat(600)}));const catalog=new CodexSkills({cwd,isCurrent:()=>true,request:async()=>answer(rows)});
 const result=await catalog.refresh(),first=catalog.page(0,64,result.revision);assert(first.skills.length<40);assert(Buffer.byteLength(JSON.stringify(first))<13000);assert(first.next_offset!==null);
 const unsupported=new CodexSkills({cwd,isCurrent:()=>true,request:async()=>{throw Error("unknown variant `skills/list`");}});assert.equal((await unsupported.refresh()).state,"unsupported");
 const empty=new CodexSkills({cwd,isCurrent:()=>true,request:async()=>answer([])});assert.equal((await empty.refresh()).state,"ready");assert.equal(empty.page().total,0);
});
