import {test,expect} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";

test("历史打开拒绝保持原窗格，重试成功后焦点交给确切新输入",async({page})=>{
  test.setTimeout(120000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原会话"});
  try{
    await connectSessionWorkspacePage(page,host);
    await page.evaluate(async work=>{
      const created=await window.hetuDesktop.agentSession("new",{work_ref:work,launch:{client:"codex",surface:"gui",title:"待恢复历史",model:"gpt-6.1-sol"}});
      await window.hetuDesktop.agentSession("draft",{work_ref:work,session_id:created.session_id,generation:created.generation,surface:"gui",text:"目标历史的草稿"});
      await window.hetuDesktop.agentSession("stop",{work_ref:work,session_id:created.session_id});
      return created;
    },host.work);
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await input.fill("/resume 待恢复历史");await input.press("Enter");
    const history=page.getByRole("dialog",{name:"会话历史",exact:true}),search=history.getByRole("combobox",{name:"搜索会话历史",exact:true});
    await expect(history.getByRole("listbox")).toHaveAttribute("aria-busy","false");
    await expect(history.getByRole("listbox").getByRole("option")).toHaveCount(1);
    host.failSelect(true);await search.press("Enter");
    await expect(history.getByRole("alert")).toContainText("原会话选择失败");await expect(search).toBeFocused();
    await expect(page.getByRole("tab",{name:"原会话",exact:true})).toHaveAttribute("aria-selected","true");
    host.failSelect(false);await search.press("Enter");await expect(history).toHaveCount(0);
    await expect(input).toContainText("目标历史的草稿");await expect(input).toBeFocused();
    await expect(page.getByRole("tab",{name:"待恢复历史",exact:true})).toHaveAttribute("aria-selected","true");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{host.failSelect(false);host.failStart(false);await page.close();await host.close();}
});
