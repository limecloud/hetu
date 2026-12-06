import test from "node:test";
import assert from "node:assert/strict";
import {lookCommandAllowed} from "../src/main/agent/bot-look-policy.ts";
import {CodexBackgroundPolicy,LOOK_MCP} from "../src/main/agent/codex-background.ts";
import {botBackgroundDuration,validBotBackgroundRun} from "../src/shared/bot-background.ts";

test("巡视允许真实文件和git/gh读取，拒绝写入、Shell扩展与非GitHub网络入口",()=>{
 const reads=["git status","git log --oneline -10","git show HEAD","git diff --stat","git branch -a","git rev-parse HEAD","git ls-files",
  "gh pr view 12 --repo owner/repo","gh issue list -R github.com/owner/repo","gh run view 1 --log","gh pr checks 12 2>&1",
  "git status && gh pr list --repo 'owner/repo'","/bin/zsh -lc 'git status'","cat 'notes/作者意见.md'",'cat "public-read-only.txt"','/bin/zsh -lc \'cat "public-read-only.txt"\'','cat "notes/作者 意见;继续.md"',"rg '未解决问题' docs","head -30 README.md","ls -la"];
 for(const command of reads)assert(lookCommandAllowed(command,"darwin"),command);
 const writes=["git add .","git commit -m x","git reset --hard","git branch topic","git branch -D topic","git -c alias.x=bad status","git diff --output=changed",
  "git show --ext-diff","git log --exec=bad","gh api -XPOST /repos/a/b","gh pr view 1 --web","gh issue view 1 -w","gh pr list --repo evil.test/a/b",
  "gh pr view https://evil.test/o/r/pull/1","gh pr list -Rowner/repo","gh pr list --field=a=b","gh pr view 1 -ifx","cat file > out","git status | cat","git status && touch out",
  "git status\ntouch out","git status &","$(git status)","git status;","'git status'","./git status","GIT_CONFIG_COUNT=1 git status","python -c 'print(1)'",
  "rg --pre=touch data","rg --hostname-bin=bad data","cat .hetu/private.json","head /private/.ssh/id_rsa","cat /root/auth.json","cat .env.local","git show ':magic'",
  'cat "$(touch sentinel)"','cat "$HOME/.env"','cat "`touch sentinel`"','cat "auth.json"','cat "file"; touch sentinel','cat "file" > out','cat "unterminated',
  "git status\ufeff","git status\u2028","git status \u2014help","git status &&","git status || rm -rf tmp"];
 for(const command of writes)assert.equal(lookCommandAllowed(command,"darwin"),false,command);
 assert.equal(lookCommandAllowed(["git","status"]),false);
 assert(lookCommandAllowed("gh pr list --json number --json title","win32"));
 assert(lookCommandAllowed('cat "C:\\repo\\notes.md"',"win32"));
 for(const command of ["gh pr list --json number,title","gh pr view '12&whoami'","gh pr view 'a;b'","gh pr view '@args'","git show '@args'"]){
  // 引号内的@是普通参数；其他Windows重解析语法不能进入命令。
  if(command.includes("'@args'"))assert(lookCommandAllowed(command,"win32"));else assert.equal(lookCommandAllowed(command,"win32"),false,command);
 }
});

test("巡视只启用受管只读MCP和原生读取，原记忆整理仍无工具且期限独立",async()=>{
 const run={run_id:"botrun_11111111-1111-4111-8111-111111111111",kind:"look-around" as const};
 const mcp={command:"/fixed/hetu-mcp",args:["--client","codex","--read-only-bot","bot-fixed"],env:{HETU_LOCAL_SETTINGS_DIR:"/fixed/settings"}};
 const policy=new CodexBackgroundPolicy(()=>run,()=>"/fixed/cwd",()=>mcp);
 assert(validBotBackgroundRun(run));assert.equal(botBackgroundDuration(run),600_000);assert.equal(botBackgroundDuration({...run,kind:"memory-upkeep"}),120_000);
 await policy.prepare(async()=>({config:{mcp_servers:{inherited:{command:"never-used"}}},origins:{}}));
 const thread=policy.outgoing({method:"thread/start",params:{config:{"features.hooks":true}}});
 assert.equal(thread.params.sandbox,"read-only");assert.equal(thread.params.config["features.shell_tool"],true);assert.equal(thread.params.config["features.hooks"],false);assert.equal(thread.params.config["mcp_servers.inherited.enabled"],false);
 assert.deepEqual(thread.params.config[`mcp_servers.${LOOK_MCP}`],{...mcp,enabled:true,required:true,default_tools_approval_mode:"approve",startup_timeout_sec:45,tool_timeout_sec:60});
 assert.throws(()=>policy.outgoing({method:"turn/start",params:{}}),/尚未确认/);
 policy.observe({approvalPolicy:"on-request",approvalsReviewer:"user",sandbox:{type:"readOnly",networkAccess:false}});
 assert.equal(policy.outgoing({method:"turn/start",params:{}}).params.sandboxPolicy.type,"readOnly");
 for(const [command,decision] of [["git status","accept"],["git commit -m x","decline"],["gh pr view 1 --web","decline"]])assert.deepEqual(policy.reply({id:1,method:"item/commandExecution/requestApproval",params:{command}})?.result,{decision});
 assert.deepEqual(policy.reply({id:2,method:"item/fileChange/requestApproval"})?.result,{decision:"decline"});
 assert.equal(policy.reply({id:3,method:"item/tool/requestUserInput"})?.error?.code,-32000);
 for(const item of [{type:"commandExecution",command:"git status"},{type:"mcpToolCall",server:LOOK_MCP},{type:"agentMessage"}])assert.equal(policy.toolEvent({method:"item/started",params:{item}}),false);
 for(const item of [{type:"commandExecution",command:"git commit -m x"},{type:"mcpToolCall",server:"inherited"},{type:"fileChange"}])assert(policy.toolEvent({method:"item/started",params:{item}}));
 const missing=new CodexBackgroundPolicy(()=>run,()=>"/fixed");await assert.rejects(missing.prepare(async()=>({config:{},origins:{}})),/无法核对/);assert.throws(()=>missing.outgoing({method:"thread/start"}),/尚未核对/);
 await assert.rejects(policy.prepare(async()=>({config:{mcp_servers:{[LOOK_MCP]:{}}},origins:{}})),/无法核对/);assert.throws(()=>policy.outgoing({method:"thread/start"}),/尚未核对/);
});
