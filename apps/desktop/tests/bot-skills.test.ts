import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,symlink,lstat,realpath} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {CodexSession} from "../src/main/agent/codex-session.ts";
import {declaredBotSkill,scanBotSkillProject,readBotSkillConfiguration,codexBotSkillRoots} from "../src/main/agent/bot-skills.ts";
import {botRecordDigest} from "../src/main/agent/bot-tools.ts";
const botId="bot_11111111-1111-4111-8111-111111111111",packageId="skillpackage_11111111-1111-4111-8111-111111111111";
const context={bot_ref:{bot_id:botId,revision:1,sha256:"1".repeat(64)},name:"技能测试",purpose:"核对来源隔离"};
const text=(name:string,body="固定方法")=>"---\nname: "+name+"\ndescription: >-\n  一份真实的\n  方法说明\n---\n"+body+"\n";
const hash=(bytes:Uint8Array)=>createHash("sha256").update(bytes).digest("hex");
async function fixture(){
 const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-skills-")),root=path.join(folder,"bots"),project=path.join(folder,"project");
 await mkdir(path.join(root,"profiles"),{recursive:true});await mkdir(path.join(root,"skill-profiles"));await mkdir(project);
 await writeFile(path.join(root,"profiles",botId+".json"),JSON.stringify({bot_id:botId,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:"codex"}}}));
 const save=async(sources:any[])=>writeFile(path.join(root,"skill-profiles",botId+".json"),JSON.stringify({bot_id:botId,revision:2,sources}));
 const skill=async(base:string,name:string,body?:string)=>{const directory=path.join(base,name);await mkdir(directory,{recursive:true});await writeFile(path.join(directory,"SKILL.md"),text(name,body));return path.join(directory,"SKILL.md");};
 return {folder,root,project,save,skill};
}
test("实际YAML声明、项目优先级与链接目录读取，不从文件夹推断名称",async()=>{
 const f=await fixture(),agents=path.join(f.project,".agents/skills"),claude=path.join(f.project,".claude/skills");
 assert.deepEqual(declaredBotSkill(text("declared-name")),{name:"declared-name",description:"一份真实的 方法说明"});
 assert.equal(declaredBotSkill("---\nname: first\nname: second\ndescription: bad\n---\n"),undefined);assert.equal(declaredBotSkill("没有声明"),undefined);
 const first=await f.skill(agents,"preferred"),fallback=await f.skill(claude,"fallback");assert.deepEqual((await scanBotSkillProject(f.project)).skills.map(row=>row.path),[await realpath(first)]);
 await writeFile(first,"没有声明");assert.deepEqual((await scanBotSkillProject(f.project)).skills.map(row=>row.path),[await realpath(fallback)]);
 if(process.platform!=="win32"){const shared=path.join(f.folder,"shared");await f.skill(shared,"linked");await symlink(path.join(shared,"linked"),path.join(agents,"team-link"),"dir");assert.equal((await scanBotSkillProject(f.project)).skills[0].name,"linked");}
});
test("项目正文变化更新实际摘要，聚合根只包含无冲突来源且不改项目字节",async()=>{
 const f=await fixture(),file=await f.skill(path.join(f.project,".agents/skills"),"reference");await f.save([{source_id:"project-a",label:"作者所选项目",kind:"project",root:f.project}]);
 const before=await readFile(file),configuration=await readBotSkillConfiguration(f.folder,context,undefined);assert(configuration);const prepared=await codexBotSkillRoots(configuration,[]);assert.equal(prepared.roots.length,1);assert.equal(prepared.loaded.conflicts.length,0);assert.deepEqual(await readFile(file),before);
 const conflict=await codexBotSkillRoots(configuration,[{name:"reference",path:"/inherited/reference/SKILL.md"}]);assert.deepEqual(conflict.roots,[]);assert.deepEqual(conflict.loaded.conflicts,["reference"]);
 await writeFile(file,text("reference","同名同说明，正文已变化"));const updated=await readBotSkillConfiguration(f.folder,context,undefined);assert.equal(updated!.inventory.skills_ref.sha256,configuration.inventory.skills_ref.sha256);assert.notEqual(updated!.inventory.inventory_sha256,configuration.inventory.inventory_sha256);
 await assert.rejects(readBotSkillConfiguration(f.folder,context,{workspace_id:"wrong",kind:"novel",object_id:"wrong"}),/作品范围/);
 assert.equal(await lstat(path.join(f.project,".agents/skills/reference/SKILL.md")).then(row=>row.isFile()),true);
});
test("自身固定包回读全部字节并拒绝篡改与目录链接，不混入其他Bot",async()=>{
 const f=await fixture(),relative="skill-packages/"+botId+"/"+packageId,packageRoot=path.join(f.root,relative),file=await f.skill(path.join(packageRoot,"skills"),"own-reference"),bytes=await readFile(file),files={"skills/own-reference/SKILL.md":hash(bytes)},sha=botRecordDigest(files);
 await writeFile(path.join(packageRoot,"manifest.json"),JSON.stringify({files,package_sha256:sha}));await f.save([{source_id:"own",label:"自身方法",kind:"own",package_id:packageId,package_sha256:sha,file_count:1}]);
 const configuration=await readBotSkillConfiguration(f.folder,context,undefined);assert.equal(configuration!.inventory.sources[0].status,"ready");assert.equal(configuration!.skills[0].name,"own-reference");
 await writeFile(file,text("own-reference","被替换的字节"));const changed=await readBotSkillConfiguration(f.folder,context,undefined);assert.equal(changed!.inventory.sources[0].status,"invalid");await assert.rejects(codexBotSkillRoots(changed!,[]),/原加载目录保持/);
 await assert.rejects(readBotSkillConfiguration(f.folder,{...context,bot_ref:{...context.bot_ref,bot_id:"bot_22222222-2222-4222-8222-222222222222"}},undefined),{code:"ENOENT"});
});
test("同名不同项目明确冲突，缺失项目保留来源而不伪造已加载",async()=>{
 const f=await fixture(),other=path.join(f.folder,"other");await f.skill(path.join(f.project,".agents/skills"),"same-name");await f.skill(path.join(other,".agents/skills"),"same-name");
 await f.save([{source_id:"a",label:"来源A",kind:"project",root:f.project},{source_id:"b",label:"来源B",kind:"project",root:other},{source_id:"c",label:"原项目",kind:"project",root:path.join(f.folder,"missing")}]);
 const configuration=await readBotSkillConfiguration(f.folder,context,undefined);assert.deepEqual(configuration!.inventory.conflicts,["same-name"]);assert.equal(configuration!.inventory.sources[2].status,"missing");assert.deepEqual((await codexBotSkillRoots(configuration!,[])).roots,[]);
});

test("后台技能读取期间停止原会话，迟到结果不能设置新根或覆盖原草稿",async()=>{
 const f=await fixture(),wire=path.join(f.folder,"wire.jsonl"),control=path.join(f.folder,"control.json"),binary=path.join(f.folder,"codex");
 await writeFile(wire,"");await writeFile(control,"{}");const quote=(value:string)=>"'"+value.replaceAll("'","'\\''")+"'";
 await writeFile(binary,"#!/bin/sh\nexec "+[process.execPath,createRequire(import.meta.url).resolve("./fixtures/codex-service-engine.mjs"),f.folder].map(quote).join(" ")+" \"$@\"\n",{mode:0o700});
 const previous=process.env.HETU_CODEX_BIN;process.env.HETU_CODEX_BIN=binary;
 const session=new CodexSession({client:"codex",profile:f.folder,cwd:path.join(f.folder,"sandbox"),machineDirectory:f.folder,transport:"stdio",launch:{client:"codex",surface:"gui",model:"gpt-6.1-sol",bot_context:context},emit:()=>{}});
 try{
  await session.start();await session.updateDraft("停止期间保留原稿");await f.skill(path.join(f.project,".agents/skills"),"late-source");await f.save([{source_id:"project",label:"来源",kind:"project",root:f.project}]);await writeFile(control,JSON.stringify({skill_delay_ms:500}));
  const refresh=session.refreshBotSkills(),rejected=assert.rejects(refresh,/技能更新未完成|所属会话已变化|连接/);let started=false;
  for(let attempt=0;attempt<100;attempt++){started=(await readFile(wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line)).some(row=>row.method==="skills/list");if(started)break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert(started);await session.stop();await rejected;assert.equal(session.snapshot().state,"stopped");assert.equal(session.snapshot().draft,"停止期间保留原稿");
  const calls=(await readFile(wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));assert.equal(calls.filter(row=>row.method==="skills/extraRoots/set").length,0);assert.equal(calls.filter(row=>row.method==="turn/start").length,0);
 }finally{await session.stop();if(previous===undefined)delete process.env.HETU_CODEX_BIN;else process.env.HETU_CODEX_BIN=previous;}
});
