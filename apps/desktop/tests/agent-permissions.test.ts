import test from "node:test";
import assert from "node:assert/strict";
import {mkdir,mkdtemp,writeFile} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {botPermissionModes,externalPermissionArgs,validateBotPermission,type AgentPermissionMode} from "../src/shared/agent-permissions.ts";
import {CodexBotPermissions} from "../src/main/agent/codex-permissions.ts";
import {prepareExternalLaunch} from "../src/main/agent/external-ai-launch.ts";
import {validBotContext} from "../src/main/agent/bot-context.ts";
import {validateLaunchChoices} from "../src/shared/agent-model.ts";

test("Bot权限按实际引擎支持选择；非法模式和越权字段不进入启动",()=>{
  assert.deepEqual(botPermissionModes("codex"),["ask","auto","full-access"]);
  assert.deepEqual(botPermissionModes("claude-code"),["ask","accept-edits","auto","full-access"]);
  assert.deepEqual(botPermissionModes("opencode"),[]);
  for(const [client,mode] of [["codex","accept-edits"],["opencode","full-access"],["codex","never"]])assert.throws(()=>validateBotPermission(client,mode),/启动适配/);
  const context={bot_ref:{bot_id:"bot_00000000-0000-4000-8000-000000000001",revision:1,sha256:"a".repeat(64)},name:"权限助手",purpose:"核对固定权限。"};
  assert(validBotContext(context));assert(validBotContext({...context,permission_mode:"ask"}));assert(!validBotContext({...context,permission_mode:"never"}));assert(!validBotContext({...context,sandbox:"danger-full-access"}));
  assert.throws(()=>validateLaunchChoices({client:"opencode",surface:"gui",bot_context:{...context,permission_mode:"auto"}}),/启动适配/);
});

test("固定Codex策略必须由原生回包确认；TUI不能扩大审批、沙箱或全局配置",()=>{
  for(const mode of ["ask","auto","full-access"] as AgentPermissionMode[]){
    const policy=new CodexBotPermissions(()=>mode),expected=policy.thread(),sandbox={type:mode==="ask"?"readOnly":mode==="auto"?"workspaceWrite":"dangerFullAccess",...(mode==="auto"?{writableRoots:["/fixed"],networkAccess:false,excludeTmpdirEnvVar:true,excludeSlashTmp:true}:{})};
    assert.throws(()=>policy.turn(),/尚未核对/);
    assert.throws(()=>policy.observe({}),/未确认/);
    assert.throws(()=>policy.observe({...expected,approvalsReviewer:"unknown",sandbox}),/未确认/);
    policy.observe({...expected,sandbox});
    for(const method of ["thread/start","thread/resume","thread/fork"]){
      const message={method,params:{cwd:"/outside",permissions:"full",sandbox:"danger-full-access",approvalPolicy:"never",approvalsReviewer:"user"}};
      policy.enforce(message,"/fixed");assert.deepEqual(message.params,{cwd:"/fixed",...expected});
    }
    for(const method of ["turn/start","thread/settings/update"]){
      const message={method,params:{threadId:"original",cwd:"/outside",permissions:"full",sandboxPolicy:{type:"dangerFullAccess"},approvalPolicy:"never",approvalsReviewer:"user"}};
      policy.enforce(message,"/fixed");assert.deepEqual(message.params,{threadId:"original",cwd:"/fixed",...policy.turn()});assert.deepEqual(message.params.sandboxPolicy,sandbox);
    }
    for(const method of ["config/value/write","config/batchWrite"])assert.throws(()=>policy.enforce({method,params:{}} ,"/fixed"),/固定配置/);
    assert.throws(()=>policy.observe({...expected,sandbox:{type:"externalSandbox"}}),/未确认/);assert.throws(()=>policy.turn(),/尚未核对/);
  }
});

test("缺省旧Bot沿原启动合同；Claude和Codex原生参数使用同一权限目录",{skip:process.platform==="win32"},async()=>{
  const legacy=new CodexBotPermissions(()=>undefined);assert.deepEqual(legacy.thread(),{approvalPolicy:"on-request",sandbox:"workspace-write"});assert.deepEqual(legacy.turn(),{});
  assert.deepEqual(externalPermissionArgs("codex","ask"),["-a","on-request","-s","read-only","-c",'approvals_reviewer="user"']);
  const folder=await mkdtemp(path.join(os.tmpdir(),"hetu-bot-permission-args-"));
  const bot_id="bot_00000000-0000-4000-8000-000000000001";
  const profiles=path.join(folder,"bots","profiles");
  await mkdir(profiles,{recursive:true});
  await writeFile(path.join(profiles,bot_id+".json"),JSON.stringify({
    bot_id,revision:1,status:"active",work_ref:null,config:{execution:{provider_id:"claude-code"}},
  }));
  for(const mode of botPermissionModes("claude-code"))for(const surface of ["tui","structured"] as const){
    const launch=await prepareExternalLaunch({providerId:"claude-code",mode:surface,directory:path.join(folder,mode,surface),binding:{workspace:folder,accessDirectory:folder,title:"权限验收"},mcp:"/fixture/hetu-mcp",cli:"/fixture/hetu",binary:"/bin/sh",codexBinary:"/bin/sh",env:{PATH:"/usr/bin:/bin",CLAUDE_CONFIG_DIR:path.join(folder,"home")},botContext:{bot_ref:{bot_id,revision:1,sha256:"a".repeat(64)},name:"测试",purpose:"不发送模型。",permission_mode:mode}});
    const args=externalPermissionArgs("claude-code",mode);assert.equal(launch.args.filter(x=>x==="--permission-mode").length,1);assert.equal(launch.args[launch.args.indexOf("--permission-mode")+1],args[1]);assert(!launch.args.includes("--dangerously-skip-permissions"));
  }
});
