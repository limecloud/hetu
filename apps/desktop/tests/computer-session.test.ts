import {test} from "node:test";
import assert from "node:assert/strict";
import {mkdtemp,writeFile,rm} from "node:fs/promises";
import {spawnSync} from "node:child_process";
import path from "node:path";
import os from "node:os";

test("Mac锁屏探测区分真实系统标志、缺失会话和无效值",{skip:process.platform!=="darwin",timeout:30000},async()=>{
 const directory=await mkdtemp(path.join(os.tmpdir(),"hetu-computer-session-"));
 try{
  const source=path.join(directory,"check.swift"),binary=path.join(directory,"check");
  await writeFile(source,`import Foundation
@main struct Check {
 static func main() {
  let cases: [([String: Any]?, Bool)] = [
   (nil, false), ([:], false), (["CGSSessionScreenIsLocked": NSNumber(value: true)], true),
   (["CGSSessionScreenIsLocked": NSNumber(value: false)], false),
   (["CGSSessionScreenIsLocked": 1], true), (["CGSSessionScreenIsLocked": 0], false),
   (["CGSSessionScreenIsLocked": "true"], false), (["CGSSessionScreenIsLocked": NSNull()], false),
   (["kCGSessionLoginDoneKey": true], false)
  ]
  for (value, expected) in cases { precondition(ComputerSession.isLocked(session: value) == expected) }
  print("9 lock-state cases passed")
 }
}
`);
  const native=path.resolve(import.meta.dirname,"../native/computer-session.swift");
  const build=spawnSync("xcrun",["swiftc","-parse-as-library",native,source,"-o",binary],{encoding:"utf8",timeout:25000});
  assert.equal(build.status,0,build.stderr);
  const result=spawnSync(binary,[],{encoding:"utf8",timeout:5000});assert.equal(result.status,0,result.stderr);assert.equal(result.stdout.trim(),"9 lock-state cases passed");
 }finally{await rm(directory,{recursive:true,force:true});}
});
