import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,readFile,stat,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {ExecutionSettings} from "../src/main/execution-settings.ts";
import {EngineCatalog} from "../src/main/agent/engines.ts";

test("设置模型入口使用桌面新建会话的目录",async t=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-settings-models-"));
 const catalog=new EngineCatalog({directory:profile});
 const models=[{id:"test",name:"test",efforts:[]}];
 t.mock.method(catalog,"models",async(client:string)=>{assert.equal(client,"codex");return models;});
 const settings=new ExecutionSettings({catalog,profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async()=>({})});
 t.after(()=>settings.close());
 assert.equal(await settings.request("runtime_models",{client:"codex"}),models);
});

test("中文组合项目标签遵循Core字节预算，完整字符和固定来源身份保持",async()=>{
 for(const label of ["江岚在灯塔下寻找归途".repeat(10),"a".repeat(198)+"🌿", "🌿".repeat(60)]){
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-project-label-")),ref={bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},root=path.join(profile,"project");let saved:any;
  const settings=new ExecutionSettings({profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],projects:()=>[{id:"fixed-project",label,root}],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input}:any)=>{saved=input;return {state:"succeeded",operation_key:input.operation_key,skills_ref:ref};}});
  assert.equal((await settings.request("bots",{method:"skills_project_put",project_id:"fixed-project",expected_ref:ref,expected_skills_ref:ref,operation_key:"label"})).state,"succeeded");
  assert(Buffer.byteLength(saved.label)<=200);assert(label.startsWith(saved.label));assert(!/[\uD800-\uDBFF]$/.test(saved.label));assert.equal(saved.source_id,"project-fixed-project");assert.equal(saved.root,root);
  assert.equal(JSON.parse(await readFile(path.join(profile,"bot-skills-journal.json"),"utf8")).label,saved.label);
 }
});

test("项目来源只解析可信登记，丢回执后冷启动恢复固定原路径而不回传页面",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-skills-journal-")),ref={bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)};
 const calls:any[]=[],receipt={state:"succeeded",operation_key:"project-link",bot_ref:ref,skills_ref:{...ref,revision:2}};let accepted=false,root=path.join(profile,"selected-project");
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],projects:()=>[{id:"registered-project",label:"明确登记的项目",root}],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input}:any)=>{calls.push(input);if(input.method==="operation"){if(!accepted)throw Object.assign(Error("没有原操作"),{code:"not_found"});return receipt;}accepted=true;throw Error("回执丢失");}};
 const input={method:"skills_project_put",project_id:"registered-project",expected_ref:ref,expected_skills_ref:ref,operation_key:"project-link"},settings=new ExecutionSettings(options);
 await assert.rejects(settings.request("bots",{...input,root:"/unselected"}),/已登记项目/);await assert.rejects(settings.request("bots",{...input,project_id:"unknown"}),/不在创作库/);assert.equal(calls.length,0);
 await assert.rejects(settings.request("bots",input),/结果待核对/);const original=JSON.parse(await readFile(path.join(profile,"bot-skills-journal.json"),"utf8"));assert.equal(original.root,root);assert.equal(original.source_id,"project-registered-project");
 root=path.join(profile,"new-project-location");const restored=new ExecutionSettings(options);assert.deepEqual(await restored.request("bots",{method:"skills_pending"}),{bot_id:ref.bot_id,operation_key:"project-link"});
 assert.deepEqual(await restored.request("bots",{method:"skills_recover",operation_key:"project-link",continue_original:true}),receipt);assert.equal(calls.filter(row=>row.method==="skills_project_put").length,1);
 await restored.request("bots",{method:"skills_acknowledge",operation_key:"project-link"});assert.equal(await restored.request("bots",{method:"skills_pending"}),null);assert.equal(await restored.request("bots",{method:"tools_pending"}),null);
});

test("专属工具丢回执后私密输入不回传页面，冷启动仅查询或继续原键",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-tool-journal-")),ref={bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)};
 const input={method:"tools_put",expected_ref:ref,expected_tools_ref:ref,previous_name:"original_reader",name:"reader",server:{url:"http://127.0.0.1:5000/mcp",headers:[{name:"Authorization",value:"private-original-value"}]},operation_key:"original-tool"};
 let accepted=false,drop=true;const calls:any[]=[];
 const receipt={state:"succeeded",operation_key:input.operation_key,bot_ref:ref,tools_ref:{...ref,revision:2}};
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input:request}:any)=>{
  calls.push(request);if(request.method==="operation"){if(!accepted)throw Object.assign(Error("无原操作"),{code:"not_found"});return receipt;}
  accepted=true;if(drop)throw Error("断连");return receipt;
 }};
 const settings=new ExecutionSettings(options);await assert.rejects(settings.request("bots",input),/结果待核对/);
 const file=path.join(profile,"bot-tools-journal.json");assert.deepEqual(JSON.parse(await readFile(file,"utf8")),input);if(process.platform!=="win32")assert.equal((await stat(file)).mode&0o777,0o600);
 const restored=new ExecutionSettings(options),pending=await restored.request("bots",{method:"tools_pending"});assert.deepEqual(pending,{operation_key:input.operation_key,bot_id:ref.bot_id});assert(!JSON.stringify(pending).includes("private-original-value"));
 await assert.rejects(restored.request("bots",{...input,operation_key:"new"}),/原工具操作待核对/);
 const value=await restored.request("bots",{method:"tools_recover",operation_key:input.operation_key,continue_original:true});assert.deepEqual(value,receipt);assert.equal(calls.filter(row=>row.method==="tools_put").length,1);
 await restored.request("bots",{method:"tools_acknowledge",operation_key:input.operation_key});assert.equal(await restored.request("bots",{method:"tools_pending"}),null);
 accepted=false;drop=false;await assert.rejects(restored.request("bots",{method:"tools_acknowledge",operation_key:"other"}),/身份不匹配/);
});

test("工具未送达时显式继续恢复私密原输入，拒绝后解除原键围栏",async()=>{
 const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-tool-not-sent-")),ref={bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)};
 const input={method:"tools_put",expected_ref:ref,expected_tools_ref:ref,previous_name:"original_local",name:"local",server:{command:"node",args:["tool.mjs","",String.raw`C:\one two`],env:[{name:"TOKEN",value:"original-value"}]},operation_key:"not-sent"};let ready=false,writes:any[]=[];
 const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input:request}:any)=>{if(request.method==="operation")throw Object.assign(Error("无回执"),{code:"not_found"});if(!ready)throw Error("连接未建立");writes.push(request);throw Object.assign(Error("旧修订"),{code:"revision_conflict"});}};
 await assert.rejects(new ExecutionSettings(options).request("bots",input),/结果待核对/);const restored=new ExecutionSettings(options);
 assert.equal((await restored.request("bots",{method:"tools_recover",operation_key:input.operation_key})).state,"not_found");assert.equal(writes.length,0);
 ready=true;const result=await restored.request("bots",{method:"tools_recover",operation_key:input.operation_key,continue_original:true});assert.equal(result.state,"rejected");assert.deepEqual(writes,[input]);assert.equal(await restored.request("bots",{method:"tools_pending"}),null);
});

test("Bot配置丢回执后冷启动保留私密原键，拒绝不同输入并从原回执恢复",async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-settings-journal-"));
  const input={method:"update",operation_key:"fixed-change",expected_ref:{bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},patch:{name:"保留的助手",permission_mode:"ask"}};
  let writes=0,query=false;const receipt={state:"succeeded",operation_key:input.operation_key,bot_ref:{...input.expected_ref,revision:2,sha256:"b".repeat(64)}};
  const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(_method:string,{input:request}:any)=>{
    if(request.method==="operation"){if(!query)throw Error("查询断连");return receipt;}
    writes++;throw Error("配置回执断连");
  }};
  await assert.rejects(()=>new ExecutionSettings(options).request("bots",input),/回执断连/);
  const file=path.join(profile,"bot-settings-journal.json");assert.deepEqual(JSON.parse(await readFile(file,"utf8")),input);
  if(process.platform!=="win32")assert.equal((await stat(file)).mode&0o777,0o600);
  const restarted=new ExecutionSettings(options);assert.deepEqual(await restarted.request("bots",{method:"pending"}),input);
  await assert.rejects(()=>restarted.request("bots",{...input,operation_key:"another-key",patch:{name:"不得覆盖"}}),/原Bot配置操作结果待核对/);assert.equal(writes,1);
  await assert.rejects(()=>restarted.request("bots",{method:"operation",operation_key:input.operation_key}),/查询断连/);assert.deepEqual(await restarted.request("bots",{method:"pending"}),input);
  query=true;assert.deepEqual(await restarted.request("bots",{method:"operation",operation_key:input.operation_key}),receipt);assert.deepEqual(await restarted.request("bots",{method:"pending"}),input);await restarted.request("bots",{method:"acknowledge",operation_key:input.operation_key});assert.equal(await restarted.request("bots",{method:"pending"}),null);assert.equal(writes,1);
  const invalid=await restarted.request("bots",{...input,patch:{execution:{provider_id:"codex",surface:"gui",model_id:"model",api_key:"forbidden"}}});assert.equal(invalid.state,"rejected");assert.equal(await restarted.request("bots",{method:"pending"}),null);assert.equal(writes,1);
  for(const permission_mode of ["never",{approvalPolicy:"never"},true]){const invalid=await restarted.request("bots",{...input,patch:{permission_mode}});assert.equal(invalid.state,"rejected");}assert.equal(writes,1);
  await writeFile(file,JSON.stringify({...input,method:"session_start"}));await assert.rejects(()=>new ExecutionSettings(options).request("bots",{method:"pending"}),/恢复记录无效/);assert.equal(writes,1);
});

test("Bot目录读取不排队阻塞配置和新Bot读取，也不写恢复日志",async()=>{
  const profile=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-resources-queue-")),calls:any[]=[];
  let release!:()=>void;
  const options={profile,runtimeDirectory:profile,desktopDist:profile,cliBinary:process.execPath,works:()=>[],open:async()=>{},confirm:async()=>false,inspectConnection:async()=>({}),request:async(method:string,{input}:any)=>{
    assert.equal(method,"local_settings/host");calls.push(input);
    if(input.bot_id==="old")await new Promise<void>(resolve=>{release=resolve;});
    return {bot_ref:{bot_id:input.bot_id},kind:input.kind,status:"no-chat",read_only:true};
  }};
  const settings=new ExecutionSettings(options),old=settings.request("bots",{method:"resources",bot_id:"old",kind:"tools"});
  const current=await settings.request("bots",{method:"resources",bot_id:"current",kind:"skills"});assert.equal(current.bot_ref.bot_id,"current");assert.equal(calls.length,2);
  assert.equal(await settings.request("bots",{method:"pending"}),null);release();assert.equal((await old).bot_ref.bot_id,"old");
  await assert.rejects(()=>stat(path.join(profile,"bot-settings-journal.json")),{code:"ENOENT"});
});
