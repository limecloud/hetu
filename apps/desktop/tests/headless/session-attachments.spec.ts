import {test,expect as assertion,type Page} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";
import {appendFile,readFile,readdir,realpath,writeFile} from "node:fs/promises";
import {createHash} from "node:crypto";
import path from "node:path";
import {saveAttachmentCopy} from "../../src/main/attachment-file-copy.ts";
import {SessionAttachments} from "../../src/main/agent/session-attachments.ts";
import {AgentSessions} from "../../src/main/agent/session-manager.ts";
import {acp,claude,pi} from "../fixtures/external-protocol-fixture.ts";
import {externalProvider} from "../../src/shared/external-ai.ts";
import {atomicJson} from "../../src/main/agent/session-storage.ts";
const expect=assertion.configure({timeout:15000});
test.use({actionTimeout:15000});
const png=Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf9sAAAAASUVORK5CYII=","base64");
type Host=Awaited<ReturnType<typeof sessionWorkspaceHost>>;
async function request(host:Host,input:any){const value=await host.botRequest(input);expect(value.status,value.error?.message).toBe("succeeded");return value.data;}
const author=(page:Page,input:any)=>page.evaluate(input=>(window as any).hetuDesktop.settings("bot_items",input),input);

test("文本附件按视口读取并返回原焦点，复制保留正文原换行", async ({page}, info) => {
 test.setTimeout(120000);
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"文本附件"});
 const block=15*1024-8;
 const contents="开头 <em>原字</em>\r\n"+"a".repeat(block-Buffer.byteLength("开头 <em>原字</em>\r\n")-2)+
   "🌿跨块接续\r\n"+("中间的正文\r\n".repeat(7500))+"最后一行🚀\r\n";
 const reads:{offset:number;limit:number}[]=[];
 let fail=true;
 let exportStarted=false;
 let releaseExport:()=>void=()=>{};
 const held=new Promise<void>(resolve=>{releaseExport=resolve;});
 try {
  await page.route("**/rpc", async route => {
   const body=route.request().postDataJSON();
   const input=body.method==="agentSession"&&body.args[0]==="attachment"&&body.args[1].attachment_input;
   if(input?.method!=="read") return route.continue();
   reads.push(input);
   if(fail){fail=false;return route.fulfill({json:{error:"原文本暂时无法读取。"}});}
   if(input.limit===384*1024&&exportStarted) await held;
   return route.continue();
  });
  await connectSessionWorkspacePage(page,host);
  await page.evaluate(()=>{
   (window as any).hetuDesktop.copyAttachmentText=async (text:string)=>{
    (window as any).copiedAttachmentText=text;
    (window as any).textCopyCount=((window as any).textCopyCount??0)+1;
   };
  });
  const chat=page.locator(".agent-chat:visible");
  await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"无扩展名",mimeType:"application/octet-stream",buffer:Buffer.from(contents)});
  const opener=chat.getByRole("button",{name:"查看附件 无扩展名",exact:true});
  await opener.focus();
  await page.keyboard.press("Enter");
  const dialog=page.getByRole("dialog",{name:"无扩展名",exact:true});
  const document=dialog.getByRole("region",{name:"附件正文",exact:true});
  await expect(dialog.getByRole("alert")).toHaveText("原文本暂时无法读取。");
  await dialog.getByRole("button",{name:"重试",exact:true}).click();
  await expect(document.getByText("开头 <em>原字</em>",{exact:true})).toBeVisible();
  expect(reads.filter(read=>read.offset!==0)).toHaveLength(0);
  await document.focus();
  await page.keyboard.press("End");
  await expect(document.getByText("最后一行🚀",{exact:true})).toBeInViewport();
  expect(reads.some(read=>read.offset>0&&read.limit<20*1024)).toBe(true);
  await page.keyboard.press("Home");
  await expect(document.getByText("开头 <em>原字</em>",{exact:true})).toBeInViewport();
  const copy=dialog.getByRole("button",{name:"复制正文",exact:true});
  await copy.click();
  await expect(dialog.getByRole("status")).toHaveText("已复制正文");
  expect(await page.evaluate(()=>(window as any).copiedAttachmentText)).toBe(contents);
  await page.setViewportSize({width:320,height:540});
  for(const theme of ["light","dark"]){
   await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),theme);
   const bounds=(await dialog.boundingBox())!;
   expect(bounds.x+ bounds.width).toBeLessThanOrEqual(320);
   await dialog.screenshot({path:info.outputPath("text-preview-"+theme+".png")});
  }
  exportStarted=true;
  const count=reads.length;
  await copy.click();
  await expect.poll(()=>reads.length).toBeGreaterThan(count);
  await page.keyboard.press("Escape");
  releaseExport();
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(await page.evaluate(()=>(window as any).textCopyCount)).toBe(1);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 } finally {
  releaseExport();
  await page.close();
  await host.close();
 }
});

test("文本附件的空内容、超出复制上限和无效 UTF-8 仍可按固定引用打开或保存", async ({page}) => {
 test.setTimeout(180000);
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"文本附件边界"});
 try {
  await connectSessionWorkspacePage(page,host);
  await page.evaluate(()=>{
   (window as any).hetuDesktop.copyAttachmentText=async (text:string)=>{(window as any).copiedAttachmentText=text;};
   (window as any).hetuDesktop.saveAttachmentCopy=async (_ref:unknown, bytes:Uint8Array)=>{
    (window as any).savedTextBytes=[...bytes];return true;
   };
  });
  const chat=page.locator(".agent-chat:visible");
  await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles([
   {name:"空文件.txt",mimeType:"text/plain",buffer:Buffer.alloc(0)},
   {name:"原格式.txt",mimeType:"text/plain",buffer:Buffer.from([0xff,0x0d,0x0a,0x41])},
   {name:"大文件.txt",mimeType:"text/plain",buffer:Buffer.concat([Buffer.alloc(16*1024*1024,0x30),Buffer.from("\n结尾")])},
  ]);
  async function open(name:string) {
   await chat.getByRole("button",{name:"查看附件 "+name,exact:true}).click();
   return page.getByRole("dialog",{name,exact:true});
  }
  const empty=await open("空文件.txt");
  await empty.getByRole("button",{name:"复制正文",exact:true}).click();
  await expect(empty.getByRole("status")).toHaveText("已复制正文");
  expect(await page.evaluate(()=>(window as any).copiedAttachmentText)).toBe("");
  await page.keyboard.press("Escape");
  const invalid=await open("原格式.txt");
  await expect(invalid.getByRole("alert")).toContainText("无法将此文件预览为文本");
  await expect(invalid.getByRole("button",{name:"复制正文",exact:true})).toBeDisabled();
  await invalid.getByRole("button",{name:"保存附件副本",exact:true}).click();
  await expect(invalid.getByRole("status")).toHaveText("已保存副本");
  expect(await page.evaluate(()=>(window as any).savedTextBytes)).toEqual([0xff,0x0d,0x0a,0x41]);
  await page.keyboard.press("Escape");
  const large=await open("大文件.txt");
  await expect(large.getByRole("button",{name:"复制正文",exact:true})).toBeDisabled();
  await expect(large.getByRole("button",{name:"保存附件副本",exact:true})).toBeEnabled();
  await expect(large.getByText("文件超过 16 MiB，可保存副本。",{exact:true})).toBeVisible();
  const body=large.getByRole("region",{name:"附件正文"});
  await body.focus();
  await page.keyboard.press("End");
  await expect(body.getByText("结尾",{exact:true})).toBeInViewport();
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 } finally {await page.close();await host.close();}
});

test("Pi 图形会话只显示受支持的图片入口，图片草稿和发送记录可重开",async({page})=>{
 test.setTimeout(90000);
 const fixture=pi.replace("running=true;reply(v,{})","running=false;reply(v,{})");
 const host=await sessionWorkspaceHost({client:"pi",surface:"gui",title:"Pi 图片"},false,false,"novel",fixture);
 try{
  await connectSessionWorkspacePage(page,host);
  const chat=page.locator(".agent-chat:visible");
  await chat.getByLabel("附加上下文",{exact:true}).click();
  await expect(chat.getByRole("button",{name:"图片",exact:true})).toBeVisible();
  await expect(chat.getByRole("button",{name:"图片或文件",exact:true})).toHaveCount(0);
  await chat.getByLabel("附加上下文",{exact:true}).click();
  const picker=chat.getByLabel("选择聊天附件",{exact:true});
  await picker.setInputFiles({name:"原图.png",mimeType:"image/png",buffer:png});
  const thumbnail=chat.getByRole("button",{name:"查看附件 原图.png",exact:true});
  await expect(thumbnail).toBeVisible();
  await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  await page.reload();
  await expect(chat.getByRole("button",{name:"移除附件 原图.png",exact:true})).toBeVisible();
  await chat.getByRole("button",{name:"发送",exact:true}).click();
  await expect(chat.getByRole("button",{name:"移除附件 原图.png",exact:true})).toHaveCount(0);
  await expect(thumbnail).toBeVisible();
  expect((await host.wire()).filter(row=>row.type==="prompt").map(row=>row.images[0].data)).toEqual([png.toString("base64")]);
  await page.reload();
  await expect(thumbnail).toBeVisible();
  await thumbnail.click();
  await expect(chat.getByRole("dialog",{name:"原图.png"}).getByRole("img",{name:"原图.png"})).toBeVisible();
 }finally{await page.close();await host.close();}
});

test("图片预览保留原图像素，支持缩放、拖动、读取重试和原入口焦点",async({page},info)=>{
 test.setTimeout(180000);
 await page.setViewportSize({width:720,height:620});
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"图片预览"});
 let refuseRead=true;
 try{
  await page.route("**/rpc",route=>{
   const body=route.request().postDataJSON();
   if(refuseRead&&body.method==="agentSession"&&body.args[0]==="attachment"&&body.args[1].attachment_input.method==="read"){
    refuseRead=false;
    return route.fulfill({json:{error:"隔离测试：原图暂时无法读取。"}});
   }
   return route.continue();
  });
  await connectSessionWorkspacePage(page,host);
  await page.evaluate(()=>{
   (window as any).hetuDesktop.copyAttachmentPng=async(bytes:Uint8Array)=> {
    const picture=await createImageBitmap(new Blob([new Uint8Array(bytes)],{type:"image/png"}));
    const surface=document.createElement("canvas");
    Object.assign(surface,{width:picture.width,height:picture.height});
    const context=surface.getContext("2d")!;
    context.drawImage(picture,0,0);
    (window as any).copiedPreview={width:picture.width,height:picture.height,pixel:[...context.getImageData(0,0,1,1).data]};
    (window as any).imageCopies=((window as any).imageCopies??0)+1;
    picture.close();
   };
  });
  const chat=page.locator(".agent-chat:visible");
  const closeNav=page.getByRole("button",{name:"关闭会话导航",exact:true});
  if(await closeNav.isVisible())await closeNav.click();
  const jpeg=await page.evaluate(()=>{
   const surface=document.createElement("canvas");
   Object.assign(surface,{width:1000,height:600});
   const context=surface.getContext("2d")!;
   context.fillStyle="#d03020";
   context.fillRect(0,0,500,600);
   context.fillStyle="#2040d0";
   context.fillRect(500,0,500,600);
   return surface.toDataURL("image/jpeg",0.9).split(",")[1];
  });
  await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"预览 原始分辨率.jpg",mimeType:"image/jpeg",buffer:Buffer.from(jpeg,"base64")});
  const trigger=chat.getByRole("button",{name:"查看附件 预览 原始分辨率.jpg",exact:true});
  await trigger.click();
  const dialog=page.getByRole("dialog",{name:"预览 原始分辨率.jpg",exact:true});
  await expect(dialog.getByRole("alert")).toHaveText("隔离测试：原图暂时无法读取。");
  await dialog.getByRole("button",{name:"重试",exact:true}).click();
  const image=dialog.getByRole("img",{name:"预览 原始分辨率.jpg",exact:true});
  await expect(image).toBeVisible();
  await expect.poll(()=>image.evaluate((element:HTMLImageElement)=>element.naturalWidth)).toBe(1000);
  await expect(dialog.getByRole("button",{name:"适应窗口"})).toBeDisabled();
  const initial=(await image.boundingBox())!;
  await dialog.getByRole("button",{name:"放大图片"}).click();
  await expect.poll(async()=>(await image.boundingBox())!.width).toBeGreaterThan(initial.width);
  const enlarged=(await image.boundingBox())!;
  const center={x:enlarged.x+enlarged.width/2,y:enlarged.y+enlarged.height/2};
  await page.mouse.move(center.x,center.y);
  await page.mouse.down();
  await page.mouse.move(center.x+45,center.y+34,{steps:6});
  await page.mouse.up();
  await expect.poll(async()=>(await image.boundingBox())!.x).toBeGreaterThan(enlarged.x+40);
  await page.keyboard.press("Control+0");
  await expect.poll(async()=>(await image.boundingBox())!.x).toBeCloseTo(initial.x,0);
  await page.mouse.move(initial.x+initial.width/4,initial.y+initial.height/4);
  await page.keyboard.down("Control");
  await page.mouse.wheel(0,-60);
  await page.keyboard.up("Control");
  await expect.poll(async()=>(await image.boundingBox())!.width).toBeGreaterThan(initial.width);
  await dialog.getByRole("button",{name:"复制 PNG"}).click();
  await expect(dialog.getByRole("status")).toHaveText("已复制 PNG");
  const copied=await page.evaluate(()=>(window as any).copiedPreview);
  expect([copied.width,copied.height]).toEqual([1000,600]);
  expect(copied.pixel[0]).toBeGreaterThan(180);
  expect(copied.pixel[2]).toBeLessThan(80);
  const menu=page.getByRole("menu",{name:"图片操作",exact:true});
  const copyItem=menu.getByRole("menuitem",{name:"复制图片",exact:true});
  await image.click({button:"right"});
  await expect(dialog.getByRole("menu",{name:"图片操作",exact:true})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(dialog).toBeFocused();
  await dialog.press("Shift+F10");
  await expect(copyItem).toBeFocused();
  await page.keyboard.press("Enter");
  await expect.poll(()=>page.evaluate(()=>(window as any).imageCopies)).toBe(2);
  expect(await page.evaluate(()=>(window as any).copiedPreview)).toEqual(copied);
  await expect(dialog).toBeVisible();
  await page.setViewportSize({width:320,height:540});
  await dialog.getByRole("button",{name:"适应窗口"}).click();
  const backdrop=await dialog.evaluate(element=>getComputedStyle(element,"::backdrop").backgroundColor);
  expect(backdrop).toBe("rgba(0, 0, 0, 0.8)");
  const tools=(await dialog.getByRole("group",{name:"图片预览工具"}).boundingBox())!;
  expect(tools.x).toBeGreaterThanOrEqual(0);
  expect(tools.x+tools.width).toBeLessThanOrEqual(320);
  await dialog.screenshot({path:info.outputPath("image-preview-320.png")});
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();
  await expect.poll(()=>trigger.locator("img").evaluate((element:HTMLImageElement)=>element.naturalWidth)).toBe(1000);
  await trigger.click({button:"right"});
  await expect(copyItem).toBeVisible();
  await copyItem.click();
  await expect.poll(()=>page.evaluate(()=>(window as any).imageCopies)).toBe(3);
  expect(await page.evaluate(()=>(window as any).copiedPreview)).toEqual(copied);
  await expect(trigger).toBeFocused();
  await trigger.press("Shift+F10");
  await expect(copyItem).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(dialog).toHaveCount(0);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
 }finally{await page.close();await host.close();}
});

test("普通聊天分块文件与原图在草稿重开后一次交接，浅暗窄窗保留附件和焦点",async({page},info)=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"附件会话"});
 try{
  await connectSessionWorkspacePage(page,host);const chat=page.locator(".agent-chat:visible"),editor=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});await expect(editor).toBeVisible();
  await editor.fill("核对固定附件🌿");await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles([{name:"人物.png",mimeType:"image/png",buffer:png},{name:"长资料.txt",mimeType:"text/plain",buffer:Buffer.from("固定参考🌿".repeat(70000))}]);
  await expect(chat.getByRole("button",{name:"移除附件 长资料.txt",exact:true})).toBeEnabled();await expect(chat.getByRole("status").filter({hasText:"正在上传"})).toHaveCount(0);await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  const source=(await host.sessions.get(host.work)).snapshot(false);expect(source.gui_attachments).toHaveLength(2);expect(source.draft).toBe("核对固定附件🌿");
  await page.reload();await expect(chat.getByRole("button",{name:"查看附件 人物.png",exact:true})).toBeVisible();await expect(editor).toHaveText("核对固定附件🌿");
  await chat.getByRole("button",{name:"查看附件 人物.png",exact:true}).click();await expect(page.getByRole("dialog",{name:"人物.png",exact:true})).toBeVisible();await page.getByRole("button",{name:"关闭附件预览",exact:true}).click();
  await page.setViewportSize({width:720,height:700});await page.getByRole("button",{name:"关闭会话导航",exact:true}).click();
  for(const appearance of ["light","dark"]){await page.evaluate(theme=>(window as any).sessionFixture.theme(theme),appearance);expect(await chat.evaluate(element=>element.scrollWidth-element.clientWidth)).toBeLessThanOrEqual(1);await expect(chat.getByRole("button",{name:"查看附件 人物.png",exact:true})).toBeInViewport();await chat.screenshot({path:info.outputPath("attachments-"+appearance+".png")});}
  await chat.getByRole("button",{name:"发送",exact:true}).click();await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot(false).messages.filter(message=>message.role==="user").length).toBe(1);
  const result=(await host.sessions.get(host.work)).snapshot(false),message=result.messages.find(message=>message.role==="user")!;expect(message.attachments).toEqual(source.gui_attachments);expect(result.gui_attachments).toEqual([]);expect(result.thread_id).toBe(source.thread_id);
  const turns=(await host.wire()).filter(row=>row.method==="turn/start");expect(turns).toHaveLength(1);expect(turns[0].input.some((part:any)=>part.type==="localImage")).toBe(true);expect(turns[0].input[0].text).toContain("长资料.txt");
 }finally{await page.close();await host.close();}
});

test("保存期间修改的新会话草稿和附件关闭后可在原线程发送一次",async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"});
  let releaseDraft!:()=>void;
  const heldDraft=new Promise<void>(resolve=>{releaseDraft=resolve;});
  let draftReceived=false;
  try {
    await connectSessionWorkspacePage(page,host);
    await page.getByRole("button",{name:"新建会话",exact:true}).click();
    const creation=page.getByRole("dialog",{name:"创建会话",exact:true});
    const title=creation.getByRole("textbox",{name:"会话名称",exact:true});
    await title.fill("保留首条草稿");
    await atomicJson(path.join(host.folder,"control.json"),{unique_native_thread:true});
    await title.press(process.platform==="darwin"?"Meta+Enter":"Control+Enter");
    await expect(creation).toHaveCount(0);
    const chat=page.locator(".agent-chat:visible");
    const input=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    const send=chat.getByRole("button",{name:"发送",exact:true});
    const session=await host.sessions.get(host.work);
    await expect.poll(()=>session.snapshot(false).thread_id).toBeTruthy();
    const original=session.snapshot(false);
    expect(original.session_id).not.toBe(host.original.session_id);
    expect(original.thread_id).toBeTruthy();
    await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({
      name:"保留原图.png",mimeType:"image/png",buffer:png,
    });
    await expect(chat.getByRole("button",{name:"查看附件 保留原图.png",exact:true})).toBeVisible();
    await expect.poll(()=>session.snapshot(false).gui_attachments?.length).toBe(1);
    const attachments=session.snapshot(false).gui_attachments;
    await page.route("**/rpc",async route=>{
      const request=route.request().postDataJSON();
      if(request.method!=="agentSession"||request.args[0]!=="draft"||request.args[1].text!=="准备发送的第一版")
        return route.continue();
      draftReceived=true;
      await heldDraft;
      await route.continue();
    });
    await input.fill("准备发送的第一版");
    await send.click();
    await expect.poll(()=>draftReceived).toBe(true);
    await input.fill("保存期间继续编辑的首条消息");
    releaseDraft();
    await expect(chat.getByRole("alert").filter({hasText:"草稿已变化，请核对后重新发送。"})).toBeVisible();
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
    await page.getByRole("button",{name:"关闭标签 保留首条草稿",exact:true}).click();
    await expect(page.getByRole("tab",{name:"保留首条草稿",exact:true})).toHaveCount(0);
    await expect.poll(()=>session.snapshot(false).gui_draft).toBe("保存期间继续编辑的首条消息");
    expect(session.snapshot(false).gui_attachments).toEqual(attachments);
    const tabs=page.locator(".execution-tabs");
    const reopen=tabs.getByRole("tab",{name:"原工作面",exact:true});
    await reopen.press(process.platform==="darwin"?"Meta+Shift+t":"Control+Shift+t");
    await expect(input).toHaveText("保存期间继续编辑的首条消息");
    await expect(chat.getByRole("button",{name:"查看附件 保留原图.png",exact:true})).toBeVisible();
    await send.click();
    await expect.poll(()=>session.snapshot(false).messages.find(message=>message.role==="user")?.delivery).toBe("accepted");
    expect(session.snapshot(false).thread_id).toBe(original.thread_id);
    const turns=(await host.wire()).filter(row=>row.method==="turn/start");
    expect(turns).toHaveLength(1);
    expect(turns[0].input.map((item:{type:string})=>item.type)).toEqual(["text","localImage"]);
  } finally {releaseDraft();await page.close();await host.close();}
});

for(const transition of ["连接失败后重试","连接在途时关闭","在后台连接成功","连接在途时从后台关闭","连接期间修改待发内容"] as const){
  test(`新聊天${transition}保留首稿和图片，同一会话只投递一次`,async({page})=>{
    test.setTimeout(120000);
    const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"});
    const control=path.join(host.folder,"control.json");
    const setGate=(thread_start_gate:"hold"|"reject"|"release")=>atomicJson(control,{unique_native_thread:true,thread_start_gate});
    const turnCount=async()=>(await host.wire()).filter(row=>row.method==="turn/start").length;
    const starts=async()=>(await host.wire()).filter(row=>row.method==="thread/start").length;
    try{
      await connectSessionWorkspacePage(page,host);
      const baseline=await starts();
      await setGate("hold");
      await page.getByRole("button",{name:"新建会话",exact:true}).click();
      const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});
      const title=dialog.getByRole("textbox",{name:"会话名称",exact:true});
      await title.fill("等待连接的聊天");
      await expect(dialog.getByRole("button",{name:"创建",exact:true})).toBeEnabled();
      await title.press(process.platform==="darwin"?"Meta+Enter":"Control+Enter");
      await expect(dialog).toHaveCount(0);
      const chat=page.locator(".agent-chat:visible");
      const draft=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
      const session=await host.sessions.get(host.work);
      const id=session.snapshot(false).session_id;
      expect(id).not.toBe(host.original.session_id);
      await expect.poll(starts).toBe(baseline+1);
      expect(session.snapshot(false).thread_id).toBeUndefined();
      await draft.fill("保留在原聊天的第一条消息");
      await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"原附件.png",mimeType:"image/png",buffer:png});
      await expect(chat.getByRole("button",{name:"查看附件 原附件.png",exact:true})).toBeVisible();
      await chat.getByRole("button",{name:"连接后发送",exact:true}).click();
      const messages=chat.getByRole("list",{name:"待发消息",exact:true});
      await expect(messages.getByRole("listitem")).toHaveCount(1);
      await expect(draft).toBeEmpty();
      const originalAttachment=session.snapshot(false).queued_drafts?.[0]?.attachments[0];
      expect(originalAttachment?.sha256).toBe(createHash("sha256").update(png).digest("hex"));
      expect(await turnCount()).toBe(0);

      if(transition==="连接失败后重试"){
        await setGate("reject");
        const error=page.getByRole("alert").filter({hasText:"固定测试连接拒绝"});
        await expect(error).toBeVisible();
        await expect(messages).toContainText("保留在原聊天的第一条消息");
        expect(await turnCount()).toBe(0);
        await setGate("release");
        await error.getByRole("button",{name:"重新连接",exact:true}).click();
      }else if(transition==="在后台连接成功"){
        const originalTab=page.getByRole("tab",{name:"原工作面",exact:true});
        await originalTab.click();
        await expect(originalTab).toHaveAttribute("aria-selected","true");
        await setGate("release");
        await expect.poll(turnCount).toBe(1);
        await expect(originalTab).toHaveAttribute("aria-selected","true");
      }else if(transition==="连接在途时关闭"||transition==="连接在途时从后台关闭"){
        if(transition==="连接在途时从后台关闭"){
          const originalTab=page.getByRole("tab",{name:"原工作面",exact:true});
          await originalTab.click();
          await expect(originalTab).toHaveAttribute("aria-selected","true");
        }
        await page.getByRole("button",{name:"关闭标签 等待连接的聊天",exact:true}).click();
        await expect(page.getByRole("tab",{name:"等待连接的聊天",exact:true})).toHaveCount(0);
        await setGate("release");
        await expect.poll(()=>session.snapshot(false).state).toBe("ready");
        expect(await turnCount()).toBe(0);
        await page.getByRole("tab",{name:"原工作面",exact:true}).press(process.platform==="darwin"?"Meta+Shift+t":"Control+Shift+t");
        await messages.getByRole("button",{name:"放回输入框",exact:true}).click();
        await expect(draft).toHaveText("保留在原聊天的第一条消息");
        await expect(chat.getByRole("button",{name:"查看附件 原附件.png",exact:true})).toBeVisible();
        expect(session.snapshot(false).gui_attachments).toEqual([originalAttachment]);
        await chat.getByRole("button",{name:"发送",exact:true}).click();
      }else{
        await draft.fill("连接期间编辑的新稿");
        await setGate("release");
        await expect.poll(turnCount).toBe(1);
        await expect(draft).toHaveText("连接期间编辑的新稿");
        await expect(draft).toBeFocused();
      }
      await expect.poll(turnCount).toBe(1);
      const delivered=(await host.wire()).find(row=>row.method==="turn/start");
      const connected=session.snapshot(false);
      expect(connected.session_id).toBe(id);
      expect(delivered.threadId).toBe(connected.thread_id);
      expect(delivered.input.map((item:{type:string})=>item.type)).toEqual(["text","localImage"]);
      expect((await host.sessions.list(host.work)).filter(item=>item.title==="等待连接的聊天")).toHaveLength(1);
      await expect.poll(()=>session.snapshot(false).messages.find(message=>message.role==="user")?.delivery).toBe("accepted");
      expect(session.snapshot(false).messages.find(message=>message.role==="user")?.text)
        .toBe("保留在原聊天的第一条消息");
    }finally{await setGate("release");await page.close();await host.close();}
  });
}

test("首次连接后重开原聊天保留编辑器、选区和撤销记录", async ({page}) => {
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"});
  const control=path.join(host.folder,"control.json");
  const setGate=(thread_start_gate:"hold"|"release")=>atomicJson(control,{unique_native_thread:true,thread_start_gate});
  try {
    await connectSessionWorkspacePage(page,host);
    await setGate("hold");
    await page.getByRole("button",{name:"新建会话",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});
    const title=dialog.getByRole("textbox",{name:"会话名称",exact:true});
    await title.fill("保留编辑状态");
    await expect(dialog.getByRole("button",{name:"创建",exact:true})).toBeEnabled();
    await title.press("ControlOrMeta+Enter");
    await expect(dialog).toHaveCount(0);
    const session=await host.sessions.get(host.work);
    const draft=page.locator(".agent-chat:visible").getByRole("textbox",{name:"发送给 Agent",exact:true});
    expect(session.snapshot(false).thread_id).toBeUndefined();
    await draft.pressSequentially("draft");
    await draft.press("Shift+ArrowLeft");
    const selected=await draft.evaluate(node=>{
      const editor=(node as any).editor;
      (window as any).__firstThreadEditor=editor;
      return editor.state.selection.toJSON();
    });
    expect(selected.anchor).toBeGreaterThan(selected.head);
    await setGate("release");
    await expect.poll(()=>session.snapshot(false).thread_id).toBeTruthy();
    await expect(draft).toHaveText("draft");
    const connected=session.snapshot(false);
    host.broadcast({type:"snapshot",snapshot:{...connected,thread_id:undefined,draft:""}});
    host.broadcast({type:"snapshot",snapshot:connected});
    await expect(draft).toHaveText("draft");
    await page.getByRole("tab",{name:"原工作面",exact:true}).click();
    await page.getByRole("tab",{name:"保留编辑状态",exact:true}).click();
    await expect(draft).toHaveText("draft");
    const recovered=await draft.evaluate(node=>{
      const editor=(node as any).editor;
      return {same:editor===(window as any).__firstThreadEditor,selection:editor.state.selection.toJSON()};
    });
    expect(recovered).toEqual({same:true,selection:selected});
    await draft.press("ControlOrMeta+z");
    await expect(draft).toHaveText("");
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  } finally {
    await setGate("release");
    await page.close();
    await host.close();
  }
});

test("终端的 Agent 快捷提示词在新聊天中等待原生线程并只发送一次", async ({page}) => {
  const host = await sessionWorkspaceHost({client:"codex",surface:"tui",title:"原终端"});
  const control = path.join(host.folder,"control.json");
  const setGate = (gate: string) => atomicJson(control,{unique_native_thread:true,skip_initial_retry:true,thread_start_gate:gate});
  const turns = async () => (await host.wire()).filter(row=>row.method==="turn/start");
  try {
    await connectSessionWorkspacePage(page,host);
    const source = await host.sessions.get(host.work);
    const fixed = source.snapshot(false);
    const title = "检查剧情";
    const prompt = "检查角色动机。\n列出两条发现。";
    await setGate("hold");
    await expect(page.locator(".codex-terminal:visible")).toHaveAttribute("data-terminal-input-ready","true");
    const menu = async () => {
      const surface = page.locator(".codex-terminal:visible");
      await surface.click({button:"right"});
      const shortcuts = page.getByRole("menuitem",{name:"快捷命令",exact:true});
      await shortcuts.focus();
      await shortcuts.press("ArrowRight");
    };
    await menu();
    await page.getByRole("menuitem",{name:"添加快捷命令…",exact:true}).click();
    const dialog = page.getByRole("dialog",{name:"添加快捷命令",exact:true});
    await dialog.getByLabel("名称",{exact:true}).fill(title);
    await dialog.getByLabel("类型",{exact:true}).selectOption("agent-prompt");
    await expect(dialog.getByLabel("引擎",{exact:true})).toHaveValue("codex");
    await dialog.getByLabel("提示词",{exact:true}).fill(prompt);
    await dialog.getByRole("button",{name:"保存",exact:true}).click();
    await expect(dialog).toBeHidden();
    const inputsBefore = host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="terminal_input").length;
    await menu();
    await page.getByRole("menuitem",{name:title,exact:true}).click();
    await expect(page.getByRole("tab",{name:title,exact:true})).toHaveAttribute("aria-selected","true");
    const target = await host.sessions.get(host.work);
    expect(target.snapshot(false).session_id).not.toBe(fixed.session_id);
    expect(target.snapshot(false).work_ref).toEqual(fixed.work_ref);
    await expect.poll(()=>target.snapshot(false).queued_drafts?.map(row=>row.text)).toEqual([prompt]);
    expect(await turns()).toHaveLength(0);
    expect(target.snapshot(false).thread_id).toBeUndefined();
    await setGate("release");
    await expect.poll(async () => (await turns()).length).toBe(1);
    const dispatched = (await turns())[0];
    expect(dispatched.threadId).toBe(target.snapshot(false).thread_id);
    expect(dispatched.threadId).not.toBe(fixed.thread_id);
    expect(dispatched.input[0].text).toBe(prompt);
    expect(source.snapshot(false).generation).toBe(fixed.generation);
    expect(source.snapshot(false).draft).toBe(fixed.draft);
    expect(host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="terminal_input")).toHaveLength(inputsBefore);
  } finally {
    await setGate("release");
    await host.close();
  }
});

for (const completePrompt of [true,false]) {
 test(completePrompt ? "快捷提示词从新 Codex 原生终端提交一次" : "原生终端缺完整空输入时保留快捷提示词", async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"来源聊天"});
  const control=path.join(host.folder,"control.json");
  try {
   await atomicJson(control,{unique_native_thread:true,skip_initial_retry:true,crew_prompt_frame:completePrompt});
   await connectSessionWorkspacePage(page,host);
   const original=await host.sessions.get(host.work);
   const fixed=original.snapshot(false);
   const title="复查原稿", prompt="核对人物动机。\n保留原稿。";
   await page.evaluate(async ({title,prompt})=>{
    const settings=(window as any).hetuDesktop.settings,current=await settings("get");
    await settings("update",{expected_revision:current.revision,patch:{terminal_quick_commands:[
      {id:"native-prompt",label:title,action:"agent-prompt",client:"codex",prompt},
    ]}});
   },{title,prompt});
   if (completePrompt) {
    await page.getByRole("textbox",{name:"发送给 Agent",exact:true}).click({button:"right"});
    await page.getByRole("menuitem",{name:"快捷命令",exact:true}).hover();
   } else {
    await page.getByRole("button",{name:"运行快捷命令",exact:true}).click();
   }
   await page.getByRole("menuitem",{name:"在终端运行「"+title+"」",exact:true}).click();
   const tab=page.getByRole("tab",{name:title,exact:true});
   await expect(tab).toHaveAttribute("aria-selected","true");
   const target=await host.sessions.get(host.work);
   const launched=target.snapshot(false);
   expect(launched.surface).toBe("tui");
   expect(launched.work_ref).toEqual(fixed.work_ref);
   expect(launched.thread_id).toBeTruthy();
   expect(launched.thread_id).not.toBe(fixed.thread_id);
   expect(original.snapshot(false).generation).toBe(fixed.generation);
   const turns=async()=>(await host.wire()).filter(row=>row.method==="turn/start");
   if (!completePrompt) {
    expect(await turns()).toHaveLength(0);
    await expect(page.getByRole("alert").filter({hasText:"尚未提供完整空输入框"})).toBeVisible();
    expect(launched.tui_draft).toBe(prompt);
    return;
   }
   expect(await turns()).toEqual([expect.objectContaining({threadId:launched.thread_id,input:[{type:"text",text:prompt}]})]);
   expect(launched.messages).toEqual(expect.arrayContaining([expect.objectContaining({text:prompt,delivery:"accepted"})]));
   expect(launched.tui_draft).toBe("");
   await page.reload();
   await expect(tab).toBeVisible();
   expect((await turns()).length).toBe(1);
  } finally { await page.close(); await host.close(); }
 });
}

test("Claude 终端快捷提示词遇到启动提示时保留草稿", async ({page}) => {
  test.skip(process.platform === "win32", "使用支持 Claude 原生终端 Hook 的宿主");
  test.setTimeout(90000);
  const fixture = String.raw`#!NODE
const {execSync} = require("node:child_process");
const {appendFileSync} = require("node:fs");
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("2.1.332 (Claude Code)"); process.exit(0); }
const index = args.findLastIndex((arg, i) => arg === "--settings" && args[i + 1]?.includes("SessionStart"));
const settings = JSON.parse(args[index + 1]);
const thread = args[args.indexOf("--session-id") + 1];
execSync(settings.hooks.SessionStart[0].hooks[0].command, {
  input: JSON.stringify({hook_event_name:"SessionStart", session_id:thread, source:"startup", cwd:process.cwd()}),
});
process.stdin.setRawMode(true);
process.stdin.on("data", data => appendFileSync(process.env.TEST_PROTOCOL_LOG,
  JSON.stringify({input:data.toString()}) + "\n"));
const border = "─".repeat(45);
process.stdout.write("\x1b[?25l\x1b[?2004h\x1b[2J\x1b[6;1H" + border + "\r\n❯ \r\n" +
  border + "\r\nEnter to confirm · Esc to cancel\x1b[7;3H");
`;
  const host = await sessionWorkspaceHost({client:"codex",surface:"gui",title:"来源聊天"}, false, false,
    "novel", {client:"claude-code", source:fixture});
  try {
    await connectSessionWorkspacePage(page, host);
    const source = await host.sessions.get(host.work);
    const fixed = source.snapshot(false);
    const title = "核对设定", prompt = "核对设定与人物动机。";
    await page.evaluate(async ({title, prompt}) => {
      const settings = (window as any).hetuDesktop.settings;
      const current = await settings("get");
      await settings("update", {expected_revision:current.revision,patch:{terminal_quick_commands:[
        {id:"claude-terminal-prompt",label:title,action:"agent-prompt",client:"claude-code",prompt},
      ]}});
    }, {title, prompt});
    await page.getByRole("button", {name:"运行快捷命令",exact:true}).click();
    await page.getByRole("menuitem", {name:"在终端运行「" + title + "」",exact:true}).click();
    await expect(page.getByRole("tab", {name:title,exact:true})).toHaveAttribute("aria-selected","true");
    await expect(page.getByRole("alert").filter({hasText:"尚未提供完整空输入框"})).toBeVisible();
    const target = (await host.sessions.get(host.work)).snapshot(false);
    expect(target).toMatchObject({client:"claude-code",surface:"tui",work_ref:fixed.work_ref,tui_draft:prompt,
      terminal_connected:true});
    expect(target.thread_id).toBeTruthy();
    expect(target.thread_id).not.toBe(fixed.thread_id);
    expect(source.snapshot(false).generation).toBe(fixed.generation);
    const inputs = await readFile(path.join(host.folder,"external-wire.jsonl"),"utf8");
    expect(inputs).not.toContain(prompt);
  } finally {
    await page.close();
    await host.close();
  }
});

test("创建期连续待发按原顺序交给同一线程，关闭保留尚未派发的附件和技能",async({page})=>{
  test.setTimeout(120000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"});
  const control=path.join(host.folder,"control.json");
  const skills = ["outline", "review", "revise"].map(name => ({
    name, path: path.join(host.folder, "skills", name, "SKILL.md"),
  }));
  const writeState=(changes:Record<string,unknown>)=>atomicJson(control,{unique_native_thread:true,skip_initial_retry:true,skills,...changes});
  const turns=async()=>(await host.wire()).filter(row=>row.method==="turn/start");
  const starts=async()=>(await host.wire()).filter(row=>row.method==="thread/start").length;
  try{
    await connectSessionWorkspacePage(page,host);
    const baseline=await starts();
    await writeState({thread_start_gate:"hold"});
    await page.getByRole("button",{name:"新建会话",exact:true}).click();
    const title=page.getByRole("dialog",{name:"创建会话"}).getByRole("textbox",{name:"会话名称",exact:true});
    await title.fill("排队中的聊天");
    await expect(page.getByRole("dialog",{name:"创建会话"}).getByRole("button",{name:"创建",exact:true})).toBeEnabled();
    await title.press(process.platform==="darwin"?"Meta+Enter":"Control+Enter");
    await expect(page.getByRole("dialog",{name:"创建会话"})).toHaveCount(0);
    await expect.poll(starts).toBe(baseline+1);
    const chat=page.locator(".agent-chat:visible");
    const draft=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    const menu=page.getByRole("listbox",{name:"命令建议",exact:true});
    const names=["第一条","第二条","第三条"];
    for(const [index,name] of names.entries()){
      await draft.fill("$"+skills[index].name);
      await menu.getByRole("option",{name:"$"+skills[index].name,exact:true}).click();
      await expect(draft.locator("[data-agent-skill-token]")).toHaveAttribute("data-agent-skill-path",skills[index].path);
      await draft.pressSequentially(name);
      await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:name+".png",mimeType:"image/png",buffer:png});
      await expect(chat.getByRole("button",{name:"查看附件 "+name+".png",exact:true})).toBeVisible();
      await chat.getByRole("button",{name:"连接后发送",exact:true}).click();
      await expect(chat.getByRole("list",{name:"待发消息"}).getByRole("listitem")).toHaveCount(index+1);
      await expect(draft).toBeEmpty();
    }
    const original=await host.sessions.get(host.work);
    const held=original.snapshot(false).queued_drafts!;
    const messages = names.map((name,index) => "$"+skills[index].name+" "+name);
    expect(original.snapshot(false).thread_id).toBeUndefined();
    expect(held.map(item=>item.text)).toEqual(messages);
    expect(held.map(item=>item.skill_refs)).toEqual(skills.map(skill=>[skill]));
    expect(new Set(held.flatMap(item=>item.attachments.map(ref=>ref.attachment_id))).size).toBe(3);
    expect(await turns()).toHaveLength(0);
    await page.getByRole("tab",{name:"原工作面",exact:true}).click();
    await writeState({thread_start_gate:"release"});
    await expect.poll(async()=>(await turns()).length).toBe(1);
    await expect.poll(()=>original.snapshot(false).queued_drafts?.map(item=>item.text)).toEqual(messages.slice(1));
    const action_thread_id=original.snapshot(false).thread_id;
    await writeState({action:"complete",action_thread_id,answer_text:"完成第一轮"});
    await expect.poll(async()=>(await turns()).length).toBe(2);
    await expect.poll(()=>original.snapshot(false).queued_drafts?.map(item=>item.text)).toEqual(messages.slice(2));
    const observed=await turns();
    expect(observed.map(turn=>turn.threadId)).toEqual(Array(2).fill(original.snapshot(false).thread_id));
    expect(observed.map(turn=>turn.input[0].text)).toEqual(messages.slice(0,2));
    expect(observed.map(turn=>turn.input.filter((item:any)=>item.type==="skill")))
      .toEqual(skills.slice(0,2).map(skill=>[{type:"skill",...skill}]));
    expect(original.snapshot(false).messages.filter(message=>message.role==="user").map(message=>message.attachments))
      .toEqual(held.slice(0,2).map(item=>item.attachments));
    await page.getByRole("button",{name:"关闭标签 排队中的聊天",exact:true}).click();
    await expect(page.getByRole("tab",{name:"排队中的聊天",exact:true})).toHaveCount(0);
    await writeState({action:"complete",action_thread_id,answer_text:"完成第二轮"});
    await expect.poll(()=>original.snapshot(false).state).toBe("ready");
    expect(await turns()).toHaveLength(2);
    await page.getByRole("tab",{name:"原工作面",exact:true}).press(process.platform==="darwin"?"Meta+Shift+t":"Control+Shift+t");
    const remaining=chat.getByRole("list",{name:"待发消息"}).getByRole("listitem");
    await expect(remaining).toContainText("第三条");
    await remaining.getByRole("button",{name:"放回输入框"}).click();
    await expect(draft.locator("[data-agent-skill-token]")).toHaveAttribute("data-agent-skill-path",skills[2].path);
    await expect(draft).toContainText("第三条");
    expect(original.snapshot(false).gui_skill_refs).toEqual([skills[2]]);
    expect(original.snapshot(false).gui_attachments).toEqual(held[2].attachments);
    expect(await turns()).toHaveLength(2);
  }finally{await writeState({thread_start_gate:"release"});await page.close();await host.close();}
});

const piQueueFixture=pi.replace(/ if\(v.type==='prompt'\).*\n/, `
 if(v.type==='prompt'){
  if(v.images?.length)process.exit(0);
  running=true;reply(v,{});
  const timer=setInterval(()=>{
   if(!fs.existsSync(process.env.TEST_PROTOCOL_LOG+".settle"))return;
   clearInterval(timer);running=false;
   send({type:'agent_end'});
  },20);
 }
`);
const claudeQueueFixture=claude.replace("if(v.type==='user')return", "if(v.type==='user'&&!v.message.content.some(block=>block.type==='image'))process.exit(0);\n if(v.type==='user')return");
const acpQueueFixture=acp.replace("loadSession:true","loadSession:true,promptCapabilities:{image:true}")
  .replace("if(v.method==='session/prompt'){prompt=v.id;", "if(v.method==='session/prompt'&&!v.params.prompt.some(block=>block.type==='image'))process.exit(0);\n if(v.method==='session/prompt'){prompt=v.id;");

for(const [client,fixture] of [["pi",piQueueFixture],["claude-code",claudeQueueFixture],["opencode",acpQueueFixture]] as const)
test(`${client} 待发图文按顺序投递，回执断开后重开保留原消息和后续草稿`, async ({page}) => {
  test.setTimeout(120000);
  const provider=externalProvider(client);
  const source=fixture.replace("FIXTURE_VERSION",provider.structured?.minimumVersions?.at(-1)??"1.0.0");
  const host=await sessionWorkspaceHost({client,surface:"gui",title:"原聊天"},false,false,"novel",source);
  const isPi=client==="pi";
  const prompts=async()=>(await host.wire()).flatMap(row=>{
    if(isPi&&row.type==="prompt")return [{text:row.message,image:row.images?.[0]?.data}];
    if(client==="claude-code"&&row.type==="user")return [{
      text:row.message.content.find((block:{type:string})=>block.type==="text")?.text,
      image:row.message.content.find((block:{type:string})=>block.type==="image")?.source?.data,
      thread:row.session_id,
    }];
    if(client==="opencode"&&row.method==="session/prompt")return [{
      text:row.params.prompt.find((block:{type:string})=>block.type==="text")?.text,
      image:row.params.prompt.find((block:{type:string})=>block.type==="image")?.data,
      thread:row.params.sessionId,
    }];
    return [];
  });
  const gate=path.join(host.folder,"external-wire.jsonl.settle");
  let holdStart=false;
  let startReceiptCaptured=false;
  let releaseStart!:()=>void;
  const startReceipt=new Promise<void>(resolve=>{releaseStart=resolve;});
  try {
    await connectSessionWorkspacePage(page,host);
    const chat=page.locator(".agent-chat:visible");
    const draft=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});
    const queued=chat.getByRole("list",{name:"待发消息"}).getByRole("listitem");
    await expect(draft).toBeVisible();
    await page.route("**/rpc",async route=>{
      const request=route.request().postDataJSON();
      if (!holdStart || request.method!=="agentSession" || request.args[0]!=="start")return route.continue();
      holdStart=false;
      const response=await route.fetch();
      startReceiptCaptured=true;
      await startReceipt;
      await route.fulfill({response});
    });
    holdStart=true;
    await page.getByRole("button",{name:"新建会话",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"创建会话"});
    const title=dialog.getByRole("textbox",{name:"会话名称",exact:true});
    await title.fill("待发队列");
    await expect(dialog.getByRole("button",{name:"创建",exact:true})).toBeEnabled();
    await title.press(process.platform==="darwin"?"Meta+Enter":"Control+Enter");
    await expect(dialog).toHaveCount(0);
    const original=await host.sessions.get(host.work);
    const sessionId=original.snapshot(false).session_id;
    expect(sessionId).not.toBe(host.original.session_id);
    await expect.poll(()=>startReceiptCaptured).toBe(true);
    await expect.poll(()=>original.snapshot(false).capabilities?.attachments).toBe(true);

    const names=["队首消息","后续消息","保留的第三条"];
    const imageIndex=isPi?1:0;
    for (const [index,name] of names.entries()) {
      await draft.fill(name);
      if(index===imageIndex){
        await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"固定原图.png",mimeType:"image/png",buffer:png});
        await expect(chat.getByRole("button",{name:"查看附件 固定原图.png",exact:true})).toBeVisible();
      }
      await chat.getByRole("button",{name:"连接后发送",exact:true}).click();
      await expect(queued).toHaveCount(index+1);
      await expect(draft).toBeEmpty();
    }
    const held=original.snapshot(false).queued_drafts!;
    expect(held.map(item=>item.text)).toEqual(names);
    expect(held[imageIndex].attachments).toHaveLength(1);
    expect(await prompts()).toHaveLength(0);
    releaseStart();
    await expect.poll(async()=>(await prompts()).map(row=>row.text)).toEqual(names.slice(0,1));
    expect(original.snapshot(false).state).toBe("running");
    if(isPi){
      await expect.poll(()=>original.snapshot(false).queued_drafts?.map(item=>item.id)).toEqual(held.slice(1).map(item=>item.id));
      await writeFile(gate,"");
    }else{
      const approval=chat.getByRole("button",{name:client==="claude-code"?"允许本次":"允许一次",exact:true});
      await expect(approval).toBeEnabled();
      expect(original.snapshot(false).queued_drafts?.map(item=>item.id)).toEqual(held.map(item=>item.id));
      expect(await prompts()).toHaveLength(1);
      await approval.click();
      await expect.poll(()=>original.snapshot(false).messages.find(message=>message.id===held[0].id)?.delivery).toBe("accepted");
    }
    await expect.poll(()=>original.snapshot(false).messages.find(message=>message.id===held[1].id)?.delivery).toBe("unknown");
    const dispatched=await prompts();
    expect(dispatched.map(row=>row.text)).toEqual(names.slice(0,2));
    expect(dispatched[imageIndex].image).toEqual(png.toString("base64"));
    if(!isPi)expect(dispatched.map(row=>row.thread)).toEqual(Array(2).fill(original.snapshot(false).thread_id));
    expect(original.snapshot(false).queued_drafts?.map(item=>item.id)).toEqual(held.slice(1).map(item=>item.id));
    await page.reload();
    await expect(queued).toHaveCount(2);
    await expect(queued.nth(0)).toContainText(names[1]);
    const reopened = await new AgentSessions({profile:path.join(host.folder,"profile"),emit:()=>{}})
      .get(host.work,"gui",sessionId);
    const persisted = reopened.snapshot(false);
    expect(persisted.thread_id).toBe(original.snapshot(false).thread_id);
    expect(persisted.queued_drafts).toEqual(held.slice(1));
    expect(persisted.messages.find(message=>message.id===held[1].id)?.delivery).toBe("unknown");
    await queued.nth(0).getByRole("button",{name:"放回输入框"}).click();
    await expect(page.getByText("请先核对原消息的投递结果。",{exact:true})).toBeVisible();
    await expect(draft).toBeEmpty();
    await queued.nth(1).getByRole("button",{name:"放回输入框"}).click();
    await expect(draft).toHaveText(names[2]);
    expect(original.snapshot(false).session_id).toBe(sessionId);
    expect(original.snapshot(false).queued_drafts?.[0]?.id).toBe(held[1].id);
    expect(await prompts()).toHaveLength(2);
    if(client==="claude-code"){
      const checkDelivery=chat.getByRole("button",{name:"核对投递",exact:true});
      await expect(checkDelivery).toBeEnabled();
      const sent=(await host.wire()).filter(row=>row.type==="user")[1];
      const projects=path.join(host.folder,"claude","projects");
      const logs=(await readdir(projects,{recursive:true})).filter(name=>path.basename(name)===sent.session_id+".jsonl");
      expect(logs).toHaveLength(1);
      const log=path.join(projects,logs[0]);
      const initial=JSON.parse((await readFile(log,"utf8")).split("\n")[0]);
      const receipt={type:"user",uuid:sent.uuid,parentUuid:initial.uuid,sessionId:sent.session_id,cwd:initial.cwd,message:sent.message};
      await appendFile(log,JSON.stringify({...receipt,uuid:crypto.randomUUID()})+"\n");
      await checkDelivery.click();
      await expect(checkDelivery).toBeEnabled();
      expect(original.snapshot(false).messages.find(message=>message.id===held[1].id)?.delivery).toBe("unknown");
      await appendFile(log,JSON.stringify(receipt)+"\n");
      await checkDelivery.click();
      await expect(queued).toHaveCount(0);
      expect(original.snapshot(false).messages.find(message=>message.id===held[1].id)?.delivery).toBe("accepted");
      await expect(draft).toHaveText(names[2]);
      expect(await prompts()).toHaveLength(2);
    }
  } finally {
    releaseStart();
    await page.close();
    await host.close();
  }
});

test("图片粘贴、文件拖入及长文字粘贴共用原字节，移除后图片独立发送",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"粘贴附件"});
 try{
  await connectSessionWorkspacePage(page,host);const chat=page.locator(".agent-chat:visible"),editor=chat.getByRole("textbox",{name:"发送给 Agent",exact:true});await expect(editor).toBeVisible();
  await editor.evaluate((element,data)=>{const transfer=new DataTransfer();transfer.items.add(new File([Uint8Array.from(atob(data),character=>character.charCodeAt(0))],"粘贴图片.png",{type:"image/png"}));element.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true}));},png.toString("base64"));
  await expect(chat.getByRole("button",{name:"移除附件 粘贴图片.png",exact:true})).toBeEnabled();
  await editor.evaluate(element=>{const transfer=new DataTransfer();transfer.items.add(new File(["拖入的固定原文"],"拖入资料.txt",{type:"text/plain"}));element.dispatchEvent(new DragEvent("drop",{dataTransfer:transfer,bubbles:true,cancelable:true}));});
  await expect(chat.getByRole("button",{name:"移除附件 拖入资料.txt",exact:true})).toBeEnabled();
  await editor.evaluate(element=>{const transfer=new DataTransfer();transfer.setData("text/plain","长粘贴🌿".repeat(8000));element.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true}));});
  await expect(chat.getByRole("button",{name:"移除附件 粘贴的文字.txt",exact:true})).toBeEnabled();await expect(editor).toHaveText("");
  await page.evaluate(()=>(window as any).sessionFixture.beforeClose());const saved=(await host.sessions.get(host.work)).snapshot(false);expect(saved.gui_attachments).toHaveLength(3);
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await chat.getByRole("button",{name:"移除附件 拖入资料.txt",exact:true}).click();await chat.getByRole("button",{name:"移除附件 粘贴的文字.txt",exact:true}).click();await chat.getByRole("button",{name:"发送",exact:true}).click();
  await expect.poll(async()=>(await host.sessions.get(host.work)).snapshot(false).messages.filter(message=>message.role==="user").length).toBe(1);
  const turns=(await host.wire()).filter(row=>row.method==="turn/start");expect(turns).toHaveLength(1);expect(turns[0].input).toHaveLength(1);expect(turns[0].input[0].type).toBe("localImage");
  await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  const store=new SessionAttachments(path.join(host.folder,"profile")),now=Date.now(),week=7*24*60*60*1000;
  expect(await store.sweep(now)).toBe(0);
  expect(await store.sweep(now+week-1)).toBe(0);
  expect(await store.sweep(now+week)).toBe(2);
  const original=await host.sessions.get(host.work),image=saved.gui_attachments!.find(ref=>ref.name==="粘贴图片.png")!;
  expect(await original.attachmentRequest({method:"status",attachment_id:image.attachment_id})).toMatchObject({committed:true});
 }finally{await page.close();await host.close();}
});

test("附件分块丢回执保留原文件，重试原上传沿已收偏移提交而不重复落盘",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"附件恢复"});
 try{
  await connectSessionWorkspacePage(page,host);const chat=page.locator(".agent-chat:visible");let lose=true;
  await page.route("**/rpc",async route=>{const body=route.request().postDataJSON();if(lose&&body.method==="agentSession"&&body.args[0]==="attachment"&&body.args[1].attachment_input?.method==="append"){lose=false;await route.fetch();await route.fulfill({json:{error:"原分块回执暂未送达"}});}else await route.continue();});
  await chat.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"可恢复原文件.txt",mimeType:"text/plain",buffer:Buffer.from("固定字节与原上传键🌿")});await expect(chat.getByRole("button",{name:"重试原上传",exact:true})).toBeVisible();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await chat.getByRole("button",{name:"重试原上传",exact:true}).click();await expect(chat.getByRole("button",{name:"移除附件 可恢复原文件.txt",exact:true})).toBeEnabled();await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  const uploads=host.calls.filter(call=>call.method==="agentSession"&&call.args[0]==="attachment").map(call=>call.args[1].attachment_input);expect(uploads.filter(row=>row.method==="append")).toHaveLength(1);expect(new Set(uploads.filter(row=>row.method==="begin").map(row=>row.operation_key)).size).toBe(1);
  await page.reload();
  const target=path.join(host.folder,"附件副本.txt");
  await writeFile(target,"已有副本");
  const calls:string[]=[];
  let attempt=0;
  await page.exposeFunction("fixtureSaveAttachmentCopy",(ref:unknown,bytes:number[])=>{
   attempt++;
   return saveAttachmentCopy(ref,new Uint8Array(bytes.map((byte,i)=>attempt===2&&i===0?byte^1:byte)),async name=>{
    calls.push(name);
    return attempt===1?undefined:target;
   });
  });
  await page.evaluate(()=>{
   (window as any).hetuDesktop.saveAttachmentCopy=(ref:unknown,bytes:Uint8Array)=>(window as any).fixtureSaveAttachmentCopy(ref,[...bytes]);
  });
  await chat.getByRole("button",{name:"查看附件 可恢复原文件.txt",exact:true}).click();
  const preview=page.getByRole("dialog",{name:"可恢复原文件.txt",exact:true});
  const save=preview.getByRole("button",{name:"保存附件副本",exact:true});
  await save.click();
  await expect(save).toHaveAttribute("aria-busy","false");
  expect(calls).toEqual(["可恢复原文件.txt"]);
  expect(await readFile(target,"utf8")).toBe("已有副本");
  await save.click();
  await expect(preview.getByRole("alert").filter({hasText:"附件字节与固定摘要不同。"})).toBeVisible();
  expect(calls).toHaveLength(1);
  expect(await readFile(target,"utf8")).toBe("已有副本");
  await save.click();
  await expect(preview.getByRole("status").filter({hasText:"已保存副本"})).toBeVisible();
  expect(await readFile(target,"utf8")).toBe("固定字节与原上传键🌿");
 }finally{await page.close();await host.close();}
});

test("Bot 快捷提示词沿同一角色在具名旁支只发送一次",async({page})=>{
 test.setTimeout(90000);
 const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 const control=path.join(host.folder,"control.json");
 const setGate=(gate:string)=>atomicJson(control,{unique_native_thread:true,skip_initial_retry:true,thread_start_gate:gate});
 try{
  const bot=await request(host,{method:"create",config:{name:"剧情助手",purpose:"审阅作品。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"prompt-bot"});
  const home=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"prompt-home"})).result;
  const source=(await request(host,{method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"prompt-start"})).result;
  await connectSessionWorkspacePage(page,host);
  await page.locator(".external-bot-row").click();
  const main=page.locator('.bot-main[data-pane-active="true"]');
  await main.getByRole("textbox",{name:"发送给助手",exact:true}).fill("保留主聊天的草稿");
  const title="检查动机",prompt="请核对人物动机。";
  await page.evaluate(async ({title,prompt})=>{
    const settings=(window as any).hetuDesktop.settings,current=await settings("get");
    await settings("update",{expected_revision:current.revision,patch:{terminal_quick_commands:[
      {id:"bot-review",label:title,action:"agent-prompt",client:"codex",prompt},
      {id:"bot-other",label:"其他引擎",action:"agent-prompt",client:"pi",prompt},
    ]}});
  },{title,prompt});
  await setGate("hold");
  await main.getByRole("textbox",{name:"发送给助手",exact:true}).click({button:"right"});
  await page.getByRole("menuitem",{name:"快捷命令",exact:true}).hover();
  await expect(page.getByRole("menuitem",{name:"其他引擎",exact:true})).toHaveCount(0);
  await page.getByRole("menuitem",{name:title,exact:true}).click();
  await expect(main.getByRole("tab",{name:title,exact:true})).toHaveAttribute("aria-selected","true");
  expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await setGate("release");
  const turns=async()=>(await host.wire()).filter(row=>row.method==="turn/start");
  await expect.poll(async()=>(await turns()).length).toBe(1);
  const list=await request(host,{method:"sessions",bot_id:bot.bot_ref.bot_id});
  const side=list.sessions.find((row:any)=>row.title===title);
  expect(side.is_home).toBe(false);
  expect(side.execution).toEqual({provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"});
  const receipt=await request(host,{method:"session_read",session_id:side.session_id,format:"conversation"});
  const sent=(await turns())[0];
  expect(sent.threadId).toBe(receipt.thread_id);
  expect(sent.threadId).not.toBe(source.thread_id);
  expect(sent.input[0].text).toContain("固定Bot角色：剧情助手");
  expect(sent.input[0].text).toMatch(/当前作者请求：\n请核对人物动机。$/);
  expect((await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"})).draft).toBe("保留主聊天的草稿");
 }finally{await setGate("release");await page.close();await host.close();}
});

test("Bot 的 Shell 快捷命令打开同作品的普通标签并保留原聊天", async ({page}) => {
 test.skip(process.platform !== "darwin", "使用隔离的本机 zsh 配置。");
 test.setTimeout(90000);
 const host = await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 const priorShell = process.env.HETU_SHELL_BIN, priorZdotdir = process.env.ZDOTDIR;
 try {
  const bot = await request(host,{method:"create",config:{name:"剧情助手",purpose:"审阅作品。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"shell-quick-bot"});
  const home = (await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"shell-quick-home"})).result;
  const original = (await request(host,{method:"session_start",session_id:home.session_id,generation:home.generation,operation_key:"shell-quick-start"})).result;
  await connectSessionWorkspacePage(page,host);
  const row = page.locator(".external-bot-row");
  await row.click();
  const composer = page.getByRole("textbox",{name:"发送给助手",exact:true});
  await composer.fill("保留原 Bot 草稿");
  const folder = await realpath(host.folder);
  const result = path.join(folder,"bot-shell-quick-result");
  const label = "本机检查";
  const command = "printf '%s\\n' ran >> " + "'" + result.replaceAll("'","'\\''") + "'";
  await page.evaluate(async ({label,command,work})=>{
   const settings=(window as any).hetuDesktop.settings,current=await settings("get");
   await settings("update",{expected_revision:current.revision,patch:{terminal_quick_commands:[
    {id:"bot-shell",label,command,append_enter:false,work_ref:work},
    {id:"other-shell",label:"其他作品命令",command,append_enter:false,work_ref:{...work,object_id:"other"}},
   ]}});
  },{label,command,work:host.work});
  await writeFile(path.join(folder,".zshrc"),"");
  process.env.HETU_SHELL_BIN = "/bin/zsh";
  process.env.ZDOTDIR = folder;
  const stale = async (route: import("@playwright/test").Route) => {
   const body = route.request().postDataJSON();
   const input = body.method === "agentSession" && body.args[0] === "runtime" && body.args[1].input;
   if (input?.method !== "shell_quick_command") return route.continue();
   input.generation -= 1;
   await route.continue({postData:body});
  };
  await page.route("**/rpc",stale);
  await page.getByRole("button",{name:"运行快捷命令",exact:true}).click();
  await page.getByRole("menuitem",{name:label,exact:true}).click();
  await expect(page.getByRole("alert").filter({hasText:"原 Bot 聊天已变化"}).first()).toBeVisible();
  await expect(readFile(result,"utf8")).rejects.toHaveProperty("code","ENOENT");
  expect((await host.sessions.list(host.work)).every(item=>item.title!==label)).toBe(true);
  await page.unroute("**/rpc",stale);
  await composer.click({button:"right"});
  await page.getByRole("menuitem",{name:"快捷命令",exact:true}).hover();
  await expect(page.getByRole("menuitem",{name:"其他作品命令",exact:true})).toHaveCount(0);
  await page.getByRole("menuitem",{name:label,exact:true}).click();
  const shellTab = page.getByRole("tab",{name:label,exact:true});
  await expect(shellTab).toHaveAttribute("aria-selected","true");
  await expect.poll(()=>readFile(result,"utf8").catch(()=>"")).toBe("ran\n");
  const shell = (await host.sessions.get(host.work)).snapshot(false);
  expect(shell).toMatchObject({client:"shell",surface:"tui",work_ref:host.work,terminal_connected:true});
  expect(shell.bot_context).toBeUndefined();
  expect((await request(host,{method:"sessions",bot_id:bot.bot_ref.bot_id})).sessions).toHaveLength(1);
  await row.click();
  await expect(composer).toHaveText("保留原 Bot 草稿");
  const current = await request(host,{method:"session_read",session_id:home.session_id,format:"conversation"});
  expect(current).toMatchObject({thread_id:original.thread_id,generation:original.generation,draft:"保留原 Bot 草稿"});
  expect((await host.wire()).filter(event=>event.method==="turn/start")).toHaveLength(0);
  expect(await readFile(result,"utf8")).toBe("ran\n");
 } finally {
  if(priorShell===undefined)delete process.env.HETU_SHELL_BIN;else process.env.HETU_SHELL_BIN=priorShell;
  if(priorZdotdir===undefined)delete process.env.ZDOTDIR;else process.env.ZDOTDIR=priorZdotdir;
  await page.close();
  await host.close();
 }
});

test("Bot聊天附件草稿重开后沿固定角色发送，普通事项评论保留独立文件和原线程",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const bot=await request(host,{method:"create",config:{name:"文件助手",purpose:"只处理本次固定资料。",execution:{provider_id:"codex",surface:"gui",model_id:"gpt-6.1-sol"}},operation_key:"comment-bot"}),created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"comment-home"})).result,session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"comment-start"})).result;
  await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const main=page.locator('.bot-main[data-pane-active="true"]'),editor=main.getByRole("textbox",{name:"发送给助手",exact:true});await expect(editor).toBeVisible();await editor.fill("核对聊天附件");
  await main.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"聊天参考.txt",mimeType:"text/plain",buffer:Buffer.from("聊天原附件🌿")});await expect(main.getByRole("button",{name:"移除附件 聊天参考.txt",exact:true})).toBeEnabled();await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  await page.reload();await page.locator(".external-bot-row").click();await expect(editor).toHaveText("核对聊天附件");await expect(main.getByRole("button",{name:"查看附件 聊天参考.txt",exact:true})).toBeVisible();await main.getByRole("button",{name:"发送",exact:true}).click();
  await expect.poll(async()=>(await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).conversation.messages.filter((row:any)=>row.role==="user").length).toBe(1);
  // 原协议夹具结束已提交轮次，不发送另一份输入来解除忙碌。
  const {writeFile}=await import("node:fs/promises"),path=await import("node:path");await writeFile(path.join(host.folder,"control.json"),JSON.stringify({action:"complete"}));await expect.poll(async()=>(await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"})).state).toBe("ready");
  const made=await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title:"普通附件评论",status:"working",operation_key:"comment-item"}),pane=page.getByRole("region",{name:"Bot 事项",exact:true});await page.evaluate(()=>window.dispatchEvent(new Event("focus")));await pane.getByRole("button",{name:"普通附件评论",exact:true}).click();await expect(pane.getByRole("textbox",{name:"事项评论",exact:true})).toBeVisible();
  await pane.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"评论原图.png",mimeType:"image/png",buffer:png});await expect(pane.getByRole("button",{name:"移除附件 评论原图.png",exact:true})).toBeEnabled();await page.evaluate(()=>(window as any).sessionFixture.beforeClose());await page.reload();await page.locator(".external-bot-row").click();await pane.getByRole("button",{name:"普通附件评论",exact:true}).click();await expect(pane.getByRole("button",{name:"查看附件 评论原图.png",exact:true})).toBeVisible();await pane.getByRole("button",{name:"回复事项",exact:true}).click();
  await expect(pane.getByRole("region",{name:"事项评论",exact:true}).getByRole("button",{name:"查看附件 评论原图.png",exact:true})).toBeVisible();const saved=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(saved.ask).toBeUndefined();
  const after=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(after.thread_id).toBe(session.thread_id);expect(after.conversation.messages.filter((row:any)=>row.role==="user").map((row:any)=>row.attachments?.[0].name)).toEqual(["聊天参考.txt","评论原图.png"]);expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(2);
 }finally{await page.close();await host.close();}
});

for(const surface of ["gui","tui"] as const)test(surface+" 逐题图片及文件随原事项恢复并合并一次回复，主聊天草稿保持",async({page})=>{
 test.setTimeout(180000);const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原工作面"},false,true);
 try{
  const bot=await request(host,{method:"create",config:{name:"附件助手",purpose:"核对固定附件，保留原作品与草稿。",execution:{provider_id:"codex",surface,model_id:"gpt-6.1-sol"}},operation_key:"attachment-bot"});
  const created=(await request(host,{method:"session_create",expected_ref:bot.bot_ref,chat_kind:"home",expected_home_session_id:null,operation_key:"attachment-home"})).result;
  const session=(await request(host,{method:"session_start",session_id:created.session_id,generation:created.generation,operation_key:"attachment-start"})).result;
  await request(host,{method:"session_draft",session_id:session.session_id,generation:session.generation,data:"原聊天未发送的稿🌿",operation_key:"attachment-original-draft"});
  const made=await request(host,{method:"items_add",bot_id:bot.bot_ref.bot_id,session_id:session.session_id,generation:session.generation,title:"核对附件问题",status:"needs_you",ask:{questions:[{prompt:"采用哪份形象？",options:[]},{prompt:"采用哪份文字？",options:[]}]},operation_key:"attachment-item"});
  const open=async(initial=false)=>{if(initial)await connectSessionWorkspacePage(page,host);await page.locator(".external-bot-row").click();const pane=page.getByRole("region",{name:"Bot 事项",exact:true});await pane.getByRole("button",{name:"核对附件问题",exact:true}).click();await expect(pane.getByRole("textbox",{name:"事项评论",exact:true})).toBeVisible();return pane;};
  let pane=await open(true);const box=()=>pane.getByRole("textbox",{name:"事项评论",exact:true});
  await box().fill("使用这张人物图");await pane.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"逐题人物.png",mimeType:"image/png",buffer:png});await expect(pane.getByRole("button",{name:"移除附件 逐题人物.png",exact:true})).toBeEnabled();await box().press("Enter");
  await expect(box()).toHaveText("");await expect(pane.getByLabel("事项问题",{exact:true}).getByRole("button",{name:"查看附件 逐题人物.png",exact:true})).toBeVisible();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await page.evaluate(()=>(window as any).sessionFixture.beforeClose());
  const pending=await author(page,{method:"items_answers_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});
  const draftAttachment=pending.entries[0].attachments[0][0];
  const attachmentStore=new SessionAttachments(path.join(host.collaboration,"sessions","generic","profile"));
  const manifest=path.join(attachmentStore.root,draftAttachment.attachment_id,"upload.json");
  const future=Date.now()+8*24*60*60*1000;
  expect(JSON.parse(await readFile(manifest,"utf8"))).toMatchObject({version:3,retained:true,desktops:[{path:await realpath(path.join(host.folder,"profile"))}]});
  expect(await attachmentStore.sweep(future,host.itemAttachmentReferences)).toBe(0);
  await page.reload();pane=await open();await expect(pane.getByLabel("事项问题",{exact:true})).toContainText("使用这张人物图");
  await box().fill("使用这份固定文字");await pane.getByLabel("选择聊天附件",{exact:true}).setInputFiles({name:"逐题文字.txt",mimeType:"text/plain",buffer:Buffer.from("固定参考内容🌿")});await expect(pane.getByRole("button",{name:"移除附件 逐题文字.txt",exact:true})).toBeEnabled();await box().press("Enter");
  await expect.poll(async()=>(await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id})).ask_state.answers).toEqual(["使用这张人物图","使用这份固定文字"]);
  const saved=await author(page,{method:"items_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id});expect(saved.ask_state.answer_attachments.map((refs:any[])=>refs[0].name)).toEqual(["逐题人物.png","逐题文字.txt"]);
  const chat=await request(host,{method:"session_read",session_id:session.session_id,format:"conversation"});expect(chat.draft).toBe("原聊天未发送的稿🌿");expect(chat.thread_id).toBe(session.thread_id);expect(chat.conversation.messages.find((message:any)=>message.role==="user").attachments).toHaveLength(2);
  const turns=(await host.wire()).filter(row=>row.method==="turn/start");expect(turns).toHaveLength(1);expect(turns[0].input.filter((part:any)=>part.type==="localImage")).toHaveLength(1);
  expect((await author(page,{method:"items_answers_get",bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id})).entries).toEqual([]);
  const target={bot_id:bot.bot_ref.bot_id,item_id:made.result.item_ref.item_id};
  const retained=await host.itemAttachmentReferences([target]);
  expect(retained.has(draftAttachment.attachment_id)).toBe(true);
  const bytes=Buffer.from("不再引用的附件");
  const upload=await author(page,{...target,method:"items_attachment_begin",name:"移除.txt",mime_type:"text/plain",byte_length:bytes.length,sha256:createHash("sha256").update(bytes).digest("hex"),operation_key:"removed-begin"});
  await author(page,{...target,method:"items_attachment_append",attachment_id:upload.attachment_id,offset:0,data:bytes.toString("base64"),operation_key:"removed-append"});
  const committed=await author(page,{...target,method:"items_attachment_commit",attachment_id:upload.attachment_id,operation_key:"removed-commit"});
  const current=await author(page,{method:"items_draft_get",...target});
  const draft=await author(page,{method:"items_draft_put",...target,text:"原草稿",attachments:[committed.attachment],expected_revision:current.revision,operation_key:"removed-save"});
  await author(page,{method:"items_draft_put",...target,text:"",attachments:[],expected_revision:draft.revision,operation_key:"removed-clear"});
  expect(await attachmentStore.sweep(future,host.itemAttachmentReferences)).toBe(0);
  expect(await attachmentStore.sweep(future+7*24*60*60*1000,host.itemAttachmentReferences)).toBe(1);
  expect((await author(page,{...target,method:"items_attachment_status",attachment_id:draftAttachment.attachment_id})).committed).toBe(true);
 }finally{await page.close();await host.close();}
});
