import test from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,mkdir,writeFile,readFile,symlink,lstat,realpath} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {createHash} from "node:crypto";
import {createRequire} from "node:module";
import {CodexSession} from "../src/main/agent/codex-session.ts";
import {declaredBotSkill,scanBotSkillProject,readBotSkillConfiguration,botExtraSkillRoots} from "../src/main/agent/bot-skills.ts";
import {botRecordDigest} from "../src/main/agent/bot-tools.ts";
import {prepareExternalLaunch} from "../src/main/agent/external-ai-launch.ts";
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
test("技能说明兼容不同块缩进、多行、行内注释与引号内井号",()=>{
 const read=(description:string)=>declaredBotSkill(`---\nname: proof # 名称\ndescription: ${description}\n---\n正文`);
 assert.equal(read("文".repeat(599)+"𠮷名")?.description,"文".repeat(599));
 assert.equal(read("文".repeat(598)+"𠮷名")?.description,"文".repeat(598)+"𠮷");
 for(const field of ["|-\n    核对\n    人物", "\n  >-\n      核对\n      人物", "核对\n  人物 # 注释"]){
  assert.deepEqual(read(field),{name:"proof",description:"核对 人物"});
 }
 assert.deepEqual(read('"核对 # 人物" # 注释'),{name:"proof",description:"核对 # 人物"});
});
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
 const before=await readFile(file),configuration=await readBotSkillConfiguration(f.folder,context,undefined);assert(configuration);const prepared=await botExtraSkillRoots(configuration,[]);assert.equal(prepared.roots.length,1);assert.equal(prepared.loaded.conflicts.length,0);assert.deepEqual(await readFile(file),before);
 const conflict=await botExtraSkillRoots(configuration,[{name:"reference",path:"/inherited/reference/SKILL.md"}]);assert.deepEqual(conflict.roots,[]);assert.deepEqual(conflict.loaded.conflicts,["reference"]);
 await writeFile(file,text("reference","同名同说明，正文已变化"));const updated=await readBotSkillConfiguration(f.folder,context,undefined);assert.equal(updated!.inventory.skills_ref.sha256,configuration.inventory.skills_ref.sha256);assert.notEqual(updated!.inventory.inventory_sha256,configuration.inventory.inventory_sha256);
 await assert.rejects(readBotSkillConfiguration(f.folder,context,{workspace_id:"wrong",kind:"novel",object_id:"wrong"}),/作品范围/);
 assert.equal(await lstat(path.join(f.project,".agents/skills/reference/SKILL.md")).then(row=>row.isFile()),true);
});
test("自身固定包回读全部字节并拒绝篡改与目录链接，不混入其他Bot",async()=>{
 const f=await fixture(),relative="skill-packages/"+botId+"/"+packageId,packageRoot=path.join(f.root,relative),file=await f.skill(path.join(packageRoot,"skills"),"own-reference"),bytes=await readFile(file),files={"skills/own-reference/SKILL.md":hash(bytes)},sha=botRecordDigest(files);
 await writeFile(path.join(packageRoot,"manifest.json"),JSON.stringify({files,package_sha256:sha}));await f.save([{source_id:"own",label:"自身方法",kind:"own",package_id:packageId,package_sha256:sha,file_count:1}]);
 const configuration=await readBotSkillConfiguration(f.folder,context,undefined);assert.equal(configuration!.inventory.sources[0].status,"ready");assert.equal(configuration!.skills[0].name,"own-reference");
 await writeFile(file,text("own-reference","被替换的字节"));const changed=await readBotSkillConfiguration(f.folder,context,undefined);assert.equal(changed!.inventory.sources[0].status,"invalid");await assert.rejects(botExtraSkillRoots(changed!,[]),/原加载目录保持/);
 await assert.rejects(readBotSkillConfiguration(f.folder,{...context,bot_ref:{...context.bot_ref,bot_id:"bot_22222222-2222-4222-8222-222222222222"}},undefined),{code:"ENOENT"});
});
test("同名不同项目明确冲突，缺失项目保留来源而不伪造已加载",async()=>{
 const f=await fixture(),other=path.join(f.folder,"other");await f.skill(path.join(f.project,".agents/skills"),"same-name");await f.skill(path.join(other,".agents/skills"),"same-name");
 await f.save([{source_id:"a",label:"来源A",kind:"project",root:f.project},{source_id:"b",label:"来源B",kind:"project",root:other},{source_id:"c",label:"原项目",kind:"project",root:path.join(f.folder,"missing")}]);
 const configuration=await readBotSkillConfiguration(f.folder,context,undefined);assert.deepEqual(configuration!.inventory.conflicts,["same-name"]);assert.equal(configuration!.inventory.sources[2].status,"missing");assert.deepEqual((await botExtraSkillRoots(configuration!,[])).roots,[]);
});

test("Claude Bot 聊天与终端只挂载原 Bot 的技能链接", async () => {
 const f = await fixture(), cwd = path.join(f.folder, "sandbox");
 const skills = path.join(f.project, ".claude", "skills");
 const selected = await f.skill(skills, "linked-skill");
 await writeFile(path.join(f.project, ".claude", "settings.json"), "{}");
 const conflicting = path.join(f.folder, "other");
 await f.skill(skills, "same-name");
 await f.skill(path.join(conflicting, ".claude", "skills"), "same-name");
 await f.save([
  {source_id:"selected",label:"关联项目",kind:"project",root:f.project},
  {source_id:"other",label:"其他项目",kind:"project",root:conflicting},
 ]);
 await writeFile(path.join(f.root, "profiles", botId+".json"), JSON.stringify({
  bot_id:botId,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:"claude-code"}},
 }));
 const options = {
  providerId:"claude-code", directory:cwd, binary:process.execPath, codexBinary:process.execPath,
  mcp:process.execPath, cli:process.execPath, env:{...process.env,CLAUDE_CONFIG_DIR:path.join(f.folder,"account")},
  binding:{workspace:cwd,accessDirectory:f.folder,title:"Bot",localSettings:true}, botContext:context,
 };
 let refresh: (()=>Promise<boolean>) | undefined;
 let chatMount: string | undefined;
 for (const mode of ["structured", "tui"] as const) {
  const {args,refreshClaudeSkills} = await prepareExternalLaunch({...options, mode});
  const mount = args[args.indexOf("--add-dir") + 1];
  if (mode === "structured") { refresh=refreshClaudeSkills;chatMount=mount; }
  else assert.equal(!!refreshClaudeSkills, ["darwin","linux"].includes(process.platform));
  assert(args.includes("--add-dir"));
  assert.notEqual(mount, f.project);
  assert.equal(await realpath(path.join(mount, ".claude/skills/linked-skill/SKILL.md")), await realpath(selected));
  await assert.rejects(lstat(path.join(mount, ".claude/skills/same-name")), {code:"ENOENT"});
  await assert.rejects(lstat(path.join(mount, ".claude/settings.json")), {code:"ENOENT"});
  await assert.rejects(lstat(path.join(cwd, ".claude/skills")), {code:"ENOENT"});
 }
 await assert.rejects(prepareExternalLaunch({...options, mode:"structured", binding:{
  ...options.binding, workRef:{workspace_id:"wrong",kind:"novel",object_id:"wrong"},
 }}), /作品范围/);
 const ordinary = await prepareExternalLaunch({...options, mode:"structured", botContext:undefined});
 assert(!ordinary.args.includes("--add-dir"));
 await f.save([]);
 if (refresh) {
  assert.equal(await refresh(), true);
  assert.equal(await refresh(), false);
  await assert.rejects(lstat(path.join(chatMount!, ".claude/skills/linked-skill")), {code:"ENOENT"});
 }
 const reopened = await prepareExternalLaunch({...options, mode:"structured"});
 assert.equal(reopened.args.includes("--add-dir"), !!refresh);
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

test("Pi Bot 在图形和终端启动同时挂载自有包和项目技能", async () => {
 const f = await fixture();
 const file = await f.skill(path.join(f.project,".agents/skills"),"pi-reference");
 const packageRoot=path.join(f.root,"skill-packages",botId,packageId);
 const own=await f.skill(path.join(packageRoot,"skills"),"pi-own");
 const files={"skills/pi-own/SKILL.md":hash(await readFile(own))};
 const package_sha256=botRecordDigest(files);
 await writeFile(path.join(packageRoot,"manifest.json"),JSON.stringify({files,package_sha256}));
 await f.save([{source_id:"project",kind:"project",label:"项目",root:f.project},
   {source_id:"own",kind:"own",label:"自身方法",package_id:packageId,package_sha256,file_count:1}]);
 await writeFile(path.join(f.root,"profiles",botId+".json"),JSON.stringify({
  bot_id:botId,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:"pi"}},
 }));
 for (const mode of ["structured","tui"] as const) {
  const directory = path.join(f.folder,mode);
  const options = {providerId:"pi",mode,directory,binary:process.execPath,codexBinary:process.execPath,
   mcp:process.execPath,cli:process.execPath,env:{...process.env,PI_CODING_AGENT_DIR:path.join(f.folder,"pi-account")},
   binding:{workspace:directory,accessDirectory:f.folder,title:"原 Bot",localSettings:true}};
  const launch = await prepareExternalLaunch({...options,botContext:context});
  const argument = launch.args.indexOf("--skill");
  assert(argument >= 0);
  const root = launch.args[argument+1];
  assert.equal(await realpath(path.join(root,"000-pi-reference/SKILL.md")),await realpath(file));
  assert.equal(await realpath(path.join(root,"001-pi-own/SKILL.md")),await realpath(own));
  assert.equal(launch.reportPiSkills,mode==="structured"?true:undefined);
  const ordinary = await prepareExternalLaunch(options);
  assert(!ordinary.args.includes("--skill"));
  assert.equal(ordinary.reportPiSkills,undefined);
 }
});

test("OpenCode Bot 合并原生技能路径并保留旧版清单交付", {skip:process.platform==="win32"}, async () => {
 const f = await fixture();
 const skill = await f.skill(path.join(f.project,".agents","skills"),"open-reference");
 await f.save([{source_id:"project",kind:"project",label:"项目",root:f.project}]);
 await writeFile(path.join(f.root,"profiles",botId+".json"),JSON.stringify({
  bot_id:botId,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:"opencode",surface:"gui"}},
 }));
 const directory = path.join(f.folder,"chat");
 const options = {providerId:"opencode",directory,codexBinary:"unused",
  mcp:process.execPath,cli:process.execPath,binding:{workspace:f.project,accessDirectory:f.folder,title:"原 Bot",localSettings:true}};
 const binary = path.join(f.folder,"opencode");
 const launch = async (version:string,skills:unknown,botContext:typeof context|undefined,mode:"structured"|"tui"="structured") => {
  await writeFile(binary,`#!/bin/sh\nprintf '%s\\n' '${version}'\n`,{mode:0o700});
  const config={skills,theme:"original"};
  const env={PATH:"/usr/bin:/bin",XDG_CONFIG_HOME:path.join(f.folder,"original-config"),
   XDG_DATA_HOME:path.join(f.folder,"original-data"),OPENCODE_CONFIG_CONTENT:JSON.stringify(config)};
  const value=await prepareExternalLaunch({...options,binary,env,botContext,mode});
  assert.equal(env.OPENCODE_CONFIG_CONTENT,JSON.stringify(config));
  return value;
 };
 for (const skills of [{paths:["/existing"],urls:["https://example.test/skills"]},["/existing"]]) {
  const native=await launch("2.0.14",skills,context);
  const config=JSON.parse(native.env.OPENCODE_CONFIG_CONTENT!);
  const [existing,root]=Array.isArray(skills)?config.skills:config.skills.paths;
  assert.equal(existing,"/existing");
  assert.equal(config.theme,"original");
  assert.deepEqual(config.skills.urls,Array.isArray(skills)?undefined:skills.urls);
  assert.equal(await realpath(path.join(root,"000-open-reference","SKILL.md")),await realpath(skill));
  const mounted=await native.acp?.readBotSkillListing?.();
  assert.match(mounted!.listing,/open-reference/);
  assert.equal(native.acp?.mountedSkillInventory,mounted!.inventorySha256);
  await f.save([]);
  const removed=await native.acp?.readBotSkillListing?.();
  assert.equal(removed?.listing,"[]");
  assert.notEqual(removed?.inventorySha256,mounted!.inventorySha256);
  await f.save([{source_id:"project",kind:"project",label:"项目",root:f.project}]);
 }
 const unsupported=await launch("2.0.18",{paths:null},context);
 assert.deepEqual(JSON.parse(unsupported.env.OPENCODE_CONFIG_CONTENT!).skills,{paths:null});
 assert.match((await unsupported.acp?.readBotSkillListing?.())!.listing,/open-reference/);
 assert.equal(unsupported.acp?.mountedSkillInventory,undefined);
 const legacy=await launch("1.18.31",{paths:["/existing"]},context);
 assert.deepEqual(JSON.parse(legacy.env.OPENCODE_CONFIG_CONTENT!).skills,{paths:["/existing"]});
 assert.match((await legacy.acp?.readBotSkillListing?.())!.listing,/open-reference/);
 assert.equal(legacy.acp?.mountedSkillInventory,undefined);
 const ordinary=await launch("2.0.18",{paths:["/existing"]},undefined);
 assert.deepEqual(JSON.parse(ordinary.env.OPENCODE_CONFIG_CONTENT!).skills,{paths:["/existing"]});
 assert.equal(ordinary.acp?.readBotSkillListing,undefined);

 const terminal=await launch("2.0.18",{paths:["/existing"]},context,"tui");
 const [existing,root]=JSON.parse(terminal.env.OPENCODE_CONFIG_CONTENT!).skills.paths;
 assert.equal(existing,"/existing");
 assert.equal(await realpath(path.join(root,"000-open-reference","SKILL.md")),await realpath(skill));
 assert.deepEqual(terminal.args,["--standalone"]);
 assert.equal(terminal.acp,undefined);
 const oldTerminal=await launch("1.18.31",{paths:["/existing"]},context,"tui");
 assert.deepEqual(JSON.parse(oldTerminal.env.OPENCODE_CONFIG_CONTENT!).skills.paths,["/existing"]);
 await f.save([]);
 const restarted=await launch("2.0.18",{paths:["/existing"]},context,"tui");
 assert.deepEqual(JSON.parse(restarted.env.OPENCODE_CONFIG_CONTENT!).skills.paths,["/existing"]);
});

test("Auggie、Copilot、OMP 启动使用已核对的 Bot 技能来源", {skip:process.platform==="win32"}, async () => {
 const f = await fixture();
 const skill = await f.skill(path.join(f.project,".agents","skills"),"acp-native-reference");
 const sources = [{source_id:"project",kind:"project",label:"项目",root:f.project}];
 const options = {mode:"structured" as const,directory:path.join(f.folder,"chat"),codexBinary:"unused",
  mcp:process.execPath,cli:process.execPath,binding:{workspace:f.project,accessDirectory:f.folder,title:"原 Bot",localSettings:true}};
 const env = {PATH:"/usr/bin:/bin",COPILOT_SKILLS_DIRS:"/original,/second",AUGMENT_CACHE_DIR:path.join(f.folder,"augment"),
  COPILOT_HOME:path.join(f.folder,"copilot-config"),PI_CODING_AGENT_DIR:path.join(f.folder,"omp-config")};
 for (const [providerId,version,flag] of [
  ["aug","1.2.3","--skill"],["copilot","1.0.120",""],["omp","18.1.4","--plugin-dir"],
  ["omp","18.1.5",""],["omp","18.1.8",""],["omp","18.1.9","--plugin-dir"],
 ]) {
  const binary = path.join(f.folder,providerId+"-"+version);
  await writeFile(binary,`#!/bin/sh\nprintf '%s\\n' '${version}'\n`,{mode:0o700});
  await writeFile(path.join(f.root,"profiles",botId+".json"),JSON.stringify({
   bot_id:botId,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:providerId,surface:"gui"}},
  }));
  await f.save(sources);
  const launch = async (botContext?:typeof context) => prepareExternalLaunch({...options,providerId,binary,env,botContext});
  const native = await launch(context);
  assert.match((await native.acp?.readBotSkillListing?.())!.listing,/acp-native-reference/);
  const root = providerId==="copilot" ? native.env.COPILOT_SKILLS_DIRS!.split(",").at(-1)
   : flag ? native.args[native.args.indexOf(flag)+1] : undefined;
  if (root) {
   const folder = flag==="--plugin-dir" ? path.join(root,"skills") : root;
   assert.equal(await realpath(path.join(folder,"000-acp-native-reference","SKILL.md")),await realpath(skill));
  } else assert(!native.args.includes("--plugin-dir"));
  if (providerId==="copilot") assert.equal(native.env.COPILOT_SKILLS_DIRS,"/original,/second,"+root);
  const ordinary = await launch();
  assert.equal(ordinary.acp?.readBotSkillListing,undefined);
  assert(!ordinary.args.includes("--skill")&&!ordinary.args.includes("--plugin-dir"));
  assert.equal(ordinary.env.COPILOT_SKILLS_DIRS,env.COPILOT_SKILLS_DIRS);

  await f.save([]);
  assert.equal((await native.acp?.readBotSkillListing?.())?.listing,"[]");
  const after = await launch(context);
  assert(!after.args.includes("--skill")&&!after.args.includes("--plugin-dir"));
  assert.equal(after.env.COPILOT_SKILLS_DIRS,env.COPILOT_SKILLS_DIRS);
 }
});
