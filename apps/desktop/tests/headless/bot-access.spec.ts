import { test, expect } from "@playwright/test";
import { connectSessionWorkspacePage, sessionWorkspaceHost } from "./session-workspace-host.ts";

test("活动收件箱打开固定 Slack 申请，丢回执后沿原申请核对", async ({page}) => {
  test.setTimeout(60_000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try {
    const bot=await host.botRequest({method:"create",config:{name:"访问助手",purpose:"核对访问申请。",
      execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"access-ui-bot"});
    expect(bot.status).toBe("succeeded");
    const bot_id=bot.data.bot_ref.bot_id;
    const id="a".repeat(64), otherId="b".repeat(64);
    const target={bot_id,work_ref:host.work,request_id:id};
    const record={id,requester_id:"UORIGINAL",workspace_name:"测试工作区",expires_at:Math.floor(Date.now()/1000)+600,
      decision:null as null|"granted",applied_at:null as null|number};
    const calls: { method:string; request_id:string }[]=[];
    await page.route("**/rpc",async route=>{
      const {method,args}=route.request().postDataJSON();
      if(method==="agentSession"&&args[0]==="activity_list") {
        return route.fulfill({json:{value:[...(!record.applied_at?[{id,kind:"access",title:"Slack 访问申请",bot:"访问助手",
          at:Date.now(),unread:true,target}]:[]),{id:otherId,kind:"access",title:"另一条 Slack 申请",bot:"访问助手",
          at:Date.now()-1,unread:true,target:{...target,request_id:otherId}}]}});
      }
      if(method==="agentSession"&&args[0]==="activity_access"){
        expect(args[1].id).toBe(id);
        return route.fulfill({json:{value:target}});
      }
      if(method!=="settings"||args[0]!=="bots"||!args[1]?.method?.startsWith("access_"))return route.continue();
      const input=args[1];
      expect(input.bot_id).toBe(bot_id);
      expect(input.request_id).toBe(id);
      calls.push(input);
      if(input.method==="access_decide"){
        expect(input.decision).toBe("granted");
        record.decision="granted";
        return route.fulfill({status:500,json:{error:"原回执未送达。"}});
      }
      if(input.method==="access_resume")record.applied_at=Date.now();
      return route.fulfill({json:{value:{request:record}}});
    });
    await connectSessionWorkspacePage(page,host);
    await page.getByRole("button",{name:/活动收件箱/}).click();
    const inbox=page.getByRole("region",{name:"活动收件箱"});
    await inbox.getByRole("combobox").selectOption("attention");
    await inbox.getByRole("searchbox").fill("访问助手");
    await expect(inbox.getByRole("listitem")).toHaveCount(2);
    await expect(inbox.getByRole("button",{name:"将筛选结果标为已读"})).toBeDisabled();
    await inbox.getByRole("button",{name:/^Slack 访问申请/}).click();
    await expect.poll(()=>calls[0]?.method,{timeout:20_000}).toBe("access_get");
    await expect(inbox.getByRole("searchbox")).toHaveValue("访问助手");
    await expect(inbox.getByRole("combobox")).toHaveValue("attention");
    const detail=page.getByRole("region",{name:"原访问申请"});
    await expect(detail.getByRole("heading",{name:"访问申请"})).toBeFocused();
    await expect(detail).toContainText("UORIGINAL");
    await detail.getByRole("button",{name:"允许",exact:true}).click();
    await expect(detail.getByRole("alert")).toContainText("原回执未送达");
    await detail.getByRole("button",{name:"核对原申请"}).click();
    await expect(detail).toContainText("没有待处理的访问申请");
    expect(calls.map(entry=>entry.method)).toEqual(["access_get","access_decide","access_resume","access_get"]);
    expect((await host.wire()).filter(entry=>entry.method==="turn/start")).toHaveLength(0);
    await expect(inbox.getByRole("button",{name:/另一条 Slack 申请/})).toBeVisible();
    await inbox.getByRole("button",{name:"返回导航"}).click();
    await expect(inbox).toBeHidden();
    await page.getByRole("button",{name:/活动收件箱/}).click();
    await expect(inbox.getByRole("searchbox")).toHaveValue("");
    await expect(inbox.getByRole("combobox")).toHaveValue("all");
  } finally {await page.close();await host.close();}
});

test("Slack 成员撤回回包丢失后回读原授予，其他成员和键盘焦点保持可用",async({page})=>{
  test.setTimeout(60_000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try {
    const bot=await host.botRequest({method:"create",config:{name:"访问助手",purpose:"核对访问申请。",
      execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"member-ui-bot"});
    expect(bot.status).toBe("succeeded");
    const botId=bot.data.bot_ref.bot_id;
    const first={id:"a".repeat(64),requester_id:"UORIGINAL",workspace_name:"测试工作区",applied_at:1,revoked_at:null as number|null};
    const second={...first,id:"b".repeat(64),requester_id:"UOTHER"};
    const calls:{method:string;request_id:string}[]=[];
    let membersAvailable=false;
    let dedicatedAvailable=false;
    const connectCalls:string[]=[];
    let setupKey:string|undefined;
    let setupReady=false;
    let disconnected=false;
    const disconnectCalls:string[]=[];
    const connectorId="c".repeat(64), connectionKey="d".repeat(64);
    await page.route("**/rpc",async route=>{
      const {method,args}=route.request().postDataJSON();
      if(method!=="settings"||args[0]!=="bots"||!args[1]?.method?.startsWith("access_"))return route.continue();
      const input=args[1];
      expect(input.bot_id).toBe(botId);
      const reply=(value:unknown)=>route.fulfill({json:{value}});
      if(input.method==="access_slack_list")return reply({
        connectors:[
          ...(!disconnected?[{id:connectorId,connection_key:connectionKey,workspace_name:first.workspace_name}]:[]),
          {id:"e".repeat(64),workspace_name:"保留工作区"}
        ],
        ...(dedicatedAvailable?{install_options:[
          {workspace_id:"TWORKSPACE",workspace_name:first.workspace_name,installed:true},
          {workspace_id:"TSECOND",workspace_name:"另一工作区",installed:false},
          ...(setupReady?[{workspace_id:"TMANAGED",workspace_name:"新工作区",installed:false}]:[])
        ]}:{}),
        ...(setupKey?{setup_operations:[{operation_key:setupKey,workspace_id:"TMANAGED",state:setupReady?"ready":"configuring"}]}:{})
      });
      if(input.method==="access_list")return reply({requests:[]});
      if(input.method==="access_linear_list")return reply({configured:false,workspaces:[],operations:[]});
      if(input.method==="access_github_list")return reply({configured:false,accounts:[],operations:[]});
      if(input.method==="access_slack_connect"){
        connectCalls.push(input.workspace_id);
        return reply({opened:true});
      }
      if(input.method==="access_slack_disconnect"){
        expect(input.connector_id).toBe(connectorId);
        expect(input.connection_key).toBe(connectionKey);
        disconnectCalls.push(input.connection_key);
        if(disconnectCalls.length===1){
          disconnected=true;
          return route.fulfill({status:503,json:{error:"断开回包未送达。"}});
        }
        return reply({connection:{id:connectorId,connection_key:connectionKey,workspace_id:"TWORKSPACE",disconnected_at:3}});
      }
      if(input.method==="access_slack_setup"){
        if(!setupKey){
          setupKey=input.operation_key;
          expect(setupKey).toMatch(/^[a-f0-9]{32}$/);
          expect(input.refresh_token).toBe("xoxe-fixture-headless-token");
          return route.fulfill({status:503,json:{error:"配置回包未送达。"}});
        }
        expect(input.operation_key).toBe(setupKey);
        expect(input.refresh_token).toBeUndefined();
        setupReady=true;
        return reply({operation_key:setupKey,workspace_id:"TMANAGED",state:"ready"});
      }
      if(input.method==="access_members"){
        if(!membersAvailable)return route.fulfill({status:404,json:{error:"当前服务未提供成员目录。"}});
        return reply({members:first.revoked_at?[second]:[first,second],next_after:null});
      }
      expect(input.request_id).toBe(first.id);
      calls.push(input);
      if(input.method==="access_revoke"){
        first.revoked_at=2;
        return route.fulfill({status:500,json:{error:"原回执未送达。"}});
      }
      expect(input.method).toBe("access_get");
      return reply({request:first});
    });
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    await page.getByRole("button",{name:"Bot 设置",exact:true}).click();
    await page.getByRole("button",{name:"连接器与访问",exact:true}).click();
    const settings=page.getByRole("region",{name:"连接器与访问",exact:true});
    await expect(settings.getByRole("alert")).toHaveText("当前服务未提供成员目录。");
    await expect(settings.getByRole("button",{name:"连接 Slack"})).toBeEnabled();
    await expect(settings.getByRole("button",{name:"复制申请命令"}).first()).toBeEnabled();
    await expect(settings).not.toContainText("暂无已获准的成员");
    membersAvailable=true;
    dedicatedAvailable=true;
    await settings.getByRole("button",{name:"刷新",exact:true}).click();
    await settings.getByRole("button",{name:"连接 另一工作区"}).click();
    await expect(settings.getByRole("status")).toHaveText("在浏览器完成授权后，返回刷新。");
    await expect(settings.getByRole("button",{name:"重新授权 测试工作区"})).toBeEnabled();
    expect(connectCalls).toEqual(["TSECOND"]);
    await settings.getByRole("button",{name:"创建专用 App"}).click();
    await settings.getByLabel("Slack 配置刷新令牌").fill("xoxe-fixture-headless-token");
    await settings.getByRole("button",{name:"创建并授权"}).click();
    await expect(settings.getByRole("alert")).toHaveText("配置回包未送达。");
    await expect(settings.getByLabel("Slack 配置刷新令牌")).toHaveValue("");
    await settings.getByRole("button",{name:"核对原配置"}).click();
    await expect(settings.getByRole("status")).toHaveText("在浏览器确认安装后，返回刷新。");
    expect(connectCalls).toEqual(["TSECOND","TMANAGED"]);
    await expect(settings.getByRole("button",{name:"连接 新工作区"})).toBeEnabled();
    const member=settings.locator(".bot-upkeep-field").filter({hasText:first.requester_id});
    const other=settings.locator(".bot-upkeep-field").filter({hasText:second.requester_id});
    await member.getByRole("button",{name:"撤回访问",exact:true}).click();
    await expect(settings.getByRole("alert")).toContainText("原回执未送达");
    await other.getByRole("button",{name:"撤回访问",exact:true}).focus();
    await expect(other.getByRole("button",{name:"撤回访问",exact:true})).toBeFocused();
    await member.getByRole("button",{name:"核对撤回",exact:true}).press("Enter");
    await expect(settings.getByRole("status")).toHaveText("已撤回访问。");
    await expect(settings.getByRole("heading",{name:"谁可以提问"})).toBeFocused();
    await expect(member).toHaveCount(0);
    await expect(other.getByRole("button",{name:"撤回访问",exact:true})).toBeEnabled();
    expect(calls.map(entry=>entry.method)).toEqual(["access_revoke","access_get"]);
    const detach=settings.getByRole("button",{name:"断开 测试工作区",exact:true});
    await detach.click();
    const cancel=settings.getByRole("button",{name:"取消",exact:true});
    await expect(cancel).toBeFocused();
    await cancel.press("Enter");
    await expect(detach).toBeFocused();
    expect(disconnectCalls).toEqual([]);
    await detach.click();
    await settings.getByRole("button",{name:"确认断开",exact:true}).click();
    await expect(settings.getByRole("alert")).toHaveText("断开回包未送达。");
    await settings.getByRole("button",{name:"核对原断开",exact:true}).click();
    await expect(settings.getByRole("status")).toHaveText("已断开 Slack 工作区。");
    await expect(settings.getByRole("heading",{name:"Slack",exact:true})).toBeFocused();
    await expect(detach).toHaveCount(0);
    await expect(settings.getByRole("button",{name:"断开 保留工作区",exact:true})).toBeEnabled();
    expect(disconnectCalls).toEqual([connectionKey,connectionKey]);
    expect((await host.wire()).filter(entry=>entry.method==="turn/start")).toHaveLength(0);
  } finally {await page.close();await host.close();}
});

test("GitHub 返回原身份后才关联，安装后沿本人账号核对范围", async ({page}) => {
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try {
    const created=await host.botRequest({method:"create",config:{name:"访问助手",purpose:"核对 GitHub 授权。",
      execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"github-access-ui-bot"});
    expect(created.status).toBe("succeeded");
    const botId=created.data.bot_ref.bot_id;
    const calls:string[]=[];
    const account={user_id:"271",login:"test-author",revision:1,checked_at:1760000000,installations:[] as object[],
      default_bot_id:null as string|null,default_revision:null as string|null};
    let connected=false, checked=false, phase="prepared";
    let unlinkKey:string|undefined;
    let policy={revision:null as string|null,enabled:false,excluded_installations:[] as string[]};
    let githubHandle:string|null=null;
    const publicHandle="bot-1234567890abcdef1234";
    let policyKey:string|undefined;
    let defaultKey:string|undefined;
    const guest={user_id:"501",login:"April"};
    let memberGranted=false;
    let operation:{operation_key:string;expected_user_id:string|null}|undefined;
    await page.route("**/rpc",async route=>{
      const {method,args}=route.request().postDataJSON();
      if(method!=="settings"||args[0]!=="bots"||!args[1]?.method?.startsWith("access_"))return route.continue();
      const input=args[1];
      const reply=(value:unknown)=>route.fulfill({json:{value}});
      expect(input.bot_id).toBe(botId);
      if(input.method==="access_slack_list")return reply({connectors:[],installations:[]});
      if(input.method==="access_linear_list")return reply({configured:false,workspaces:[],operations:[]});
      if(input.method==="access_members")return reply({members:[]});
      if(input.method==="access_list")return reply({requests:[]});
      const view=()=>({...operation,phase,user_id:phase==="prepared"?null:account.user_id,
        login:phase==="prepared"?null:account.login});
      if(input.method==="access_github_list")return reply({configured:true,mention:"@hetu-bot",policy:{...policy,handle:githubHandle,public_handle:publicHandle},accounts:connected?[{...account,
        default_choices:policy.enabled?[{id:botId,name:"访问助手"}]:[]}]:[],
        operations:operation?[view()]:[]});
      if(input.method==="access_github_connect"){
        calls.push(input.operation_key);
        operation={operation_key:input.operation_key,expected_user_id:input.user_id??null};
        phase="prepared";
        if(calls.length===1)return route.fulfill({status:503,json:{error:"回执未送达。"}});
        expect(input.user_id).toBe(connected?account.user_id:undefined);
        return reply(view());
      }
      if(input.method==="access_github_install"){checked=true;return reply({opened:true});}
      if(input.method==="access_github_repositories"){
        expect(input).toMatchObject({user_id:account.user_id,installation_id:"534",revision:account.revision});
        expect([0,50]).toContain(input.offset);
        return reply(input.offset===0?{repositories:Array.from({length:50},(_,i)=>"creative-studio/script-"+i),next_offset:50}
          :{repositories:["creative-studio/outline"],next_offset:null});
      }
      if(input.method==="access_github_policy"){
        if(input.action==="set_handle"){
          expect(input.expected_revision).toBe(policy.revision);
          expect(input.installation_id).toBeNull();
          expect(input.handle).toBe("script-reviewer");
          githubHandle=input.handle;
          policy={...policy,revision:"7".repeat(64)};
          return reply({...policy,handle:githubHandle});
        }
        if(input.action==="enable"){
          if(!policyKey){
            expect(input.expected_revision).toBeNull();
            policyKey=input.operation_key;
            policy={revision:"1".repeat(64),enabled:true,excluded_installations:[]};
            return route.fulfill({status:503,json:{error:"保存回执未送达。"}});
          }
          expect(input.operation_key).toBe(policyKey);
          return reply(policy);
        }
        expect(input.installation_id).toBe("534");
        expect(input.action).toBe(policy.excluded_installations.length?"restore_installation":"remove_installation");
        expect(input.expected_revision).toBe(policy.revision);
        policy={revision:(policy.excluded_installations.length?"3":"2").repeat(64),enabled:true,
          excluded_installations:input.action==="remove_installation"?["534"]:[]};
        return reply(policy);
      }
      if(input.method==="access_github_default"){
        expect(input.user_id).toBe(account.user_id);
        expect(input.link_revision).toBe(account.revision);
        if(input.target_bot_id===botId){
          expect(input.expected_revision).toBeNull();
          if(!defaultKey){
            defaultKey=input.operation_key;
            account.default_bot_id=botId;
            account.default_revision="4".repeat(64);
            return route.fulfill({status:503,json:{error:"默认设置回执未送达。"}});
          }
          expect(input.operation_key).toBe(defaultKey);
        }else{
          expect(input.target_bot_id).toBeNull();
          expect(input.expected_revision).toBe(account.default_revision);
          account.default_bot_id=null;
          account.default_revision="5".repeat(64);
        }
        return reply({revision:account.default_revision,bot_id:account.default_bot_id});
      }
      if(input.method==="access_github_members"){
        expect(input.installation_id).toBe("534");
        return reply({policy_revision:policy.revision,match:input.query==="April"?guest:null,
          members:memberGranted?[{...guest,revision:"6".repeat(64)}]:[]});
      }
      if(input.method==="access_github_member"){
        expect(input).toMatchObject({installation_id:"534",user_id:guest.user_id,policy_revision:policy.revision});
        if(input.login){
          expect(input.login).toBe(guest.login);
          expect(input.expected_revision).toBeNull();
          memberGranted=true;
        }else{
          expect(input.expected_revision).toBe("6".repeat(64));
          memberGranted=false;
        }
        return reply({...guest,revision:"6".repeat(64)});
      }
      if(input.method==="access_github_unlink"){
        expect(input.user_id).toBe(account.user_id);
        expect(input.revision).toBe(account.revision);
        if(!unlinkKey){
          unlinkKey=input.operation_key;
          connected=false;
          return route.fulfill({status:503,json:{error:"解除回执未送达。"}});
        }
        expect(input.operation_key).toBe(unlinkKey);
        return reply({operation_key:unlinkKey,user_id:account.user_id,revision:account.revision,removed_at:1760000001});
      }
      expect(input.method).toBe("access_github_confirm");
      expect(input.operation_key).toBe(operation?.operation_key);
      expect(input.user_id).toBe(account.user_id);
      expect(phase).toBe("ready");
      if(connected){
        expect(checked).toBe(true);
        account.installations=[{id:"534",account:"creative-studio",selection:"selected",repository_count:51},
          {id:"535",account:"orchard",selection:"all",repository_count:null},
          {id:"536",account:"legacy",selection:"selected",repository_count:null}];
      }
      connected=true;
      phase="confirmed";
      return reply(view());
    });
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    await page.getByRole("button",{name:"Bot 设置",exact:true}).click();
    await page.getByRole("button",{name:"连接器与访问",exact:true}).click();
    const github=page.getByRole("region",{name:"GitHub",exact:true});
    const connect=github.getByRole("button",{name:"关联 GitHub",exact:true});
    await connect.click();
    await expect(github.getByRole("alert")).toHaveText("回执未送达。");
    await connect.click();
    await expect(github.getByText("等待浏览器授权")).toBeVisible();
    expect(calls).toEqual([calls[0],calls[0]]);
    phase="ready";
    const refresh=github.getByRole("button",{name:"刷新 GitHub"});
    await refresh.click();
    await expect(github.getByText("确认关联 @test-author")).toBeVisible();
    await expect(github.getByRole("button",{name:"安装 GitHub App"})).toHaveCount(0);
    await github.getByRole("button",{name:"关联此账号"}).click();
    await expect(github.getByRole("heading",{name:"GitHub",exact:true})).toBeFocused();
    await github.getByRole("button",{name:"安装 GitHub App"}).click();
    await github.getByRole("button",{name:"核对 test-author 的安装"}).click();
    await expect(github.getByText("等待浏览器授权")).toBeVisible();
    expect(calls[2]).not.toBe(calls[0]);
    phase="ready";
    await refresh.click();
    await github.getByRole("button",{name:"确认安装范围"}).click();
    const repositoryGroup=github.getByRole("button",{name:"creative-studio（51 个仓库）"});
    await expect(github.getByText("orchard（所有仓库）")).toBeVisible();
    await expect(github.getByText("legacy（选定仓库，名单待核对）")).toBeVisible();
    await repositoryGroup.press("Enter");
    await expect(github.getByText("creative-studio/script-0",{exact:true})).toBeVisible();
    await github.getByRole("button",{name:"加载更多仓库"}).click();
    await expect(github.getByText("creative-studio/outline",{exact:true})).toBeVisible();
    await repositoryGroup.click();
    await expect(github.getByText("creative-studio/outline",{exact:true})).toHaveCount(0);
    await github.getByRole("button",{name:"为此 Bot 启用 GitHub"}).click();
    await expect(github.getByRole("alert")).toHaveText("保存回执未送达。");
    await github.getByRole("button",{name:"核对原设置"}).click();
    await expect(github.getByText("已为此 Bot 启用 GitHub")).toBeVisible();
    const qualifiedMention=github.getByText("@hetu-bot "+publicHandle,{exact:true});
    await expect(qualifiedMention).toBeVisible();
    await github.getByLabel("GitHub 提及名称",{exact:true}).fill("script-reviewer");
    await github.getByRole("button",{name:"保存提及名称",exact:true}).click();
    await expect(github.getByText("@hetu-bot script-reviewer",{exact:true})).toBeVisible();
    await expect(qualifiedMention).toBeHidden();
    await github.getByText("区分重名 Bot",{exact:true}).press("Enter");
    await expect(qualifiedMention).toBeVisible();
    const defaultBot=github.getByRole("combobox",{name:"@test-author 的默认 Bot"});
    await defaultBot.selectOption(botId);
    await expect(github.getByRole("alert")).toHaveText("默认设置回执未送达。");
    await github.getByRole("button",{name:"核对原默认设置"}).click();
    await expect(defaultBot).toHaveValue(botId);
    await defaultBot.selectOption("");
    await expect(defaultBot).toHaveValue("");
    const memberButton=github.getByRole("button",{name:"creative-studio 的提问权限"});
    await memberButton.click();
    await github.getByLabel("GitHub 用户名",{exact:true}).fill("April");
    await github.getByRole("button",{name:"查找用户"}).click();
    await github.getByRole("button",{name:"允许提问"}).click();
    await github.getByRole("button",{name:"撤回 @April 的提问权限"}).click();
    await expect(github.getByText("暂无已获准的成员。")).toBeVisible();
    await memberButton.click();
    await github.getByRole("button",{name:"从此 Bot 移除 creative-studio"}).click();
    await github.getByRole("button",{name:"确认停用"}).click();
    await github.getByRole("button",{name:"加回 creative-studio"}).click();
    await expect(github.getByRole("button",{name:"从此 Bot 移除 creative-studio"})).toBeVisible();
    const unlink=github.getByRole("button",{name:"解除 test-author 的关联"});
    await unlink.click();
    const cancel=github.getByRole("button",{name:"取消",exact:true});
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(unlink).toBeFocused();
    await unlink.click();
    await github.getByRole("button",{name:"确认解除"}).click();
    await expect(github.getByRole("alert")).toHaveText("解除回执未送达。");
    await github.getByRole("button",{name:"核对原解除"}).click();
    await expect(github.getByRole("heading",{name:"GitHub",exact:true})).toBeFocused();
    await expect(unlink).toHaveCount(0);
  } finally { await page.close();await host.close(); }
});

test("Linear 分别恢复本人授权和工作区管理员安装", async ({page}) => {
  test.setTimeout(60_000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
  try {
    const bot=await host.botRequest({method:"create",config:{name:"访问助手",purpose:"核对 Linear 授权。",
      execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"linear-access-ui-bot"});
    expect(bot.status).toBe("succeeded");
    const botId=bot.data.bot_ref.bot_id;
    const workspace="12345678-0000-4000-8000-000000000001";
    const guest={id:"12345678-0000-4000-8000-000000000002",name:"访客甲",guest:true};
    let linked=false,installed=false,personalCompleted=false;
    let enabled=false, revision:string|null=null, defaultBot:string|null=null, handle:string|null=null;
    let members:typeof guest[]=[];
    const changes:{action:string; operation_key:string; expected_revision:string|null}[]=[];
    const personal:string[]=[];
    const installation:string[]=[];
    await page.route("**/rpc",async route=>{
      const {method,args}=route.request().postDataJSON();
      if(method!=="settings"||args[0]!=="bots"||!args[1]?.method?.startsWith("access_"))return route.continue();
      const input=args[1];
      expect(input.bot_id).toBe(botId);
      const reply=(value:unknown)=>route.fulfill({json:{value}});
      if(input.method==="access_slack_list")return reply({connectors:[]});
      if(input.method==="access_members")return reply({members:[]});
      if(input.method==="access_list")return reply({requests:[]});
      if(input.method==="access_github_list")return reply({configured:false,accounts:[],operations:[]});
      if(input.method==="access_linear_members"){
        expect(input).toMatchObject({workspace_id:workspace,query:"访客",cursor:null});
        return reply({members:[guest],next_cursor:null});
      }
      if(input.method==="access_linear_policy"){
        expect(input.workspace_id).toBe(workspace);
        expect(input.operation_key).toMatch(/^[a-f0-9]{32}$/);
        const previous=changes.find(row=>row.operation_key===input.operation_key);
        changes.push(input);
        if(previous){
          expect(input).toEqual(previous);
          return reply({enabled,revision,default_bot_id:defaultBot});
        }
        expect(input.expected_revision).toBe(revision);
        if(input.action==="enable")enabled=true;
        if(input.action==="set_default")defaultBot=botId;
        if(input.action==="set_handle"){
          expect(input.handle).toBe("script-reviewer");
          handle=input.handle;
        }
        if(input.action==="disable"){enabled=false;defaultBot=null;}
        if(input.action==="grant"||input.action==="revoke"){
          expect(input.member_id).toBe(guest.id);
          members=input.action==="grant"?[guest]:[];
        }
        if(input.action==="unlink")linked=false;
        revision=String(changes.length).repeat(64);
        if(input.action==="disable")return route.fulfill({status:503,json:{error:"移除结果待核对。"}});
        return reply({enabled,revision,default_bot_id:defaultBot});
      }
      if(input.method==="access_linear_list")return reply({configured:true,
        workspaces:linked?[{workspace_id:workspace,workspace_name:"内容工作区",user_name:"测试作者",
          installed,enabled,host_bound:enabled,revision,default_bot_id:defaultBot,members,handle}]:[],
        operations:[
          ...(installation.length?[{actor:"app",workspace_id:workspace,operation_key:installation[0],
            phase:installed?"completed":"prepared"}]:[]),
          ...(personal.length?[{actor:"user",workspace_id:personalCompleted?workspace:null,operation_key:personal[0],
            phase:personalCompleted?"completed":"prepared"}]:[]),
        ]});
      expect(input.method).toBe("access_linear_connect");
      expect(input.operation_key).toMatch(/^[a-f0-9]{32}$/);
      const keys=input.workspace_id?installation:personal;
      if(input.workspace_id)expect(input.workspace_id).toBe(workspace);
      keys.push(input.operation_key);
      if(!input.workspace_id&&keys.length===1)
        return route.fulfill({status:503,json:{error:"授权回执未送达。"}});
      return reply({phase:"prepared",operation_key:input.operation_key});
    });
    await connectSessionWorkspacePage(page,host);
    await page.locator(".external-bot-row").click();
    await page.getByRole("button",{name:"Bot 设置",exact:true}).click();
    await page.getByRole("button",{name:"连接器与访问",exact:true}).click();
    const linear=page.getByRole("region",{name:"Linear",exact:true});
    await linear.getByRole("button",{name:"连接 Linear",exact:true}).click();
    await expect(linear.getByRole("alert")).toHaveText("授权回执未送达。");
    await linear.getByRole("button",{name:"连接 Linear",exact:true}).click();
    await expect(linear.getByText("等待浏览器授权")).toBeVisible();
    expect(personal).toEqual([personal[0],personal[0]]);
    linked=true;
    personalCompleted=true;
    await linear.getByRole("button",{name:"刷新 Linear"}).click();
    await expect(linear.getByText("测试作者，等待管理员安装")).toBeVisible();
    await linear.getByRole("button",{name:"安装 Linear 应用到 内容工作区"}).click();
    await expect(linear.getByText("等待浏览器授权")).toBeVisible();
    await linear.getByRole("button",{name:"安装 Linear 应用到 内容工作区"}).click();
    expect(installation).toEqual([installation[0],installation[0]]);
    expect(installation[0]).not.toBe(personal[0]);
    installed=true;
    await linear.getByRole("button",{name:"刷新 Linear"}).click();
    await expect(linear.getByText("测试作者，应用已安装")).toBeVisible();
    await expect(linear.getByRole("button",{name:/安装 Linear 应用到/})).toHaveCount(0);
    await linear.getByRole("button",{name:"启用 Bot"}).click();
    await expect(linear.getByText("此 Bot 已启用")).toBeVisible();
    await linear.getByRole("button",{name:"设为默认 Bot"}).click();
    await expect(linear.getByText("此 Bot 接收我的默认请求")).toBeVisible();
    await linear.getByRole("button",{name:"设置提及名称"}).click();
    const handleField=linear.getByRole("textbox",{name:"Linear 提及名称"});
    await expect(handleField).toBeFocused();
    await handleField.press("Escape");
    await expect(linear.getByRole("button",{name:"设置提及名称"})).toBeFocused();
    await linear.getByRole("button",{name:"设置提及名称"}).click();
    await handleField.fill("Invalid");
    expect(await handleField.evaluate((field:HTMLInputElement)=>field.validity.patternMismatch)).toBe(true);
    await linear.getByRole("button",{name:"保存提及名称"}).click();
    expect(changes.map(row=>row.action)).toEqual(["enable","set_default"]);
    await handleField.fill("script-reviewer");
    await linear.getByRole("button",{name:"保存提及名称"}).click();
    await expect(linear.getByText("@Hetu script-reviewer",{exact:true})).toBeVisible();
    await expect(linear.getByText("bot:script-reviewer",{exact:true})).toBeVisible();
    await expect(linear.getByRole("heading",{name:"Linear"})).toBeFocused();
    await linear.getByRole("button",{name:"谁可以提问"}).click();
    const memberSettings=page.getByRole("region",{name:"内容工作区 的成员"});
    await memberSettings.getByRole("searchbox",{name:"搜索成员"}).fill("访客");
    await memberSettings.getByRole("button",{name:"搜索",exact:true}).click();
    await memberSettings.getByRole("button",{name:"允许 访客甲 提问"}).click();
    await expect(memberSettings.getByText("已获准")).toBeVisible();
    await memberSettings.getByRole("button",{name:"撤回 访客甲 的访问权限"}).click();
    await expect(memberSettings.getByRole("button",{name:"允许 访客甲 提问"})).toBeEnabled();
    const remove=linear.getByRole("button",{name:"从 内容工作区 移除此 Bot"});
    await remove.click();
    const cancel=linear.getByRole("button",{name:"取消",exact:true});
    await expect(cancel).toBeFocused();
    await cancel.click();
    await expect(remove).toBeFocused();
    await remove.click();
    await linear.getByRole("button",{name:"确认移除"}).click();
    await expect(linear.getByRole("alert")).toHaveText("移除结果待核对。");
    await linear.getByRole("button",{name:"核对原设置"}).click();
    await expect(linear.getByRole("heading",{name:"Linear"})).toBeFocused();
    await expect(linear.getByRole("button",{name:"启用 Bot"})).toBeEnabled();
    await linear.getByRole("button",{name:"解除 内容工作区 的关联"}).click();
    await expect(cancel).toBeFocused();
    await linear.getByRole("button",{name:"确认解除关联"}).click();
    await expect(linear.getByRole("button",{name:"连接 Linear",exact:true})).toBeEnabled();
    expect(changes.map(row=>row.action)).toEqual(["enable","set_default","set_handle","grant","revoke","disable","disable","unlink"]);
    expect(changes[5]).toEqual(changes[6]);
    expect((await host.wire()).filter(entry=>entry.method==="turn/start")).toHaveLength(0);
  } finally {await page.close();await host.close();}
});
