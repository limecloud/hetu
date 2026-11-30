import {test} from "@playwright/test";
import {expect} from "./fixtures/prompt.ts";
import {writeFile} from "node:fs/promises";
import {openCodexConversation} from "./fixtures/codex-conversation.ts";
import {closeApplication} from "./navigation.ts";

test("桌面混合会话与章节标签连续排列，切换、临时标签保留和未保存稿关闭仍归原Owner",async({},info)=>{
 test.setTimeout(180000);const r=await openCodexConversation(info.outputDir),pane=r.page.locator(".execution-pane").first(),measurements:any[]=[];
 try{
  const original=await r.get();await r.input.fill("保留原会话的未发送稿🌿");
  await r.page.evaluate(async()=>{const settings=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:settings.revision,patch:{autosave:false}});});
  await pane.getByRole("button",{name:"作品目录",exact:true}).click();const directory=r.page.getByRole("complementary",{name:"作品目录",exact:true});
  await directory.getByRole("button",{name:"第一章 灯塔",exact:true}).click();const chapter=pane.locator('.agent-content-tabs [role="tab"]').first(),session=pane.locator('.execution-tab [role="tab"]').first(),editor=pane.locator(".agent-content-document:visible .cm-content");
  await expect(editor).toBeVisible();await expect(chapter).toHaveCSS("font-style","italic");
  for(const appearance of ["light","dark"] as const){
   const settings=await r.page.evaluate(()=>window.hetuDesktop.settings("get"));await r.page.evaluate(({revision,appearance})=>window.hetuDesktop.settings("update",{expected_revision:revision,patch:{appearance}}),{revision:settings.revision,appearance});
   for(const width of [2560,1200,520,360]){
    await r.page.setViewportSize({width,height:850});await chapter.click();await expect(editor).toBeVisible();
    const geometry=await pane.evaluate(node=>{
     const session=node.querySelector<HTMLElement>('.execution-tab [role="tab"]')!,chapter=node.querySelector<HTMLElement>('.agent-content-tabs [role="tab"]')!,track=node.querySelector<HTMLElement>('.execution-tab-track')!;
     const rect=(element:HTMLElement)=>{const b=element.getBoundingClientRect();return {x:b.x,y:b.y,width:b.width,height:b.height,right:b.right};},s=rect(session.parentElement!),c=rect(chapter.parentElement!),label=chapter.querySelector("span")!.getBoundingClientRect();
     return {session:s,chapter:c,gap:c.x-s.right,track:rect(track),label_offset:label.x-c.x,session_font:getComputedStyle(session).fontSize,chapter_font:getComputedStyle(chapter).fontSize,chapter_weight:getComputedStyle(chapter).fontWeight,chapter_align:getComputedStyle(chapter).justifyContent,header_overflow:node.querySelector("header")!.scrollWidth-node.querySelector("header")!.clientWidth,page_overflow:document.documentElement.scrollWidth-innerWidth};
    });
    measurements.push({appearance,width,...geometry});
    expect(Math.abs(geometry.gap)).toBeLessThanOrEqual(1);expect(geometry.session.width).toBeGreaterThanOrEqual(144);expect(geometry.session.width).toBeLessThanOrEqual(300);expect(geometry.chapter.width).toBeGreaterThanOrEqual(144);expect(geometry.chapter.width).toBeLessThanOrEqual(300);
    expect(geometry.session.y).toBe(geometry.chapter.y);expect(geometry.session.height).toBe(geometry.chapter.height);expect(geometry.chapter_font).toBe(geometry.session_font);expect(geometry.chapter_weight).toBe("400");expect(geometry.chapter_align).toBe("flex-start");expect(geometry.label_offset).toBeLessThan(35);expect(geometry.header_overflow).toBeLessThanOrEqual(1);expect(geometry.page_overflow).toBeLessThanOrEqual(1);
    await r.page.screenshot({path:info.outputPath("mixed-"+appearance+"-"+width+".png")});
   }
  }
  await r.page.setViewportSize({width:1200,height:850});await chapter.dblclick();await expect(chapter).toHaveCSS("font-style","normal");
  await editor.press("End");await r.page.keyboard.type("标签修正后仍保留的未保存文字🌿");const retained=await editor.elementHandle();
  await session.click();await expect(r.input).toHavePromptText("保留原会话的未发送稿🌿");await chapter.click();await expect(editor).toContainText("标签修正后仍保留的未保存文字🌿");expect(await retained!.evaluate(node=>node.isConnected)).toBe(true);
  await chapter.focus();await chapter.press("Home");await expect(session).toBeFocused();await session.press("Enter");await expect(session).toHaveAttribute("aria-selected","true");await session.press("End");await expect(chapter).toBeFocused();await chapter.press("Enter");await expect(editor).toBeVisible();
  await editor.focus();await editor.press((process.platform==="darwin"?"Meta":"Control")+"+w");const close=r.page.getByRole("dialog",{name:"关闭文稿",exact:true});await expect(close).toBeVisible();await close.getByRole("button",{name:"取消",exact:true}).click();await expect(editor).toContainText("标签修正后仍保留的未保存文字🌿");
  await editor.press((process.platform==="darwin"?"Meta":"Control")+"+w");await close.getByRole("button",{name:"保留恢复稿",exact:true}).click();await expect(session).toHaveAttribute("aria-selected","true");await expect(r.input).toHavePromptText("保留原会话的未发送稿🌿");
  const current=await r.get();expect(current.session_id).toBe(original.session_id);expect(current.thread_id).toBe(original.thread_id);expect(current.generation).toBe(original.generation);expect((await r.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  await writeFile(info.outputPath("acceptance.json"),JSON.stringify({state:"passed",measurements,source_or_packaged:process.env.HETU_PACKAGED_APP?"packaged":"source",mixed_track_contiguous:true,preview_promoted:true,original_editor_retained:true,close_cancel_and_draft_recovery:true,original_session_and_draft:true,model_turns:0},null,2)+"\n");
 }catch(error){await r.page.screenshot({path:info.outputPath("failure.png")}).catch(()=>{});await writeFile(info.outputPath("failure.json"),JSON.stringify({error:(error as Error).message,measurements},null,2));throw error;}
 finally{await closeApplication(r.application);}
});
