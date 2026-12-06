import {selectReasoningEffort} from "../navigation.ts";
import {expect} from "./prompt.ts";
import {readFile} from "node:fs/promises";
import {launchBotModel} from "./bot-model.ts";

export async function openCodexConversation(output:string){
 const r=await launchBotModel(output),create=r.page.getByRole("dialog",{name:"创建会话",exact:true});
 await create.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
 await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"Codex",exact:true}).click();
 await create.getByRole("option",{name:"gpt-6.1-sol",exact:true}).click();await selectReasoningEffort(create,"XHigh");
 await create.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(create).toHaveCount(0);
 const get=()=>r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);
 await expect.poll(async()=>(await get()).state).toBe("ready");
 const wire=async()=>(await readFile(r.modelWire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));
 return {...r,get,wire,input:r.page.getByRole("textbox",{name:"发送给 Agent",exact:true})};
}
