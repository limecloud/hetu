import {test,expect} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";

test("共享文稿搜索保留命中列表、定位与原文稿",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  try{
    const made=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"搜索正文",source_format:"markdown",content:"灯塔照亮海港。\n\n灯塔下的来信。\n\n远方仍有灯塔。",operation_key:"shared-search-results"});
    expect(made.status).toBe("succeeded");await connectSessionWorkspacePage(page,host);
    await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),made.data.document.document_id);
    await expect(page.getByRole("textbox",{name:"文稿编辑",exact:true})).toContainText("灯塔照亮海港");
    await page.locator(".agent-document-host").getByRole("button",{name:"搜索正文",exact:true}).click();
    const panel=page.getByRole("region",{name:"正文查找",exact:true});await panel.getByRole("textbox",{name:"搜索正文内容",exact:true}).fill("灯塔");
    const matches=panel.getByRole("navigation",{name:"当前稿件命中",exact:true});await expect(matches.getByRole("button")).toHaveCount(3);
    await matches.getByRole("button",{name:"定位第 3 处",exact:true}).click();await expect(panel).toContainText("3 / 3 处");
    await page.setViewportSize({width:600,height:900});
    const navigation=page.getByRole("complementary",{name:"会话导航",exact:true});
    await navigation.getByRole("button",{name:"折叠左侧栏",exact:true}).click();
    await page.keyboard.press("ControlOrMeta+f");await expect(navigation).toBeHidden();
    await matches.getByRole("button",{name:"定位第 2 处",exact:true}).click();await expect(panel).toContainText("2 / 3 处");
    await expect(page.locator(".manuscript-paper .manuscript-search")).toHaveCount(0);
    expect((await host.read("hetu.documents.get",{document_id:made.data.document.document_id})).data.revision.revision_id).toBe(made.data.revision.revision_id);
  }finally{await page.close();await host.close();}
});

test("跨文稿搜索先核对固定修订，过期拒绝后重新查询并定位原文",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  try{
    const made=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"第二章 搜索定位",source_format:"markdown",content:"灯塔在旧修订。",operation_key:"cross-search"});
    await connectSessionWorkspacePage(page,host);await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),host.documents[0].document_id);
    await page.locator(".agent-document-host").getByRole("button",{name:"搜索正文",exact:true}).click();
    const panel=page.getByRole("region",{name:"正文查找",exact:true});await panel.getByRole("textbox",{name:"搜索正文内容",exact:true}).fill("灯塔");
    await panel.locator("details.search-filter summary").click();await panel.getByRole("menuitemradio",{name:"本作品已保存正文",exact:true}).click();
    const results=panel.getByRole("region",{name:"作品正文查询结果",exact:true});await expect(results).toContainText("已读取 2/2 篇");
    const saved=await host.read("hetu.documents.save",{document_id:made.data.document.document_id,base_revision_id:made.data.revision.revision_id,source_format:"markdown",content:"灯塔在核验后的新修订。",operation_key:"cross-search-new"});expect(saved.status).toBe("succeeded");
    await results.getByRole("button").filter({hasText:"第二章 搜索定位"}).click();await expect(panel.getByRole("alert")).toContainText("搜索命中的修订已有变化");
    await results.getByRole("button",{name:"重新查询",exact:true}).click();await expect(results).toContainText("已读取 2/2 篇");
    await results.getByRole("button").filter({hasText:"第二章 搜索定位"}).click();
    await expect(page.locator(".manuscript-title h1").filter({visible:true})).toHaveText("第二章 搜索定位");await expect(page.locator(".reader:visible")).toContainText("灯塔在核验后的新修订。");
    expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  }finally{await page.close();await host.close();}
});

test("已打开当前稿保留旧文，显式刷新后同步标签修订并消除更新提示",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  try{
    const source=host.documents[0],before=(await host.read("hetu.documents.get",{document_id:source.document_id})).data;
    await connectSessionWorkspacePage(page,host);await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),source.document_id);
    const editor=page.getByRole("textbox",{name:"文稿编辑",exact:true});await expect(editor).toContainText(before.content);
    const saved=await host.read("hetu.documents.save",{document_id:source.document_id,base_revision_id:before.revision.revision_id,source_format:"markdown",content:"显式刷新读取的新修订正文。",operation_key:"current-refresh-head"});expect(saved.status).toBe("succeeded");
    await page.evaluate(work_ref=>window.dispatchEvent(new CustomEvent("hetu:work-changed",{detail:{work_ref}})),host.work);
    const notice=page.locator(".agent-content-revision");await expect(notice).toContainText("当前稿有新修订");await expect(editor).toContainText(before.content);
    await notice.getByRole("button",{name:"查看当前修订",exact:true}).click();await expect(editor).toContainText("显式刷新读取的新修订正文。");await expect(notice).toHaveCount(0);
    expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  }finally{await page.close();await host.close();}
});

test("分集正文读取和刷新同步修订，目录集数与同名分集入口保持",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost(undefined,false,false,"drama");
  try{
    const ids:string[]=[];
    for(const [index,title] of ["归航","归航","第三集"].entries()){
      const project=(await host.read("hetu.drama.projects.get",{project_id:host.work.object_id})).data;
      const made=await host.read("hetu.drama.episodes.create",{project_ref:{project_id:project.project.project_id,revision:project.project.revision,sha256:project.sha256},title,language_tag:"zh-CN",operation_key:"stable-episode-"+index});expect(made.status).toBe("succeeded");ids.push(made.data.document.document_id);
    }
    await connectSessionWorkspacePage(page,host);await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),ids[0]);
    const directory=page.getByRole("complementary",{name:"作品目录",exact:true});await expect(directory.locator(".agent-content-entry")).toHaveText(["第1集 归航","第2集 归航","第三集"]);
    await directory.getByRole("button",{name:"第2集 归航",exact:true}).click();await expect(page.getByRole("region",{name:"作品内容预览",exact:true})).toHaveAttribute("aria-busy","false");
    await expect(page.locator(".manuscript-title h1").filter({visible:true})).toHaveText("归航");await directory.getByRole("button",{name:"刷新作品目录",exact:true}).click();await expect(directory.locator("nav")).toHaveAttribute("aria-busy","false");
    await expect(directory.locator(".agent-content-entry")).toHaveText(["第1集 归航","第2集 归航","第三集"]);expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  }finally{await page.close();await host.close();}
});

test("目录修订迟到时普通打开读取当前稿，固定原线程与新修订保存",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  try{
    await connectSessionWorkspacePage(page,host);
    const source=host.documents[0],before=(await host.read("hetu.documents.get",{document_id:source.document_id})).data;
    const saved=await host.read("hetu.documents.save",{document_id:source.document_id,base_revision_id:before.revision.revision_id,source_format:"markdown",content:"已推进的新修订，旧目录仅负责定位。",operation_key:"stale-directory-head"});
    expect(saved.status).toBe("succeeded");
    const directory=page.getByRole("complementary",{name:"作品目录",exact:true});
    await page.getByRole("button",{name:"显示当前作品",exact:true}).click();
    await directory.getByRole("button",{name:source.title,exact:true}).click();
    const editor=page.getByRole("textbox",{name:"文稿编辑",exact:true});await expect(editor).toContainText("已推进的新修订，旧目录仅负责定位。");
    await editor.press("ControlOrMeta+End");await editor.pressSequentially("继续保存当前稿。");
    await page.locator(".agent-document-actions").getByRole("button",{name:"保存修订",exact:true}).click();
    await expect.poll(async()=>(await host.read("hetu.documents.get",{document_id:source.document_id})).data.content).toContain("继续保存当前稿。");
    expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  }finally{await page.close();await host.close();}
});

test("文稿标签快捷键关闭后，相邻标签接回键盘焦点",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  try{
    const made=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"第二章 焦点恢复",source_format:"markdown",content:"原文稿保持。",operation_key:"close-tab-focus"});
    expect(made.status).toBe("succeeded");await connectSessionWorkspacePage(page,host);
    await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),host.documents[0].document_id);
    const directory=page.getByRole("complementary",{name:"作品目录",exact:true});
    await directory.getByRole("button",{name:host.documents[0].title,exact:true}).dblclick();
    await directory.getByRole("button",{name:"第二章 焦点恢复",exact:true}).dblclick();
    await expect(page.getByRole("region",{name:"作品内容预览",exact:true})).toHaveAttribute("aria-busy","false");
    await expect(page.getByRole("textbox",{name:"文稿编辑",exact:true})).toContainText("原文稿保持。");
    const tab=page.getByRole("tab",{name:"第二章 焦点恢复",exact:true});await tab.focus();await expect(tab).toBeFocused();await tab.press(process.platform==="darwin"?"Meta+w":"Control+w");
    await expect(tab).toHaveCount(0);await expect(page.getByRole("tab",{name:host.documents[0].title,exact:true})).toBeFocused();
    await directory.getByRole("searchbox",{name:"查找作品内容",exact:true}).fill("不存在");
    await directory.getByRole("button",{name:"定位当前预览",exact:true}).click();
    await expect(directory.getByRole("button",{name:host.documents[0].title,exact:true})).toBeFocused();
    const row=directory.getByRole("button",{name:host.documents[0].title,exact:true}),group=directory.locator(".agent-content-group").first();
    await row.press("ArrowLeft");await expect(group).toBeFocused();await group.press("ArrowLeft");await expect(group).toHaveAttribute("aria-expanded","false");
    await page.setViewportSize({width:760,height:900});await group.press("Escape");await expect(page.getByRole("complementary",{name:"会话导航",exact:true})).toBeHidden();
    expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  }finally{await page.close();await host.close();}
});

test("重载后先恢复持久阅读选择，再打开当前作品首稿",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  try{
    const made=await host.read("hetu.documents.create",{kind:"novel_chapter",title:"第二章 持久阅读",source_format:"markdown",content:"重新打开仍阅读这一章。",operation_key:"persisted-reading"});
    expect(made.status).toBe("succeeded");const id=made.data.document.document_id;
    await connectSessionWorkspacePage(page,host);
    await page.evaluate(({work,id})=>window.hetuDesktop.readingState("save",{work_ref:work,patch:{selected_document_id:id}}),{work:host.work,id});
    await page.reload();await page.evaluate(()=>(window as any).sessionFixture.openDocument());
    await expect(page.locator(".manuscript-title h1").filter({visible:true})).toHaveText("第二章 持久阅读");
    await expect(page.getByRole("textbox",{name:"文稿编辑",exact:true})).toContainText("重新打开仍阅读这一章。");
  }finally{await page.close();await host.close();}
});

test("首稿在完整目录回包前可编辑，目录失败与重试保留原输入",async({page})=>{
  test.setTimeout(60000);const host=await sessionWorkspaceHost();
  let release:()=>void=()=>{},held=false;
  try{
    await page.route("**/rpc",async route=>{
      const input=route.request().postDataJSON();
      if(input.method==="read"&&input.args[0]==="hetu.documents.list"&&!held){
        held=true;await new Promise<void>(resolve=>{release=resolve;});
        await route.fulfill({json:{error:"完整目录暂不可读。"}});return;
      }
      await route.continue();
    });
    await connectSessionWorkspacePage(page,host);
    await page.evaluate(()=>(window as any).sessionFixture.openDocument());
    const editor=page.getByRole("textbox",{name:"文稿编辑",exact:true});await expect(editor).toBeVisible();expect(held).toBe(true);
    const directory=page.getByRole("complementary",{name:"作品目录",exact:true});await expect(directory.locator("nav")).toHaveAttribute("aria-busy","true");
    await editor.press("ControlOrMeta+End");await editor.pressSequentially("目录迟到仍保留的新输入🌿");release();
    await expect(directory.getByRole("alert")).toContainText("完整目录暂不可读");await expect(editor).toContainText("目录迟到仍保留的新输入🌿");
    await directory.getByRole("button",{name:"重新读取目录",exact:true}).click();await expect(directory.locator("nav")).toHaveAttribute("aria-busy","false");
    await expect(directory.locator(".agent-content-entry")).toHaveCount(1);await expect(editor).toContainText("目录迟到仍保留的新输入🌿");
    expect((await host.read("hetu.documents.get",{document_id:host.documents[0].document_id})).data.content).not.toContain("目录迟到仍保留的新输入🌿");
  }finally{release();await page.close();await host.close();}
});

test("目录仍返回原快照时，复制打开确切副本并只保存副本",async({page})=>{
  test.setTimeout(60000);
  const host=await sessionWorkspaceHost();
  try{
    const source=host.documents[0],original=(await host.read("hetu.documents.get",{document_id:source.document_id})).data;
    await connectSessionWorkspacePage(page,host);
    await page.evaluate(id=>(window as any).sessionFixture.openDocument(id),source.document_id);
    const editor=page.getByRole("textbox",{name:"文稿编辑",exact:true});await expect(editor).toBeVisible();
    await page.route("**/rpc",async route=>{
      const input=route.request().postDataJSON();
      if(input.method==="read"&&input.args[0]==="hetu.documents.list"){
        await route.fulfill({json:{value:{status:"succeeded",data:{documents:host.documents,next_cursor:null}}}});return;
      }
      await route.continue();
    });
    const menu=page.locator("details").filter({has:page.locator('summary[aria-label="文稿操作"]')});
    await menu.locator("summary").click();await menu.getByRole("button",{name:"复制文稿",exact:true}).click();
    await expect(page.locator(".manuscript-title h1").filter({visible:true})).toHaveText(source.title+" 副本");
    await editor.press("ControlOrMeta+End");await editor.press("End");await editor.pressSequentially("只保存副本的新输入🌿");
    await page.locator(".agent-document-actions").getByRole("button",{name:"保存修订",exact:true}).click();
    const list=(await host.read("hetu.documents.list",{work_ref:host.work})).data.documents;
    expect(list).toHaveLength(2);const copy=list.find((item:any)=>item.document_id!==source.document_id);
    await expect.poll(async()=>(await host.read("hetu.documents.get",{document_id:copy.document_id})).data.content).toContain("只保存副本的新输入🌿");
    expect((await host.read("hetu.documents.get",{document_id:source.document_id})).data.revision.sha256).toBe(original.revision.sha256);
    expect((await host.sessions.get(host.work)).snapshot().terminal_connected).toBe(true);
  }finally{await page.close();await host.close();}
});
