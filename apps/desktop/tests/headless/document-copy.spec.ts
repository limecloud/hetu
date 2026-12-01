import {test,expect} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";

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
