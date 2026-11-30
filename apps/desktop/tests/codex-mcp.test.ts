import test from "node:test";
import assert from "node:assert/strict";
import {readCodexMcp,mcpWebUrl} from "../src/main/agent/codex-mcp.ts";

const servers={local:{command:"private-command",env:{KEY:"private-value"}},hetu:{command:"injected"},project:{url:"https://private.invalid"},profile:{command:"profile-command"}};
const config={config:{mcp_servers:servers},layers:[{name:{type:"user",file:"/codex/config.toml"},version:"user-version",config:{mcp_servers:{local:servers.local,hetu:servers.hetu,profile:servers.profile}}},{name:{type:"sessionFlags"},version:"session",config:{mcp_servers:{hetu:servers.hetu}}},{name:{type:"project"},version:"project",config:{mcp_servers:{project:servers.project}}},{name:{type:"user",file:"/codex/config.toml",profile:"selected"},version:"profile",config:{mcp_servers:{profile:servers.profile}}}]};
const scope={cwd:"/sandbox",home:"/codex",thread:"original",check:()=>{}};

test("Bot专属工具标记独立来源，不取得用户全局配置启停权",async()=>{
 const result=await readCodexMcp(async method=>method==="config/read"?{config:{mcp_servers:{}},layers:[]}:{data:[{name:"owned",runtimeStatus:"connected",tools:{one:{}}}],nextCursor:null},{...scope,owned:new Set(["owned"])});
 assert.equal(result.servers[0].source,"bot");assert.equal(result.servers[0].can_toggle,false);assert.equal(result.owners.size,0);assert.equal(result.servers[0].tool_count,1);
});

test("MCP按确切环境分页，配置归属仅允许未覆盖的用户声明且投影不泄漏私密配置",async()=>{
 const calls:any[]=[],entries=[{name:"local",authStatus:"unsupported",runtimeStatus:"connected",tools:{one:{inputSchema:{private:"schema-secret"}}}},{name:"shared",environmentId:"first",authStatus:"notLoggedIn",runtimeStatus:"authenticationRequired",tools:{}},{name:"shared",environmentId:"second",authStatus:"oAuth",runtimeStatus:"connected",tools:{}}];
 const inventory=await readCodexMcp(async(method,params:any)=>{calls.push({method,params});return method==="config/read"?config:{data:[entries[Number(params.cursor??0)]],nextCursor:Number(params.cursor??0)<2?String(Number(params.cursor??0)+1):null};},scope);
 assert.deepEqual(inventory.servers.filter(row=>row.name==="shared").map(row=>[row.environment_id,row.status]),[["first","needs-auth"],["second","connected"]]);
 assert.deepEqual(inventory.servers.filter(row=>row.can_toggle).map(row=>row.name),["local"]);assert.equal(inventory.servers[0].tool_count,1);
 assert.equal(inventory.servers.find(row=>row.name==="hetu")?.source,"session");assert.equal(inventory.servers.find(row=>row.name==="project")?.source,"project");
 assert.equal(calls.filter(row=>row.method==="mcpServerStatus/list").length,3);assert(calls.slice(1).every(row=>row.params.threadId==="original"&&row.params.detail==="toolsAndAuthOnly"));
 assert.doesNotMatch(JSON.stringify(inventory.servers),/private-|schema-secret|inputSchema|"env"|command|https/);
});
test("MCP循环、未结束和重复注册均拒绝不完整列表",async()=>{
 for(const variant of ["cycle","overflow","duplicate"]){let page=0;
  await assert.rejects(readCodexMcp(async method=>method==="config/read"?config:{data:variant==="duplicate"?[{name:"same",tools:{}},{name:"same",tools:{}}]:[],nextCursor:variant==="cycle"?"same":variant==="overflow"?String(++page):null},scope),/重复|分页/);
 }
});
test("停止会话只读取配置，不探测服务器或恢复线程；错误用户文件不获得启停能力",async()=>{
 const calls:string[]=[],wrong=structuredClone(config);wrong.layers[0].name.file="/other/config.toml";
 const result=await readCodexMcp(async method=>{calls.push(method);return wrong;},{...scope,thread:undefined});
 assert.deepEqual(calls,["config/read"]);assert(result.servers.every(row=>row.status==="not-started"&&!row.can_sign_in&&!row.can_reconnect&&!row.can_toggle));
});
test("OAuth页面仅接收有界且不含URL凭据的HTTP地址",()=>{
 assert.equal(mcpWebUrl("https://login.invalid/?state=kept-only-in-memory"),"https://login.invalid/?state=kept-only-in-memory");
 for(const input of ["javascript:alert(1)","file:///secret","https://user:password@login.invalid/","https://login.invalid/"+"x".repeat(8192),null])assert.equal(mcpWebUrl(input),undefined);
});

test("原生重载后的notStarted保持未启动，不冒充连接中或制造后台轮询",async()=>{
 const inventory=await readCodexMcp(async method=>method==="config/read"?config:{data:[{name:"local",runtimeStatus:"notStarted",authStatus:"unsupported",tools:{}}],nextCursor:null},scope);
 assert.equal(inventory.servers[0].status,"not-started");assert.equal(inventory.servers[0].tool_count,null);
});
