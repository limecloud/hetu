import {expect,test} from "@playwright/test";
import {acp} from "../fixtures/external-protocol-fixture.ts";
import {connectSessionWorkspacePage,sessionWorkspaceHost} from "./session-workspace-host.ts";

test("ACP 子命令补全和手动输入按完整原名投递",async({page})=>{
 const fixture=acp
  .replace("if(v.method==='session/new'||v.method==='session/load')return",
   "if(v.method==='session/new')send({method:'session/update',params:{sessionId:'session-fixed',update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'memory',description:'查看记忆'},{name:'memory show',description:'显示记忆'}]}}});\n if(v.method==='session/new'||v.method==='session/load')return")
  .replace(/ if\(v\.method==='session\/prompt'\).*\n/,
   " if(v.method==='session/prompt')return send({id:v.id,result:{stopReason:'end_turn'}});\n");
 const host=await sessionWorkspaceHost({client:"gemini",surface:"gui",title:"Gemini"},false,false,"novel",fixture);
 try{
  await connectSessionWorkspacePage(page,host);
  const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
  const send=page.getByRole("button",{name:"发送",exact:true});
  await input.fill("/memory s");
  await expect(page.getByRole("option",{name:/^\/memory show/})).toBeVisible();
  await input.press("Tab");
  await expect(input).toHaveText("/memory show");
  await send.click();
  await expect(input).toHaveText("");
  await input.fill("/memory show");
  await input.press("Escape");
  await send.click();
  await expect(input).toHaveText("");
  const prompts=(await host.wire()).filter(row=>row.method==="session/prompt");
  expect(prompts.map(row=>row.params.prompt)).toEqual([
   [{type:"text",text:"/memory show"}],
   [{type:"text",text:"/memory show"}],
  ]);
 }finally{await page.close();await host.close();}
});
