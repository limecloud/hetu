import {test,expect,type Page} from "@playwright/test";
import {mkdir,mkdtemp,readFile,realpath,writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";
import {acp,claude,pi} from "../fixtures/external-protocol-fixture.ts";

test("Pi 主聊天设置读取原生技能和路径，翻页期间不发送模型输入", async ({page}) => {
  test.setTimeout(60_000);
  const fixture = pi.replace("process.env.TEST_PROTOCOL_LOG", "require('node:path').join(__dirname,'external-wire.jsonl')")
    .replace("if(v.type==='get_messages')", `if(v.type==='get_commands'){
      const path=require('node:path');
      const commands=Array.from({length:70},(_,index)=>({
        name:'skill:pi-skill-'+index,source:'skill',description:'Pi 技能 '+index,
        sourceInfo:{path:path.join(__dirname,'pi-skills',String(index),'SKILL.md')},
      }));
      if(args.includes('--skill')){
        const root=args[args.indexOf('--skill')+1];
        const folder=fs.readdirSync(root).find(name=>name.endsWith('-pi-linked'));
        if(folder)commands.push({
          name:'skill:pi-linked',source:'skill',description:'关联项目技能',
          sourceInfo:{path:fs.realpathSync(path.join(root,folder,'SKILL.md'))},
        });
      }
      return reply(v,{commands:[...commands,{name:'skill:ordinary-command',source:'extension'}]});
    }
    if(v.type==='get_messages')`);
  const host = await sessionWorkspaceHost(
    {client:"codex",surface:"gui",title:"普通聊天"},false,true,"novel",{client:"pi",source:fixture},
  );
  try {
    const request = async (input: Record<string,unknown>) => {
      const value = await host.botRequest(input);
      expect(value.status,value.error?.message).toBe("succeeded");
      return value.data;
    };
    const {bot_ref} = await request({method:"create",config:{name:"Pi 技能助手",purpose:"核对技能目录。",
      execution:{provider_id:"pi",surface:"gui",model_id:"p/m"}},operation_key:"create-pi-catalog"});
    const project = path.join(await realpath(host.folder),"作品",".agents","skills","pi-linked");
    await mkdir(project,{recursive:true});
    await writeFile(path.join(project,"SKILL.md"),"---\nname: pi-linked\ndescription: 关联项目技能\n---\n固定正文\n");
    const inventory = await request({method:"skills_list",bot_id:bot_ref.bot_id});
    await connectSessionWorkspacePage(page,host,{view:"settings"});
    const settingsRequest = (input: Record<string,unknown>) =>
      page.evaluate(input=>window.hetuDesktop.settings("bots",input),input);
    const association = await settingsRequest({method:"skills_project_put",expected_ref:bot_ref,
      expected_skills_ref:inventory.skills_ref,project_id:host.work.workspace_id,operation_key:"link-pi-catalog-project"});
    expect(association.state).toBe("succeeded");
    await settingsRequest({method:"skills_acknowledge",operation_key:"link-pi-catalog-project"});
    const {result:created} = await request({method:"session_create",expected_ref:bot_ref,chat_kind:"home",
      expected_home_session_id:null,operation_key:"create-pi-home"});
    const {result:started} = await request({method:"session_start",session_id:created.session_id,
      generation:created.generation,operation_key:"start-pi-home"});
    const resources = {method:"resources",kind:"skills",bot_id:bot_ref.bot_id};
    const first = await request({...resources,limit:64});
    expect(first).toMatchObject({status:"ready",provider_id:"pi",skill_identity:"reported",total:71,
      session_id:started.session_id,generation:started.generation,next_offset:64});
    expect(first.skills).toHaveLength(64);
    expect(first.skills[0]).toEqual({name:"pi-skill-0",description:"Pi 技能 0",
      path:path.join(await realpath(host.folder),"pi-skills","0","SKILL.md")});
    const pageRequest = {...resources,offset:first.next_offset,catalog_revision:first.catalog_revision,
      expected_session_id:first.session_id,expected_generation:first.generation};
    const next = await request(pageRequest);
    expect(next).toMatchObject({status:"ready",session_id:first.session_id,generation:first.generation,
      catalog_revision:first.catalog_revision,total:71});
    expect(next.skills).toHaveLength(7);
    expect(next.skills.at(-1)).toEqual({name:"pi-linked",description:"关联项目技能",path:path.join(project,"SKILL.md")});
    expect((await host.botRequest({...pageRequest,catalog_revision:first.catalog_revision+1})).status)
      .not.toBe("succeeded");
    expect((await host.botRequest({...pageRequest,expected_generation:first.generation+1})).status)
      .not.toBe("succeeded");

    await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.locator(".bots-settings-row").filter({hasText:"Pi 技能助手"}).click();
    await page.locator('[data-bot-field="skills"]').click();
    const settings = page.getByRole("region",{name:"Bot 技能",exact:true});
    await expect(settings).toContainText("来自此主聊天的 Pi");
    await settings.getByText("聊天已报告的技能",{exact:true}).click();
    const reported = settings.getByRole("list",{name:"技能目录",exact:true});
    await expect(reported.getByRole("listitem")).toHaveCount(64);
    await settings.getByRole("button",{name:"读取更多技能"}).click();
    await expect(reported.getByRole("listitem")).toHaveCount(70);
    await expect(reported.getByRole("listitem").last()).toContainText("Pi 技能 69");
    const source = settings.locator(".bot-skill-source-row").filter({hasText:"隔离小说"});
    await source.locator("summary").click();
    await expect(source.getByText("pi-linked",{exact:true})).toBeVisible();
    await source.getByRole("button",{name:"移除技能来源 隔离小说"}).click();
    await expect(source).toHaveCount(0);
    await settings.getByRole("button",{name:"读取更多技能"}).click();
    await expect(reported.getByText("pi-linked",{exact:true})).toBeVisible();
    await expect(settings).not.toContainText("ordinary-command");
    const wire = (await readFile(path.join(host.folder,"external-wire.jsonl"),"utf8"))
      .trim().split("\n").map(line=>JSON.parse(line).type);
    expect(wire.filter(type=>type==="get_commands")).toHaveLength(1);
    expect(wire).not.toContain("prompt");
  } finally {
    await page.close();
    await host.close();
  }
});

for (const provider of [
  {id:"codebuddy",version:"2.161.4",mode:"instruction-list",label:"技能清单随聊天消息交付"},
  {id:"opencode",version:"2.0.18",mode:"provider-managed",label:"运行中更新的来源随聊天消息交付"},
  {id:"opencode",version:"1.18.31",mode:"provider-managed",label:"运行中更新的来源随聊天消息交付"},
  {id:"aug",version:"1.2.3",mode:"provider-managed",label:"运行中更新的来源随聊天消息交付"},
  {id:"copilot",version:"1.0.120",mode:"provider-managed",label:"运行中更新的来源随聊天消息交付"},
  {id:"omp",version:"18.1.9",mode:"ready",label:"运行中更新的来源随聊天消息交付"},
] as const) test(`ACP Bot ${provider.id} ${provider.version} 在原聊天交付技能清单`, async ({page}) => {
  test.setTimeout(60_000);
  const nativeSkillRefresh = provider.id==="opencode" && provider.version==="2.0.18";
  const nativeCommands=[{name:"inspect",description:"查看原生状态"}];
  if(provider.id==="omp")nativeCommands.push({name:"skill:omp-example",description:"OMP 原生技能"},
    {name:"skill:omp-second",description:"OMP 第二项技能"});
  const fixture = acp.replace("FIXTURE_VERSION",provider.version)
    .replace("process.env.TEST_PROTOCOL_LOG","require('node:path').join(__dirname,'external-wire.jsonl')")
    .replace("if(v.method==='session/new'||v.method==='session/load')return",
      `if(v.method==='session/load'){
        const log=require('node:path').join(__dirname,'external-wire.jsonl');
        const prior=fs.readFileSync(log,'utf8').trim().split('\\n').map(line=>JSON.parse(line)).find(frame=>frame.method==='session/prompt');
        if(prior)send({method:'session/update',params:{sessionId:'session-fixed',update:{
          sessionUpdate:'user_message_chunk',messageId:'first-native-message',content:prior.params.prompt[0]
        }}});
      }
      if(v.method==='session/new'||v.method==='session/load'){`)
    .replace("name:'测试模型'}]}}});",
      `name:'测试模型'}]}}});send({method:'session/update',params:{sessionId:'session-fixed',update:{sessionUpdate:'available_commands_update',availableCommands:${JSON.stringify(nativeCommands)}}}});return;}`)
    .replace(/ if\(v\.method==='session\/prompt'\).*\n/,
      " if(v.method==='session/prompt')return send({id:v.id,result:{stopReason:'end_turn'}});\n");
  const host = await sessionWorkspaceHost(
    {client:"codex",surface:"gui",title:"普通聊天"},false,true,"novel",{client:provider.id,source:fixture},
  );
  try {
    const request = async (input: Record<string,unknown>) => {
      const value = await host.botRequest(input);
      expect(value.status,value.error?.message).toBe("succeeded");
      return value.data;
    };
    const {bot_ref} = await request({method:"create",config:{name:"ACP 技能助手",purpose:"核对项目技能。",
      execution:{provider_id:provider.id,surface:"gui",model_id:"test-model"}},operation_key:"create-acp-skill-bot"});
    const project = path.join(await realpath(host.folder),"作品",".agents","skills","acp-reference");
    const skillFile = path.join(project,"SKILL.md");
    const originalSkill = "---\nname: acp-reference\ndescription: 关联技能说明\n---\n独立技能正文\n";
    await mkdir(project,{recursive:true});
    await writeFile(skillFile,originalSkill);
    const {result:created} = await request({method:"session_create",expected_ref:bot_ref,chat_kind:"home",
      expected_home_session_id:null,operation_key:"create-acp-skill-chat"});
    const sessionId = created.session_id;
    const {result:started} = await request({method:"session_start",session_id:sessionId,
      generation:created.generation,operation_key:"start-acp-skill-chat"});
    let generation = started.generation;
    const wire = async () => (await readFile(path.join(host.folder,"external-wire.jsonl"),"utf8"))
      .trim().split("\n").map(line=>JSON.parse(line));
    const prompts = async () => (await wire()).filter(row=>row.method==="session/prompt");
    const read = () => request({method:"session_read",session_id:sessionId,format:"conversation"});
    const send = async (operation_key: string, data: string) => {
      await request({method:"session_send",session_id:sessionId,generation,operation_key,data});
      await expect.poll(async()=>(await read()).state).toBe("ready");
      const current=await read();
      expect(current.thread_id).toBe(started.thread_id);
      generation=current.generation;
    };
    await connectSessionWorkspacePage(page,host,{view:"settings"});
    await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.locator(".bots-settings-row").filter({hasText:"ACP 技能助手"}).click();
    await page.locator('[data-bot-field="skills"]').click();
    const settings = page.getByRole("region",{name:"Bot 技能",exact:true});
    await expect(settings).toContainText(provider.label);
    await settings.getByRole("button",{name:"关联项目",exact:true}).click();
    const picker = settings.getByRole("dialog",{name:"关联技能项目",exact:true});
    await picker.getByRole("checkbox").check();
    await expect(picker.getByRole("checkbox")).toBeEnabled();
    await picker.getByRole("searchbox").press("Escape");
    expect(await prompts()).toHaveLength(0);
    const resourceInput={method:"resources",kind:"skills",bot_id:bot_ref.bot_id};
    if(provider.id==="omp")await expect.poll(async()=>(await request(resourceInput)).status).toBe("ready");
    const resources = await request(resourceInput);
    expect(resources).toMatchObject({status:provider.mode,session_id:sessionId,provider_id:provider.id});
    if(provider.id==="omp"){
      const first=await request({...resourceInput,limit:1});
      expect(first).toMatchObject({skill_identity:"reported",total:2,next_offset:1,
        skills:[{name:"omp-example",description:"OMP 原生技能"}]});
      const next=await request({...resourceInput,offset:1,catalog_revision:first.catalog_revision,
        expected_session_id:sessionId,expected_generation:generation});
      expect(next.skills).toEqual([{name:"omp-second",description:"OMP 第二项技能"}]);
      await settings.getByText("聊天已报告的技能",{exact:true}).click();
      await expect(settings.getByRole("list",{name:"技能目录"}).getByRole("listitem")).toHaveCount(2);
      expect(await prompts()).toHaveLength(0);
    }

    await request({method:"session_draft",session_id:sessionId,generation,data:"尚未发送的原稿",operation_key:"acp-draft"});
    await writeFile(skillFile,Buffer.alloc(257*1024,"x"));
    const invalid = await host.botRequest({method:"session_send",session_id:sessionId,generation,
      operation_key:"acp-invalid-source",data:"尚未发送的原稿"});
    expect(invalid.status).not.toBe("succeeded");
    expect((await read()).draft).toBe("尚未发送的原稿");
    expect(await prompts()).toHaveLength(0);
    await writeFile(skillFile,originalSkill);

    const initialGeneration=generation;
    await send("acp-skill-first","第一条作者消息");
    if(nativeSkillRefresh) {
      expect(generation).toBeGreaterThan(initialGeneration);
      const stale=await host.botRequest({method:"session_send",session_id:sessionId,generation:initialGeneration,
        operation_key:"acp-stale-skill-generation",data:"旧代次不会发出"});
      expect(stale.error?.message).toContain("会话代次已变化");
      expect(await prompts()).toHaveLength(1);
    } else expect(generation).toBe(initialGeneration);
    await send("acp-skill-unchanged","目录保持");
    const source = settings.locator(".bot-skill-source-row").filter({hasText:"隔离小说"});
    await source.locator("summary").click();
    await source.getByRole("button",{name:"移除技能来源 隔离小说"}).click();
    await expect(source).toHaveCount(0);
    expect(await prompts()).toHaveLength(2);
    await send("acp-skill-removal","解除后的作者消息");
    const originalPrompts = (await prompts()).map(row=>row.params.prompt[0].text);
    expect(originalPrompts[0]).toContain(JSON.stringify({source:"隔离小说",name:"acp-reference",description:"关联技能说明",path:skillFile}));
    expect(originalPrompts[0]).not.toContain("独立技能正文");
    expect(originalPrompts[0]).toMatch(/当前作者请求：\n第一条作者消息$/);
    expect(originalPrompts[1]).not.toContain("河图已核对的当前 Bot 技能清单");
    expect(originalPrompts[1]).toMatch(/当前作者请求：\n目录保持$/);
    expect(originalPrompts[2]).toContain("\n[]\n");
    expect(originalPrompts[2]).not.toContain(skillFile);

    const {result:stopped} = await request({method:"session_stop",session_id:sessionId,generation,operation_key:"stop-acp-skill-chat"});
    const {result:restored} = await request({method:"session_restore",session_id:sessionId,
      generation:stopped.generation,operation_key:"restore-acp-skill-chat"});
    generation = restored.generation;
    expect(restored.thread_id).toBe(started.thread_id);
    const restoredChat = await read();
    expect(restoredChat.conversation.messages.some((row:{text:string})=>row.text==="第一条作者消息")).toBe(true);
    expect(JSON.stringify(restoredChat.conversation.messages)).not.toContain("acp-reference");
    const revision = restoredChat.external.command_catalog.revision;
    await request({method:"session_command",session_id:sessionId,generation,command_revision:revision,
      command_name:"inspect",command_arguments:"",operation_key:"acp-native-command"});
    await expect.poll(async()=>(await read()).state).toBe("ready");
    expect((await prompts())[3].params.prompt[0].text).toBe("/inspect");
    await send("acp-skill-after-restore","恢复后的作者消息");
    expect((await prompts())[4].params.prompt[0].text).toContain("\n[]\n");
    expect((await wire()).filter(row=>row.method==="session/new")).toHaveLength(1);
    expect((await wire()).filter(row=>row.method==="session/load").map(row=>row.params.sessionId))
      .toEqual(Array(nativeSkillRefresh?3:1).fill("session-fixed"));
    expect((await prompts()).map(row=>row.params.sessionId)).toEqual(Array(5).fill("session-fixed"));
    expect(await readFile(skillFile,"utf8")).toBe(originalSkill);
  } finally {
    await page.close();
    await host.close();
  }
});

test("Claude 设置从原生分类读取技能，分页保持原主聊天和代次", async ({page}) => {
  test.setTimeout(60_000);
  const config = await mkdtemp(path.join(os.tmpdir(),"hetu-claude-catalog-config-"));
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = config;
  const names = Array.from({length:70},(_,index)=>"reported-skill-"+index);
  const fixture = claude.replace(/^const directory=.*;$/m,"")
    .replace("process.env.TEST_PROTOCOL_LOG","path.join(__dirname,'external-wire.jsonl')").replace(
    "if(v.type==='user')return send({type:'control_request',request_id:'permission-fixed',request:{subtype:'can_use_tool',tool_name:'fixture',input:{fixed:true}}});",
    `if(v.type==='user'){
      const skills=${JSON.stringify(names)};
      send({type:'system',subtype:'init',session_id:session,cwd:process.cwd(),skills,slash_commands:[...skills,'ordinary-command']});
      send({type:'result',subtype:'success',session_id:session,user_message_uuid:v.uuid});
      return;
    }`,
  );
  let host: Awaited<ReturnType<typeof sessionWorkspaceHost>> | undefined;
  try {
    host = await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通聊天"},false,true,"novel",{client:"claude-code",source:fixture});
    const request = async (input: Record<string,unknown>) => {
      const value = await host!.botRequest(input);
      expect(value.status,value.error?.message).toBe("succeeded");
      return value.data;
    };
    const {bot_ref} = await request({method:"create",config:{name:"Claude 技能助手",purpose:"核对技能目录。",
      execution:{provider_id:"claude-code",surface:"gui",model_id:"test-model"}},operation_key:"create-claude-catalog"});
    const {result:created} = await request({method:"session_create",expected_ref:bot_ref,chat_kind:"home",
      expected_home_session_id:null,operation_key:"create-claude-home"});
    const {result:started} = await request({method:"session_start",session_id:created.session_id,
      generation:created.generation,operation_key:"start-claude-home"});
    const resources = {method:"resources",kind:"skills",bot_id:bot_ref.bot_id};
    expect(await request(resources)).toMatchObject({status:"awaiting-report",skill_identity:"reported",session_id:created.session_id});
    await connectSessionWorkspacePage(page,host,{view:"settings"});
    await page.getByRole("tab",{name:"Bots",exact:true}).click();
    await page.locator(".bots-settings-row").filter({hasText:"Claude 技能助手"}).click();
    await page.locator('[data-bot-field="skills"]').click();
    const settings = page.getByRole("region",{name:"Bot 技能",exact:true});
    await expect(settings).toContainText("等待原聊天报告技能。");
    const readWire = async () => (await readFile(path.join(host!.folder,"external-wire.jsonl"),"utf8"))
      .split("\n").filter(Boolean).map(line=>JSON.parse(line));
    expect((await readWire()).filter(row=>row.type==="user")).toHaveLength(0);
    await request({method:"session_send",session_id:started.session_id,generation:started.generation,
      data:"核对原生技能报告",operation_key:"claude-catalog-input"});
    await expect.poll(async()=>(await request(resources)).status).toBe("ready");
    const first = await request({...resources,limit:64});
    expect(first.skills).toHaveLength(64);
    expect(first.skills[0]).toEqual({name:"reported-skill-0"});
    const next = await request({...resources,offset:first.next_offset,catalog_revision:first.catalog_revision,
      expected_session_id:first.session_id,expected_generation:first.generation});
    expect(next.skills).toHaveLength(6);
    expect(next.total).toBe(70);
    const stale = await host.botRequest({...resources,offset:first.next_offset,catalog_revision:first.catalog_revision+1,
      expected_session_id:first.session_id,expected_generation:first.generation});
    expect(stale.status).not.toBe("succeeded");
    await settings.getByRole("button",{name:"刷新技能目录"}).click();
    await settings.getByText("聊天已报告的技能",{exact:true}).click();
    await expect(settings.getByRole("listitem")).toHaveCount(64);
    await settings.getByRole("button",{name:"读取更多技能"}).click();
    await expect(settings.getByRole("listitem")).toHaveCount(70);
    await expect(settings).not.toContainText("ordinary-command");
    expect((await readWire()).filter(row=>row.type==="user")).toHaveLength(1);
  } finally {
    try { await host?.close(); }
    finally { if(previous===undefined)delete process.env.CLAUDE_CONFIG_DIR;else process.env.CLAUDE_CONFIG_DIR=previous; }
  }
});

for(const surface of ["gui","tui"] as const)test.describe(surface,()=>{
 let host:Awaited<ReturnType<typeof sessionWorkspaceHost>>,bot:any,original:any;
 const errors=new WeakMap<Page,string[]>();
 const request=async(input:Record<string,unknown>)=>{const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;};
 const read=()=>request({method:"session_read",session_id:original.session_id,format:"conversation"});
 test.beforeEach(async({page})=>{
  host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"普通聊天"},false,true);
  const messages:string[]=[];errors.set(page,messages);page.on("pageerror",error=>messages.push(error.message));
  await page.addInitScript(()=>{const events:any[]=[];(window as any).resourceFocusLog=events;document.addEventListener("focusin",event=>{const node=event.target as HTMLElement;events.push({at:performance.now(),tag:node.tagName,class:node.className,label:node.getAttribute("aria-label"),field:node.dataset.botField,stack:new Error().stack});});});
  await writeFile(path.join(host.folder,"control.json"),JSON.stringify({
   skills:Array.from({length:70},(_,index)=>({name:"source-"+index,path:"/fixed-skills/source-"+index+"/SKILL.md",description:"来自原聊天的技能 "+index,enabled:true})),
   mcp_servers:{references:{command:"private-fixture-command",env:{PRIVATE_TOKEN:"private-fixture-secret"}}},
   mcp_entries:[{name:"references",authStatus:"unsupported",runtimeStatus:"connected",tools:{lookup:{name:"lookup",inputSchema:{private:"private-fixture-schema"}}}}],
  }));
  bot=await request({method:"create",config:{name:"目录助手",purpose:"核对原始目录，不发送模型。",permission_mode:"ask",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol",reasoning_effort:"xhigh"}},operation_key:"resources-bot"});
  const created=(await request({method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"resources-home"})).result;
  original=(await request({method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"resources-start"})).result;
  if(surface==="tui")await expect.poll(async()=>(await read()).terminal_connected,{timeout:15000,intervals:[250,500,1000]}).toBe(true);
  await connectSessionWorkspacePage(page,host);
 });
 test.afterEach(async({page},info)=>{
  if(host){await writeFile(info.outputPath("fixture.json"),JSON.stringify({folder:host.folder,collaboration:host.collaboration},null,2)+"\n");await writeFile(info.outputPath("calls.json"),JSON.stringify(host.calls,null,2)+"\n");}
  if(info.status!==info.expectedStatus){await writeFile(info.outputPath("focus.json"),JSON.stringify(await page.evaluate(()=>(window as any).resourceFocusLog),null,2)+"\n").catch(()=>{});await page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});}
  await page.close();await host.close();expect(errors.get(page)).toEqual([]);
 });

 test("侧栏及全局设置读取原工具与技能分页，默认引擎变化不替换来源",async({page},info)=>{
  const descriptor=path.join(host.collaboration,"bots/sessions",original.session_id+".json"),before=await readFile(descriptor),wireStart=(await host.wire()).length;
  const tools=await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"tools"});expect(tools.status).toBe("ready");expect(tools.tools).toEqual([{name:"references",environment_id:null,source:"user",status:"connected",tool_count:1}]);
  expect(JSON.stringify(tools)).not.toMatch(/private-fixture|can_toggle|inputSchema|command|PRIVATE_TOKEN/);
  const first=await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills",limit:16});expect(first.skills).toHaveLength(16);expect(first.total).toBe(70);
  const changed=await request({method:"update",expected_ref:bot.bot_ref,patch:{execution:{provider_id:"claude-code",surface:"gui",model_id:"new-default"}},operation_key:"resources-default"});
  const next=await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills",offset:first.next_offset,limit:16,catalog_revision:first.catalog_revision,expected_session_id:first.session_id,expected_generation:first.generation});expect(next.status).toBe("ready");expect(next.skills).toHaveLength(16);expect(next.bot_ref).toEqual(changed.bot_ref);expect(next.chat_bot_ref).toEqual(bot.bot_ref);expect(next.provider_id).toBe("codex");
  const stale=await host.botRequest({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills",offset:first.next_offset,catalog_revision:first.catalog_revision,expected_session_id:first.session_id,expected_generation:first.generation+1});expect(stale.status).not.toBe("succeeded");
  const catalogWire=(await host.wire()).slice(wireStart);expect(catalogWire.filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method))).toHaveLength(0);
  let releaseChat: (()=>void)|undefined;
  let holdChat=true;
  await page.route("**/rpc",async route=>{
   const {method,args}=route.request().postDataJSON();
   const request=method==="agentSession"&&args[0]==="runtime"?args[1]?.input:undefined;
   if(!holdChat||request?.method!=="session_read"||request.session_id!==original.session_id||request.format!=="conversation")return route.continue();
   holdChat=false;
   const response=await route.fetch();
   await new Promise<void>(resolve=>{releaseChat=resolve;});
   await route.fulfill({response});
  });
  await page.goto(host.url);
  await page.locator(".external-bot-row").click();
  const bots=page.getByRole("region",{name:"Bots",exact:true});
  await bots.getByRole("button",{name:"Bot 设置",exact:true}).click();
  await bots.locator('[data-bot-field="tools"]').click();
  const toolsPage=bots.getByRole("region",{name:"Bot 工具",exact:true});await expect(toolsPage).toHaveAttribute("aria-busy","false");await toolsPage.locator("summary").click();await expect(toolsPage).toContainText("references");await expect(toolsPage).toContainText("来自此主聊天的 Codex");
  await page.keyboard.press("Escape");
  const toolsEntry=bots.locator('[data-bot-field="tools"]');
  await expect(toolsEntry).toBeFocused();
  await expect.poll(()=>Boolean(releaseChat)).toBe(true);
  releaseChat!();
  await expect(bots.locator(surface==="gui"?".agent-prompt-editor":".xterm")).toBeVisible();
  await page.evaluate(async()=>{for(let frame=0;frame<8;frame++)await new Promise(requestAnimationFrame);});
  await expect(toolsEntry).toBeFocused();
  await bots.locator('[data-bot-field="skills"]').click();const skills=bots.getByRole("region",{name:"Bot 技能",exact:true});await expect(skills).toHaveAttribute("aria-busy","false");await skills.locator("summary").click();await expect(skills.getByRole("listitem")).toHaveCount(64);await skills.getByRole("button",{name:"读取更多技能"}).click();await expect(skills.getByRole("listitem")).toHaveCount(70);
  await skills.getByRole("listitem").last().scrollIntoViewIfNeeded();await expect(bots.getByRole("navigation",{name:"Bot 设置路径",exact:true})).toBeInViewport();
  for(const theme of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);await page.setViewportSize({width:1280,height:850});await bots.screenshot({path:info.outputPath(`resources-${theme}.png`)});}
  await page.goto(host.url+"?view=settings");await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"目录助手"}).click();await page.locator('[data-bot-field="skills"]').click();const global=page.getByRole("region",{name:"Bot 技能",exact:true});await expect(global).toHaveAttribute("aria-busy","false");await global.locator("summary").click();await expect(global.getByRole("listitem")).toHaveCount(64);await expect(global).toContainText("来自此主聊天的 Codex");
  expect(await readFile(descriptor)).toEqual(before);const after=await read();expect(after.thread_id).toBe(original.thread_id);expect(after.bot_context).toEqual(original.bot_context);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 });

 test("未创建和停止分别回读，旧宿主不声明TUI技能时保留原服务",async({page})=>{
  const empty=await request({method:"create",config:{name:"尚无聊天",purpose:"不因查看目录创建聊天。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol"}},operation_key:"empty-bot"});
  const before=(await request({method:"sessions",bot_id:empty.bot_ref.bot_id})).total;
  expect((await request({method:"resources",bot_id:empty.bot_ref.bot_id,kind:"tools"})).status).toBe("no-chat");
  await page.goto(host.url+"?view=settings");await page.getByRole("tab",{name:"Bots",exact:true}).click();await page.locator(".bots-settings-row").filter({hasText:"尚无聊天"}).click();await page.locator('[data-bot-field="tools"]').click();await expect(page.getByRole("region",{name:"Bot 工具",exact:true})).toContainText("还没有主聊天");expect((await request({method:"sessions",bot_id:empty.bot_ref.bot_id})).total).toBe(before);
  const recordFile=path.join(host.collaboration,"sessions/generic/instance.json"),instance=JSON.parse(await readFile(recordFile,"utf8"));
  if(surface==="tui"){
   const legacy={...instance};delete legacy.capabilities;await writeFile(recordFile,JSON.stringify(legacy));
   expect((await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills"})).status).toBe("unsupported");
   expect(JSON.parse(await readFile(recordFile,"utf8")).pid).toBe(instance.pid);await writeFile(recordFile,JSON.stringify(instance));
  }
  await request({method:"session_stop",session_id:original.session_id,generation:original.generation,operation_key:"resources-stop"});
  const beforeWire=(await host.wire()).length;expect((await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"skills"})).status).toBe("not-connected");expect((await request({method:"resources",bot_id:bot.bot_ref.bot_id,kind:"tools"})).status).toBe("ready");
  expect((await host.wire()).slice(beforeWire).filter(row=>["turn/start","thread/start","thread/resume"].includes(row.method))).toHaveLength(0);expect((await read()).state).toBe("stopped");expect(JSON.parse(await readFile(recordFile,"utf8")).pid).toBe(instance.pid);
 });

 if(surface==="gui")test("慢原生技能读取期间，新Bot目录和配置仍经过真实Core完成",async({page})=>{
  const empty=await request({method:"create",config:{name:"新Bot目录",purpose:"与原目录独立。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"resources-lane-bot"});
  const file=path.join(host.folder,"control.json"),control=JSON.parse(await readFile(file,"utf8"));await writeFile(file,JSON.stringify({...control,skill_delay_ms:5000}));
  const before=(await host.wire()).filter(row=>row.method==="skills/list").length;
  await page.evaluate(botId=>{const value=window as any;value.slowCatalogDone=false;value.slowCatalog=window.hetuDesktop.settings("bots",{method:"resources",bot_id:botId,kind:"skills"}).then(result=>{value.slowCatalogDone=true;return result;});},bot.bot_ref.bot_id);
  await expect.poll(async()=>(await host.wire()).filter(row=>row.method==="skills/list").length).toBeGreaterThan(before);
  const result=await page.evaluate(botId=>window.hetuDesktop.settings("bots",{method:"resources",bot_id:botId,kind:"tools"}),empty.bot_ref.bot_id);expect(result.status).toBe("no-chat");
  const changed=await page.evaluate(expected_ref=>window.hetuDesktop.settings("bots",{method:"update",expected_ref,patch:{name:"目录等待时已保存"},operation_key:"during-catalog-read"}),empty.bot_ref);expect(changed.state).toBe("succeeded");
  expect(await page.evaluate(()=>(window as any).slowCatalogDone)).toBe(false);
  expect((await page.evaluate(()=>(window as any).slowCatalog)).status).toBe("ready");expect((await request({method:"get",bot_id:empty.bot_ref.bot_id})).bot.config.name).toBe("目录等待时已保存");expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 });
});
