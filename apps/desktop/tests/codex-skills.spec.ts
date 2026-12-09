import {expect,readPrompt} from "./fixtures/prompt.ts";
import {test,type Page} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";
import {launchBotModel} from "./fixtures/bot-model.ts";
import {closeApplication} from "./navigation.ts";
import {machineBinary} from "./acceptance-paths.ts";
import {spawnSync} from "node:child_process";
import {Client} from "@modelcontextprotocol/client";
import {StdioClientTransport} from "@modelcontextprotocol/client/stdio";

const wire=async(file:string)=>(await readFile(file,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
async function createCodex(page:Page){
 const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await dialog.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
 await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();await dialog.getByRole("tab",{name:"Codex",exact:true}).click();await dialog.getByRole("option",{name:"gpt-6.1-sol",exact:true}).click();await dialog.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(dialog).toHaveCount(0);
 await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toBeVisible();
}

test("Codex技能候选按需读取，原生补全与撤销、来源、GUI/TUI及结构化投递保持原线程",async({},info)=>{
 test.setTimeout(180000);const r=await launchBotModel(info.outputDir),get=()=>r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);
 const first={name:"draft",path:path.join(r.modelFolder,"skills/one/SKILL.md"),description:"第一份同名技能"},second={...first,path:path.join(r.modelFolder,"skills/two/SKILL.md"),description:"第二份同名技能"};
 const skills=[first,second,{name:"disabled",path:path.join(r.modelFolder,"skills/disabled/SKILL.md"),enabled:false},...Array.from({length:67},(_,i)=>({name:"tool-"+i,path:path.join(r.modelFolder,"skills",String(i),"SKILL.md"),description:"分块目录"}))];
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills}));await createCodex(r.page);await expect.poll(async()=>(await get()).state).toBe("ready");const original=await get();expect((await wire(r.modelWire)).filter(row=>row.method==="skills/list")).toHaveLength(0);
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),menu=r.page.getByRole("listbox",{name:"命令建议",exact:true});
  for(const text of ["echo $HOME","$(pwd)","$5"]){await input.fill(text);await expect(menu).toHaveCount(0);}expect((await wire(r.modelWire)).filter(row=>row.method==="skills/list")).toHaveLength(0);
  await input.fill("/");await expect(menu.getByRole("option")).toHaveCount(skills.length-1+9);for(const name of ["model","effort","mcp","clear","compact","goal","resume","fork","usage"])await expect(menu.getByText("/"+name,{exact:true})).toHaveCount(1);await expect(menu).not.toContainText("disabled");expect((await wire(r.modelWire)).filter(row=>row.method==="skills/list")).toHaveLength(1);
  await input.fill("请 $dra");await expect(menu.getByRole("option")).toHaveCount(2);await input.dispatchEvent("keydown",{key:"Enter",code:"Enter",isComposing:true});await expect(input).toHavePromptText("请 $dra");await input.dispatchEvent("keydown",{key:"Enter",code:"Enter",repeat:true});await expect(input).toHavePromptText("请 $dra");
  await menu.getByRole("option").filter({hasText:"第二份同名技能"}).click();await expect(input).toHavePromptText("请 $draft ");await expect(menu).toHaveCount(0);expect((await wire(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await input.press(process.platform==="darwin"?"Meta+z":"Control+z");await expect(input).not.toHavePromptText("请 $draft ");await input.press(process.platform==="darwin"?"Meta+Shift+z":"Control+Shift+z");await expect(input).toHavePromptText("请 $draft ");
  await input.press("End");await input.pressSequentially("核对来源，不修改原文。  ");const text=await readPrompt(input);
  await r.page.getByLabel("附加上下文",{exact:true}).click();await r.page.locator(".agent-chat-attach").getByRole("button",{name:"作品资料",exact:true}).click();await expect.poll(async()=>(await get()).context_refs.length).toBe(1);await expect.poll(async()=>(await get()).gui_skill_refs).toEqual([{name:second.name,path:second.path}]);
  await r.page.getByRole("button",{name:"切换到终端",exact:true}).click();await expect.poll(async()=>(await get()).terminal_connected).toBe(true);expect((await get()).gui_skill_refs).toEqual([{name:second.name,path:second.path}]);await r.page.getByRole("button",{name:"切换到聊天",exact:true}).click();await expect(input).toHavePromptText(text);expect((await get()).thread_id).toBe(original.thread_id);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[first]}));await input.press("Enter");await expect(r.page.getByRole("alert")).toContainText("已不在当前引擎目录");await expect(input).toHavePromptText(text);expect((await wire(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills}));await input.press("Enter");await expect.poll(async()=>(await wire(r.modelWire)).filter(row=>row.method==="turn/start").length).toBe(1);const sent=(await wire(r.modelWire)).find(row=>row.method==="turn/start");expect(sent.input.filter((item:any)=>item.type==="skill")).toEqual([{type:"skill",name:second.name,path:second.path}]);expect(sent.input.find((item:any)=>item.type==="text").text).toContain(text);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills,action:"complete"}));await expect.poll(async()=>(await get()).state).toBe("ready");const final=await get();expect(final.thread_id).toBe(original.thread_id);expect(final.messages.find((message:any)=>message.role==="user").skill_refs).toEqual([{name:second.name,path:second.path}]);
  await input.focus();await input.press("ArrowUp");await expect(input).toHavePromptText(text.trim());await expect(input.locator("[data-agent-skill-token]")).toHaveAttribute("data-agent-skill-path",second.path);
  await writeFile(info.outputPath("result.json"),JSON.stringify({demand_only:true,paginated_skills:69,same_name_exact_path:true,ime_repeat_and_native_undo:true,source_and_tui_preserved:true,removed_skill_not_sent:true,structured_skill_input:true,fixture_model_turns:1,real_model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("技能目录失败重试与浅暗窄窗保持，迟到旧会话结果不进入新会话",async({},info)=>{
 test.setTimeout(180000);const r=await launchBotModel(info.outputDir),skill={name:"review",path:path.join(r.modelFolder,"skills/review/SKILL.md"),description:"核对来源与原文"};
 const control=(value:any)=>writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify(value));
 try{
  await control({skills:[skill],skill_error:true});await createCodex(r.page);const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),menu=r.page.getByRole("listbox",{name:"命令建议",exact:true});
  await input.fill("$rev");await expect(menu.getByRole("status")).toContainText("无法读取");await control({skills:[skill]});await menu.getByRole("button",{name:"重试",exact:true}).click();await expect(menu.getByRole("option")).toHaveCount(1);await expect(input).toHavePromptText("$rev");
  await r.page.setViewportSize({width:480,height:850});for(const theme of ["light","dark"]){await r.page.emulateMedia({colorScheme:theme as "light"|"dark"});await r.page.screenshot({path:info.outputPath("skills-480-"+theme+".png")});const geometry=await menu.evaluate(element=>{const b=element.getBoundingClientRect();return {left:b.left,right:b.right,height:b.height,width:innerWidth};});expect(geometry.left).toBeGreaterThanOrEqual(8);expect(geometry.right).toBeLessThanOrEqual(geometry.width-8);expect(geometry.height).toBeLessThanOrEqual(288);}
  await r.page.setViewportSize({width:1200,height:850});await input.press("Escape");await control({skills:[skill],skill_delay_ms:600});await input.fill("$review");const original=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));await r.page.getByRole("button",{name:"新建会话",exact:true}).click();const create=r.page.getByRole("dialog",{name:"创建会话",exact:true});await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(create).toHaveCount(0);
  const next=await r.page.evaluate(()=>window.hetuDesktop.agentSession("get"));expect(next.session_id).not.toBe(original.session_id);await expect(input).toHavePromptText("");await expect(menu).toHaveCount(0);await input.fill("$HOME");await expect(menu).toHaveCount(0);
  expect((await wire(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);await writeFile(info.outputPath("result.json"),JSON.stringify({retry_preserves_draft:true,light_dark_480:true,late_catalog_not_reused:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("Bot技能复用原角色、公开CLI目录和固定引用，拒绝旧路径后仍可按原配置发送",async({},info)=>{
 test.setTimeout(180000);const r=await launchBotModel(info.outputDir),skill={name:"hetu-review",path:path.join(r.modelFolder,"skills/review/SKILL.md"),description:"核对固定作品"};
 const call=async(input:any)=>{const result=await r.page.evaluate(({work,input})=>window.hetuDesktop.agentSession("runtime",{domain:"bots",work_ref:work,input}),{work:r.work,input});expect(result.status,JSON.stringify(result)).toBe("succeeded");return result.data;};let botId:string|undefined,mcp:Client|undefined;
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill]}));await createCodex(r.page);
  const bot=await call({method:"create",config:{name:"技能助手",purpose:"保留固定角色，核对来源。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"skills-bot"});botId=bot.bot_ref.bot_id;
  const created=(await call({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"skills-home"})).result;await call({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"skills-home-start"});
  await r.page.getByRole("button",{name:"Bots",exact:true}).click();const bots=r.page.getByRole("region",{name:"Bots",exact:true});await expect(bots.locator(".bot-connection-state")).toHaveText("已连接",{timeout:30000});const sessions=await call({method:"sessions",bot_id:botId}),home=sessions.home_session_id,input=bots.getByRole("textbox",{name:"发送给助手",exact:true});
  const runCli=(value:any)=>JSON.parse(spawnSync(machineBinary("hetu"),["--client","generic","--collaboration-dir",r.collaboration,"call","hetu.bots.request","--input","-"],{input:JSON.stringify({...value,...(value.method==="operation"?{}:{work_ref:r.work})}),encoding:"utf8",env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")},timeout:30000}).stdout);
  const before=await call({method:"session_read",session_id:home,format:"conversation"});const listed=runCli({method:"session_commands",session_id:home,generation:before.generation});expect(listed.status).toBe("succeeded");expect(listed.data.skills).toEqual([skill]);
  mcp=new Client({name:"hetu-skill-reference-verification",version:"1"});const transport=new StdioClientTransport({command:machineBinary("hetu-mcp"),args:["--client","generic","--collaboration-dir",r.collaboration],env:{...process.env,HETU_LOCAL_SETTINGS_DIR:path.join(r.profile,"local-settings")} as Record<string,string>,stderr:"pipe"});transport.stderr?.resume();await mcp.connect(transport);
  const mcpCall=async(input:any)=>{const result=await mcp!.callTool({name:"hetu_call_action",arguments:{action:"hetu.bots.request",input:{...input,work_ref:r.work}}});const value=result.structuredContent as any;expect(value.status,JSON.stringify(value)).toBe("succeeded");return value.data;};expect((await mcpCall({method:"session_commands",session_id:home,generation:before.generation})).skills).toEqual([skill]);
  await input.fill("/hetu");const menu=r.page.getByRole("listbox",{name:"命令建议",exact:true});await expect(menu.getByRole("option")).toHaveCount(1);await input.press("Enter");await expect(input).toHavePromptText("$hetu-review ");await input.pressSequentially("核对当前原文。");await input.press("Tab");await expect.poll(async()=>(await call({method:"session_read",session_id:home,format:"conversation"})).gui_skill_refs).toEqual([{name:skill.name,path:skill.path}]);
  await mcpCall({method:"session_draft",session_id:home,generation:before.generation,data:await readPrompt(input),skill_refs:[{name:skill.name,path:skill.path}],operation_key:"skills-mcp-original-draft"});expect((await mcpCall({method:"session_read",session_id:home,format:"conversation"})).gui_skill_refs).toEqual([{name:skill.name,path:skill.path}]);
  const invalid=runCli({method:"session_send",session_id:home,generation:before.generation,data:"$hetu-review 不应投递",skill_refs:[{name:skill.name,path:skill.path+"-wrong"}],operation_key:"skills-wrong-path"});expect(invalid.status).not.toBe("succeeded");expect((await wire(r.modelWire)).filter(row=>row.method==="turn/start")).toHaveLength(0);
  const rejected=runCli({method:"operation",operation_key:"skills-wrong-path"});expect(rejected.status).toBe("blocked");expect(rejected.error.code).toBe("external_request_rejected");expect(rejected.error.resolution.input.operation_key).toBe("skills-wrong-path");expect(rejected.data).toBeUndefined();
  const original=await call({method:"session_read",session_id:home,format:"conversation"});expect(original.state).toBe("ready");await bots.getByRole("button",{name:"发送",exact:true}).click();await expect.poll(async()=>(await wire(r.modelWire)).filter(row=>row.method==="turn/start").length).toBe(1);
  const sent=(await wire(r.modelWire)).find(row=>row.method==="turn/start");expect(sent.input.filter((item:any)=>item.type==="skill")).toEqual([{type:"skill",name:skill.name,path:skill.path}]);expect(sent.input[0].text).toContain("固定Bot角色：技能助手");expect((await call({method:"get",bot_id:botId})).bot_ref).toEqual(bot.bot_ref);
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill],action:"complete"}));await expect.poll(async()=>(await call({method:"session_read",session_id:home})).state).toBe("ready");const final=await call({method:"session_read",session_id:home,format:"conversation"});expect(final.thread_id).toBe(before.thread_id);expect(final.conversation.messages.find((message:any)=>message.role==="user").skill_refs).toEqual([{name:skill.name,path:skill.path}]);
  await writeFile(info.outputPath("result.json"),JSON.stringify({shared_bot_picker:true,public_cli_catalog:true,actual_mcp_catalog_and_draft:true,invalid_path_rejected_before_dispatch:true,fixed_role_and_thread:true,structured_skill_input:true,fixture_model_turns:1,real_model_turns:0},null,2));
 }finally{await mcp?.close();if(botId){const sessions=await call({method:"sessions",bot_id:botId}).catch(()=>undefined);for(const session of sessions?.sessions??[]){const value=await call({method:"session_read",session_id:session.session_id});await call({method:"session_stop",session_id:value.session_id,generation:value.generation,operation_key:"stop-"+value.session_id}).catch(()=>{});}}await closeApplication(r.application);}
});
