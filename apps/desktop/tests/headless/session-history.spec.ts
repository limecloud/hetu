import {test,expect} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";

test("历史选择已在另一窗格的原会话，关闭模态后聚焦确切目标窗格",async({page})=>{
  test.setTimeout(90000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原会话"});
  try{
    await connectSessionWorkspacePage(page,host);await page.setViewportSize({width:1600,height:900});
    const panes=page.locator(".execution-pane"),first=panes.first();await first.getByRole("textbox",{name:"发送给 Agent",exact:true}).fill("原窗格草稿");
    await first.getByRole("button",{name:"向右分屏",exact:true}).click();const second=panes.nth(1);
    await second.getByRole("option",{name:"新建聊天",exact:true}).click();const create=page.getByRole("dialog",{name:"创建会话",exact:true});
    await create.getByRole("button",{name:/^引擎(?: |$)/}).click();await create.getByRole("tab",{name:"Codex",exact:true}).click();await create.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(create).toHaveCount(0);
    const target=second.getByRole("textbox",{name:"发送给 Agent",exact:true});await target.fill("目标窗格草稿");
    const input=first.getByRole("textbox",{name:"发送给 Agent",exact:true});await input.fill("/resume");await input.press("Enter");
    const history=page.getByRole("dialog",{name:"会话历史",exact:true}),options=history.getByRole("listbox").getByRole("option");await expect(options).toHaveCount(2);
    await options.filter({hasNotText:"当前会话"}).click();await expect(history).toHaveCount(0);
    await expect(second).toHaveAttribute("data-active","true");await expect(target).toBeFocused();await expect(target).toHaveText("目标窗格草稿");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
});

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
