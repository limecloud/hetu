import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp, readFile, symlink, writeFile} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {AppServer} from "../src/main/rpc.ts";

async function fixture(mode: "graceful" | "rejected" | "failed" | "slow") {
  const directory = await mkdtemp(path.join(os.tmpdir(), "hetu-core-close-"));
  const node = path.join(directory, "node"), binary = path.join(directory, "core");
  const marker = path.join(directory, "closed");
  await symlink(process.execPath, node);
  await writeFile(binary, `#!${node}
const fs = require('node:fs'), readline = require('node:readline');
let finishing = false;
function finish() {
  if (finishing) return;
  finishing = true;
  setTimeout(() => { fs.writeFileSync(${JSON.stringify(marker)}, 'closed'); process.exit(0); }, ${mode === "slow" ? 2500 : 120});
}
process.on('SIGTERM', finish);
readline.createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'exit') return finish();
  if (message.id === undefined) return;
  const error = message.method === 'shutdown' && ${mode !== "graceful"};
  process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:message.id,...(error ? {error:{message:'isolated shutdown rejection'}} : {result:{}})})+'\\n');
});
`, {mode: 0o700});
  return {server: await AppServer.open(binary), marker};
}

for (const mode of ["graceful", "rejected", "failed"] as const) {
  test(`Core ${mode}关闭均等待实际子进程回收`, async () => {
    const {server, marker} = await fixture(mode);
    if (mode === "failed") server.fail();
    const closing = server.close();
    assert.equal(server.close(), closing);
    await closing;
    assert.equal(await readFile(marker, "utf8"), "closed");
    await server.close();
  });
}

test("Core终止未完成时拒绝退出，回收后可查询原关闭", async () => {
  const {server, marker} = await fixture("slow");
  await assert.rejects(server.close(), /Core进程尚未回收/);
  await delay(1600);
  await server.close();
  assert.equal(await readFile(marker, "utf8"), "closed");
});

test("Bot目录使用原环境的短期只读Core，慢读取不阻塞设置且进程按原协议回收",async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-core-resource-lane-")),node=path.join(directory,"node"),binary=path.join(directory,"core"),marker=path.join(directory,"reader.json");
 await symlink(process.execPath,node);
 await writeFile(binary,`#!${node}
const readline=require('node:readline'),fs=require('node:fs');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line);if(m.method==='exit')process.exit(0);if(m.id===undefined)return;
 const send=()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:m.id,result:{pid:process.pid,scope:process.env.HETU_TEST_RPC_RESOURCE_SCOPE}})+'\\n');
 if(m.params?.input?.method==='resources'){const marker=${JSON.stringify(marker)};fs.writeFileSync(marker+'.'+process.pid+'.tmp',JSON.stringify(process.pid));fs.renameSync(marker+'.'+process.pid+'.tmp',marker);setTimeout(send,m.params.input.bot_id==='long'?10000:100);}else send();
});
`,{mode:0o700});
 const previous=process.env.HETU_TEST_RPC_RESOURCE_SCOPE;process.env.HETU_TEST_RPC_RESOURCE_SCOPE="original-isolation";
 let server:AppServer;
 try{server=await AppServer.open(binary);}finally{if(previous===undefined)delete process.env.HETU_TEST_RPC_RESOURCE_SCOPE;else process.env.HETU_TEST_RPC_RESOURCE_SCOPE=previous;}
 try{
  await assert.rejects(()=>server.botResources({method:"update"}),/只接受/);
  const parent=await server.request("local_settings/host",{method:"get"}),pending=server.botResources({method:"resources",bot_id:"original",kind:"skills"});
  assert.equal((await server.request("local_settings/host",{method:"get"})).pid,parent.pid);
  const catalog=await pending;assert.notEqual(catalog.pid,parent.pid);assert.equal(catalog.scope,"original-isolation");assert.throws(()=>process.kill(catalog.pid,0),{code:"ESRCH"});
  const interrupted=assert.rejects(server.botResources({method:"resources",bot_id:"long",kind:"skills"}),/Core/);
  let reader=catalog.pid;for(let attempt=0;attempt<100&&reader===catalog.pid;attempt++){await delay(10);reader=JSON.parse(await readFile(marker,"utf8"));}assert.notEqual(reader,catalog.pid);
  await server.close();await interrupted;assert.throws(()=>process.kill(reader,0),{code:"ESRCH"});
 }finally{await server.close();}
});
