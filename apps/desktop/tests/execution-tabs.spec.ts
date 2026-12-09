import {expect} from "./fixtures/prompt.ts";
import {test,type Page,type Locator} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication} from "./navigation.ts";

const modifier=process.platform==="darwin"?"Meta":"Control";
const tab=(pane:Locator,id:string)=>pane.locator('.execution-tab[data-session-id="'+id+'"]');
const snapshot=(page:Page,id?:string)=>page.evaluate(session_id=>window.hetuDesktop.agentSession("get",{scope:"library",...(session_id?{session_id}:{})}),id);
const identity=(row:any)=>({session_id:row.session_id,thread_id:row.thread_id,generation:row.generation});
async function context(page:Page,row:Locator){
  await row.getByRole("tab").click({button:"right"});
  const menu=page.getByRole("menu",{name:"会话标签",exact:true});
  await expect(menu).toBeVisible();return menu;
}
async function headerMenu(page:Page,pane:Locator,action:string){
  await pane.getByRole("button",{name:"会话操作",exact:true}).click();
  await page.getByRole("menu",{name:"会话操作",exact:true}).getByRole("menuitem",{name:action,exact:true}).click();
}
async function dragTab(page:Page,source:Locator,target:Locator){
  const dataTransfer=await page.evaluateHandle(()=>new DataTransfer());
  try{await source.dispatchEvent("dragstart",{dataTransfer});await target.dispatchEvent("drop",{dataTransfer});}
  finally{await dataTransfer.dispose();}
}

test("标签固定、颜色、改名和批量关闭保留原会话与草稿，重载后恢复视图",async({},info)=>{
  test.setTimeout(150000);
  const r=await launchExecutionWorkspace({evidence:info.outputDir});
  const pane=r.page.locator(".execution-pane").first(),input=pane.locator(".agent-prompt-editor");
  try{
    await createExecutionChat(r.page,"kilo");const a=await snapshot(r.page);
    await input.fill("固定标签的未发送草稿 A");
    await createExecutionChat(r.page,"kilo");const b=await snapshot(r.page);
    await input.fill("普通标签的未发送草稿 B");
    await createExecutionChat(r.page,"kilo");const c=await snapshot(r.page);
    await input.fill("当前标签的未发送草稿 C");
    await (await context(r.page,tab(pane,a.session_id))).getByRole("menuitem",{name:"固定标签",exact:true}).click();
    await expect(tab(pane,a.session_id)).toHaveAttribute("data-pinned","true");
    await (await context(r.page,tab(pane,a.session_id))).getByRole("menuitemradio",{name:"蓝色",exact:true}).click();
    await expect(tab(pane,a.session_id).locator('[data-tab-color-dot]')).toHaveCSS("background-color","rgb(59, 130, 246)");
    await dragTab(r.page,tab(pane,c.session_id),tab(pane,b.session_id));await expect.poll(()=>pane.locator(".execution-tab").evaluateAll(rows=>rows.map(row=>(row as HTMLElement).dataset.sessionId))).toEqual([a.session_id,c.session_id,b.session_id]);
    await tab(pane,a.session_id).getByRole("tab").click({button:"middle"});await expect(tab(pane,a.session_id)).toHaveCount(1);
    await (await context(r.page,tab(pane,b.session_id))).getByRole("menuitem",{name:"重命名",exact:true}).click();
    const rename=pane.getByRole("textbox",{name:"会话名称",exact:true});await expect(rename).toBeFocused();await rename.fill("取消不改原名");await rename.press("Escape");
    await expect(tab(pane,b.session_id).getByRole("tab")).toBeFocused();expect((await snapshot(r.page,b.session_id)).title).toBe(b.title);
    await (await context(r.page,tab(pane,b.session_id))).getByRole("menuitem",{name:"重命名",exact:true}).click();await rename.fill("重命名后的原会话🌿");await rename.press("Enter");
    await expect(tab(pane,b.session_id).getByRole("tab")).toHaveText("重命名后的原会话🌿");await expect(tab(pane,b.session_id).getByRole("tab")).toBeFocused();
    expect((await snapshot(r.page,b.session_id)).original_title).toBe(b.title);await expect(input).toHavePromptText("当前标签的未发送草稿 C");
    await (await context(r.page,tab(pane,b.session_id))).getByRole("menuitem",{name:"清除自定义标题",exact:true}).click();await expect(tab(pane,b.session_id).getByRole("tab")).toHaveText(b.title);
    await tab(pane,c.session_id).getByRole("tab").dblclick();await expect(rename).toBeFocused();await rename.fill("双击原位修改🌿");await rename.press(modifier+"+w");await expect(rename).toHaveValue("双击原位修改🌿");await rename.click({button:"middle"});await expect(rename).toBeVisible();
    await r.application.evaluate(({ipcMain},id)=>{
      const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session"),gate={hold:true,release:undefined as (()=>void)|undefined};(globalThis as any).__tabRenameGate=gate;
      handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{const result=await original(event,method,input);if(method==="rename"&&input.session_id===id&&gate.hold)return new Promise(resolve=>{gate.release=()=>resolve(result);});return result;});
    },c.session_id);
    const documentIdentity=await r.page.evaluate(()=>performance.timeOrigin);
    await rename.press("Enter");await expect.poll(()=>r.application.evaluate(()=>typeof (globalThis as any).__tabRenameGate.release)).toBe("function");await expect(rename).toBeDisabled();expect((await snapshot(r.page,c.session_id)).title).toBe("双击原位修改🌿");
    if(process.platform==="darwin"){await input.focus();await input.press("Meta+r");await r.page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));expect(await r.page.evaluate(()=>performance.timeOrigin)).toBe(documentIdentity);await expect(rename).toBeDisabled();}
    await r.application.evaluate(()=>{const gate=(globalThis as any).__tabRenameGate;gate.hold=false;gate.release();});await expect(rename).toHaveCount(0);await expect(tab(pane,c.session_id).getByRole("tab")).toHaveText("双击原位修改🌿");await expect(tab(pane,c.session_id).getByRole("tab")).toBeFocused();
    if(process.platform==="darwin"){await input.focus();await input.press("Meta+r");await expect(rename).toBeFocused();await rename.fill("");await rename.press("Enter");await expect(tab(pane,c.session_id).getByRole("tab")).toHaveText(c.title);}
    for(const appearance of ["light","dark"] as const)for(const width of [1200,360]){
      const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});await r.page.setViewportSize({width,height:850});
      const menu=await context(r.page,tab(pane,a.session_id));await expect(menu.getByRole("menuitemradio")).toHaveCount(10);const bounds=await menu.boundingBox();expect(bounds!.x).toBeGreaterThanOrEqual(0);expect(bounds!.x+bounds!.width).toBeLessThanOrEqual(width);await r.page.screenshot({path:info.outputPath("tab-menu-"+appearance+"-"+width+".png")});await r.page.keyboard.press("Escape");
    }
    await r.page.setViewportSize({width:1200,height:850});
    for(const row of await pane.locator(".execution-tab").all()){const bounds=await row.boundingBox();expect(bounds!.width).toBeGreaterThanOrEqual(144);expect(bounds!.width).toBeLessThanOrEqual(300);}
    await expect(tab(pane,c.session_id).getByRole("button",{name:/^关闭标签 /})).toHaveCSS("opacity","1");
    await r.application.evaluate(({ipcMain},id)=>{
      const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");
      (globalThis as any).__tabCloseConnecting=false;
      handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{
        if(method==="select"&&input.session_id===id&&!(globalThis as any).__tabCloseConnecting){(globalThis as any).__tabCloseConnecting=true;await new Promise<void>(resolve=>{(globalThis as any).__tabCloseRelease=resolve;});}
        return original(event,method,input);
      });
    },b.session_id);
    await (await context(r.page,tab(pane,b.session_id))).getByRole("menuitem",{name:"关闭其他标签",exact:true}).click(); await r.page.getByRole("dialog",{name:"关闭其他标签？",exact:true}).getByRole("button",{name:"关闭标签",exact:true}).click();
    await expect.poll(()=>r.application.evaluate(()=>(globalThis as any).__tabCloseConnecting)).toBe(true);
    await expect(tab(pane,b.session_id).getByRole("tab")).toBeDisabled();await r.application.evaluate(()=>(globalThis as any).__tabCloseRelease());
    await expect(pane.locator(".execution-tab")).toHaveCount(2);await expect(input).toHavePromptText("普通标签的未发送草稿 B");
    await r.page.evaluate(async()=>{for(let frame=0;frame<8;frame++)await new Promise<void>(resolve=>requestAnimationFrame(()=>resolve()));});
    await expect(tab(pane,b.session_id).getByRole("tab")).toBeFocused();
    expect((await snapshot(r.page,c.session_id)).draft).toBe("当前标签的未发送草稿 C");
    await input.focus();await input.press(modifier+"+w");await expect(pane.locator(".execution-tab")).toHaveCount(1);
    await expect(input).toHavePromptText("固定标签的未发送草稿 A");await input.focus();await input.press(modifier+"+w");await expect(pane.locator(".execution-tab")).toHaveCount(1);
    await r.page.reload();await expect(r.page.getByRole("button",{name:"刷新创作库",exact:true})).toBeEnabled({timeout:30000});await r.page.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(tab(pane,a.session_id)).toHaveAttribute("data-pinned","true",{timeout:30000});
    await expect(tab(pane,a.session_id).locator('[data-tab-color-dot]')).toHaveCount(1);await expect(input).toHavePromptText("固定标签的未发送草稿 A");
    await (await context(r.page,tab(pane,a.session_id))).getByRole("menuitem",{name:"取消固定标签",exact:true}).click();await expect(tab(pane,a.session_id)).toHaveAttribute("data-pinned","false");
    await (await context(r.page,tab(pane,a.session_id))).getByRole("menuitem",{name:"关闭所有会话标签",exact:true}).click();await expect(pane.locator(".agent-session-closed")).toBeVisible();
    for(const row of [a,b,c]){const saved=await snapshot(r.page,row.session_id);expect(saved.session_id).toBe(row.session_id);expect(saved.thread_id).toBe(row.thread_id);expect(saved.state).toBe("ready");}
    expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');
    await r.page.screenshot({path:info.outputPath("closed-tabs-retain-sessions.png")});
  }catch(error){await r.page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});throw error;}
  finally{await r.application.evaluate(()=>{(globalThis as any).__tabCloseRelease?.();(globalThis as any).__tabRenameGate?.release?.();}).catch(()=>{});await closeApplication(r.application);}
});

test("移动到已有窗格失败恢复原标签，成功后保留双方草稿并拒绝旧绑定",async({},info)=>{
  test.setTimeout(150000);const r=await launchExecutionWorkspace({evidence:info.outputDir});
  try{
    await r.application.evaluate(({ipcMain})=>{
      const handlers=(ipcMain as any)._invokeHandlers,original=handlers.get("desktop:agent-session");
      const state=(globalThis as any).__tabTransfers={bindings:{},failView:"",failSession:"",failMethod:"view_bind"};
      handlers.set("desktop:agent-session",async(event:any,method:string,input:any)=>{
        if(method===state.failMethod&&input.view_id===state.failView&&input.session_id===state.failSession){state.failView="";throw Error("隔离目标窗格接入失败 "+method);}
        const result=await original(event,method,input);if(method==="view_bind")state.bindings[input.view_id]={...result.binding,session_id:input.session_id};return result;
      });
    });
    await createExecutionChat(r.page,"kilo");const a=await snapshot(r.page),panes=r.page.locator(".execution-pane"),first=panes.first();
    await first.locator(".agent-prompt-editor").fill("留在目标窗格的草稿 A");
    await createExecutionChat(r.page,"kilo");const b=await snapshot(r.page);await first.locator(".agent-prompt-editor").fill("需要移动的原会话草稿 B");
    await first.getByRole("button",{name:"向右分屏",exact:true}).click();const second=panes.nth(1);await expect(second.getByRole("combobox",{name:"搜索智能体和会话",exact:true})).toBeFocused();
    await second.locator('[role="option"][id$="'+a.session_id+'"]').click();await expect(second.locator(".agent-prompt-editor")).toHavePromptText("留在目标窗格的草稿 A");
    const source=await first.getAttribute("data-pane-id"),target=await second.getAttribute("data-pane-id");
    const stale=await r.application.evaluate((_,id)=>(globalThis as any).__tabTransfers.bindings[id!],source);
    const before=await readFile(r.wire,"utf8");
    const move=async()=>{
      const menu=await context(r.page,tab(first,b.session_id));await menu.getByRole("menuitem",{name:"移动到已有窗格",exact:true}).hover();
      await r.page.getByRole("menu",{name:"移动到已有窗格",exact:true}).getByRole("menuitem").click();
    };
    for(const method of ["view_bind","select"]){
      await r.application.evaluate((_,{target,session,method})=>{Object.assign((globalThis as any).__tabTransfers,{failView:target,failSession:session,failMethod:method});},{target,session:b.session_id,method});
      await move();await expect(r.page.getByText("隔离目标窗格接入失败 "+method,{exact:false})).toBeVisible();
      await expect(tab(first,b.session_id)).toHaveCount(1);await expect(first.locator(".agent-prompt-editor")).toHavePromptText("需要移动的原会话草稿 B");await expect(second.locator(".agent-prompt-editor")).toHavePromptText("留在目标窗格的草稿 A");
    }
    await move();await expect(tab(second,b.session_id)).toHaveCount(1);await expect(tab(first,b.session_id)).toHaveCount(0);
    await expect(second.locator(".agent-prompt-editor")).toHavePromptText("需要移动的原会话草稿 B");await expect(second.locator(".agent-prompt-editor")).toBeFocused();
    expect(identity(await snapshot(r.page,b.session_id))).toEqual(identity(b));
    const rejected=await r.page.evaluate(async binding=>{try{await window.hetuDesktop.agentSession("draft",{...binding,scope:"library",text:"不应覆盖移动后的草稿"});return "accepted";}catch(error){return (error as Error).message;}},stale);expect(rejected).toContain("会话窗格已切换或关闭");
    await tab(second,a.session_id).getByRole("tab").click();await expect(second.locator(".agent-prompt-editor")).toHavePromptText("留在目标窗格的草稿 A");
    expect(identity(await snapshot(r.page,a.session_id))).toEqual(identity(a));
    await dragTab(r.page,tab(second,a.session_id),first);await expect(tab(first,a.session_id)).toHaveCount(1);await expect(first.locator(".agent-prompt-editor")).toHavePromptText("留在目标窗格的草稿 A");
    const targetPane=r.page.locator('.execution-pane[data-pane-id="'+target+'"]');
    await dragTab(r.page,tab(first,a.session_id),tab(targetPane,b.session_id));await expect.poll(()=>targetPane.locator(".execution-tab").evaluateAll(rows=>rows.map(row=>(row as HTMLElement).dataset.sessionId))).toEqual([a.session_id,b.session_id]);
    await headerMenu(r.page,targetPane,"复制原生会话标识");expect(await r.application.evaluate(({clipboard})=>clipboard.readText())).toBe(a.thread_id);
    const newSessions=(wire:string)=>wire.split("\n").filter(line=>line.includes('"method":"session/new"')).length;
    const after=await readFile(r.wire,"utf8");expect(newSessions(after)).toBe(newSessions(before));expect(after).not.toContain('"method":"session/prompt"');
    await writeFile(info.outputPath("transfer.json"),JSON.stringify({source,target,a:identity(a),b:identity(b),rollback_preserved_both_drafts:true,stale_binding_rejected:true,model_turns:0},null,2));
  }catch(error){await r.page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});throw error;}
  finally{await closeApplication(r.application);}
});

test("关闭快捷键优先处理当前未保存文稿，取消和恢复不关闭会话",async({},info)=>{
  test.setTimeout(120000);const r=await launchExecutionWorkspace({seedWork:true,evidence:info.outputDir});
  try{
    await r.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
    await createExecutionChat(r.page,"kilo");const pane=r.page.locator(".execution-pane").first(),session=await r.page.evaluate(work_ref=>window.hetuDesktop.agentSession("get",{work_ref}),r.work);
    await pane.getByRole("button",{name:"作品目录",exact:true}).click();await r.page.getByRole("complementary",{name:"作品目录",exact:true}).getByRole("button",{name:"第一章 灯塔",exact:true}).click();
    const editor=pane.locator(".agent-content-document:visible .cm-content");await expect(editor).toBeVisible();await editor.click();await editor.press(modifier+"+End");await r.page.keyboard.type("关闭前的未保存文字🌿");await editor.press(modifier+"+w");
    const dialog=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(dialog).toBeVisible();await expect(tab(pane,session.session_id)).toHaveCount(1);await dialog.getByRole("button",{name:"取消",exact:true}).click();await expect(editor).toContainText("关闭前的未保存文字🌿");
    await editor.focus();await editor.press(modifier+"+w");await dialog.getByRole("button",{name:"保留恢复稿",exact:true}).click();await expect(pane.locator(".agent-content-document:visible")).toHaveCount(0);await expect(tab(pane,session.session_id)).toHaveCount(1);await expect(pane.locator(".agent-prompt-editor")).toBeVisible();
    expect(identity(await r.page.evaluate(work_ref=>window.hetuDesktop.agentSession("get",{work_ref}),r.work))).toEqual(identity(session));expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');
  }catch(error){await r.page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});throw error;}
  finally{await closeApplication(r.application);}
});

test("四方向移动真实PTY、单窗格展开还原和快捷键保留原进程与几何",async({},info)=>{
  test.setTimeout(150000);const r=await launchExecutionWorkspace({evidence:info.outputDir});
  try{
    const creation=r.page.getByRole("dialog",{name:"创建会话",exact:true});await creation.getByRole("button",{name:/^引擎(?: |$)/}).click();await creation.getByRole("tab",{name:"终端",exact:true}).click();await creation.getByRole("button",{name:"打开终端",exact:true}).click();
    await expect(creation).toHaveCount(0);const shell=await snapshot(r.page);expect(shell.client).toBe("shell");
    let source=r.page.locator(".execution-pane").first();
    const marker="ORCA-TRANSFER-"+Date.now();await source.locator(".xterm-helper-textarea").focus();await r.page.keyboard.type("export HETU_TAB_MARKER="+marker);await r.page.keyboard.press("Enter");
    for(const direction of ["向右","向左","向下","向上"]){
      await (await context(r.page,tab(source,shell.session_id))).getByRole("menuitem",{name:"移动标签到分屏",exact:true}).hover();
      await r.page.getByRole("menu",{name:"移动标签到分屏",exact:true}).getByRole("menuitem",{name:direction,exact:true}).click();
      const target=r.page.locator(".execution-pane").filter({has:r.page.locator('.execution-tab[data-session-id="'+shell.session_id+'"]')});
      await expect(target).toHaveCount(1);await expect(target.locator(".xterm-helper-textarea")).toBeFocused();expect(identity(await snapshot(r.page,shell.session_id))).toEqual(identity(shell));
      await source.getByRole("button",{name:"关闭窗格",exact:true}).click();await expect(r.page.locator(".execution-pane")).toHaveCount(1);source=r.page.locator(".execution-pane").first();
    }
    await source.locator(".xterm-helper-textarea").focus();await r.page.keyboard.type("printf '%s\\n' \"$HETU_TAB_MARKER\"");await r.page.keyboard.press("Enter");await expect(source.locator(".xterm-accessibility-tree")).toContainText(marker);
    await source.getByRole("button",{name:"向右分屏",exact:true}).click();await expect(r.page.locator(".execution-pane")).toHaveCount(2);
    await expect(source.locator(".execution-tab[data-active=true]")).toHaveCSS("border-bottom-color","rgba(0, 0, 0, 0)");
    const divider=r.page.getByRole("separator",{name:"调整左右窗格",exact:true});await divider.focus();await divider.press("ArrowLeft");await expect(divider).toHaveAttribute("aria-valuenow","45");
    await source.locator(".xterm-helper-textarea").focus();await source.locator(".xterm-helper-textarea").press(modifier+"+Shift+Enter");await expect(source.getByRole("button",{name:"还原窗格",exact:true})).toBeVisible();await expect(divider).toHaveCount(0);expect(identity(await snapshot(r.page,shell.session_id))).toEqual(identity(shell));
    await source.locator(".xterm-helper-textarea").press(modifier+"+Shift+Enter");await expect(divider).toHaveAttribute("aria-valuenow","45");
    await headerMenu(r.page,source,"复制本机会话标识");expect(await r.application.evaluate(({clipboard})=>clipboard.readText())).toBe(shell.session_id);
    await headerMenu(r.page,source,"复制窗格标识");expect(await r.application.evaluate(({clipboard})=>clipboard.readText())).toBe(await source.getAttribute("data-pane-id"));
    await r.page.screenshot({path:info.outputPath("pty-preserved-after-four-moves.png")});
    expect(await readFile(r.wire,"utf8")).not.toContain('"method":"session/prompt"');
  }catch(error){await r.page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});throw error;}
  finally{await closeApplication(r.application);}
});
