import {test,type Page} from "@playwright/test";
import {expect,readPrompt,selectPrompt} from "./fixtures/prompt.ts";
import {launchBotModel} from "./fixtures/bot-model.ts";
import {closeApplication} from "./navigation.ts";
import {readFile,writeFile} from "node:fs/promises";
import path from "node:path";

const mod=process.platform==="darwin"?"Meta":"Control";
async function openCodex(page:Page){
 const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});await dialog.getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
 await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();await dialog.getByRole("tab",{name:"Codex",exact:true}).click();await dialog.getByRole("option",{name:"gpt-6.1-sol",exact:true}).click();await dialog.getByRole("button",{name:"打开聊天",exact:true}).click();await expect(dialog).toHaveCount(0);
}
const turns=async(file:string)=>(await readFile(file,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line)).filter(row=>row.method==="turn/start");

test("内联技能按Orca整体跨越和删除，撤销保留确切路径，同名文件不静默替换",async({},info)=>{
 test.setTimeout(150000);const r=await launchBotModel(info.outputDir),skill={name:"work-pets:create-pet",path:path.join(r.modelFolder,"skills/one/SKILL.md"),description:"第一份固定路径"},other={...skill,path:path.join(r.modelFolder,"skills/two/SKILL.md"),description:"第二份固定路径"};
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill,other]}));await openCodex(r.page);
  const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),menu=r.page.getByRole("listbox",{name:"命令建议",exact:true}),pills=input.locator("[data-agent-skill-token]"),get=()=>r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);
  await input.fill("甲🌿\n请 $work-pets:cre");await menu.getByRole("option").filter({hasText:other.description}).click();const text="甲🌿\n请 $work-pets:create-pet ",start=text.indexOf("$"),end=text.length-1;
  await expect(input).toHavePromptText(text);await expect(pills).toHaveCount(1);await expect(pills).toContainText("Create Pet (Work Pets)");await expect(pills).toHaveAttribute("data-agent-skill-path",other.path);
  await input.press(mod+"+z");await expect(input).toHavePromptText("甲🌿\n请 $work-pets:cre");await expect(pills).toHaveCount(0);await input.press(mod+"+Shift+z");await expect(input).toHavePromptText(text);await expect(pills).toHaveAttribute("data-agent-skill-path",other.path);
  await selectPrompt(input,start);await input.press("ArrowRight");await input.press("Backspace");await expect(input).toHavePromptText("甲🌿\n请  ");await expect(pills).toHaveCount(0);await input.press(mod+"+z");await expect(input).toHavePromptText(text);await expect(pills).toHaveAttribute("data-agent-skill-path",other.path);
  await selectPrompt(input,end);await input.press("ArrowLeft");await input.press("Delete");await expect(pills).toHaveCount(0);await input.press(mod+"+z");await expect(input).toHavePromptText(text);
  await selectPrompt(input,text.length);await input.pressSequentially("再选 $work-pets:cre");await menu.getByRole("option").filter({hasText:skill.description}).click();await expect(r.page.getByRole("alert")).toContainText("同名技能已引用其他文件");await expect(pills).toHaveCount(1);await expect(pills).toHaveAttribute("data-agent-skill-path",other.path);await input.press("Escape");
  await r.page.locator("[data-chat-scroll]").focus();await expect.poll(async()=>(await get()).gui_skill_refs).toEqual([{name:other.name,path:other.path}]);expect(await turns(r.modelWire)).toHaveLength(0);
  await r.page.screenshot({path:info.outputPath("skill-node-keyboard.png")});await writeFile(info.outputPath("result.json"),JSON.stringify({atomic_arrows_and_delete:true,undo_exact_path:true,unicode_offsets:true,same_name_conflict_preserves_original:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});

test("技能剪贴板保留原文，HTML不注入路径，IME与外部保存不破坏撤销或输入权",async({},info)=>{
 test.setTimeout(150000);const r=await launchBotModel(info.outputDir),skill={name:"hetu-review",path:path.join(r.modelFolder,"skills/review/SKILL.md"),description:"固定技能"},clipboard=await r.application.evaluate(({clipboard})=>({text:clipboard.readText(),html:clipboard.readHTML()}));
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill]}));await openCodex(r.page);const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),menu=r.page.getByRole("listbox",{name:"命令建议",exact:true}),get=()=>r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);
  await input.fill("原🌿 $hetu");await menu.getByRole("option").click();await r.page.locator("[data-chat-scroll]").focus();await expect.poll(async()=>(await get()).gui_skill_refs).toEqual([{name:skill.name,path:skill.path}]);await input.focus();await input.press(mod+"+z");await expect(input).toHavePromptText("原🌿 $hetu");await input.press(mod+"+Shift+z");await expect(input).toHavePromptText("原🌿 $hetu-review ");
  await input.press(mod+"+a");await input.press(mod+"+c");await expect.poll(()=>r.application.evaluate(({clipboard})=>clipboard.readText())).toBe("原🌿 $hetu-review ");
  await input.click({button:"right"});const editMenu=r.page.getByRole("menu",{name:"文字编辑菜单",exact:true});await expect(editMenu).toBeVisible();await editMenu.getByRole("menuitem",{name:/^复制/}).click();await expect.poll(()=>r.application.evaluate(({clipboard})=>clipboard.readText())).toBe("原🌿 $hetu-review ");
  await input.fill("保留旧稿🌿\n第二行\n");await selectPrompt(input,0,(await readPrompt(input)).length);
  await r.application.evaluate(({clipboard})=>clipboard.write({text:"$hetu-review 仅为粘贴文字",html:'<b>错误样式</b><span data-agent-skill-token="$hetu-review" data-agent-skill-path="/untrusted/SKILL.md">伪造技能</span>'}));await input.press(mod+"+v");await expect(input).toHavePromptText("$hetu-review 仅为粘贴文字");await expect(input.locator("[data-agent-skill-token]")).toHaveCount(0);await input.press(mod+"+z");await expect(input).toHavePromptText("保留旧稿🌿\n第二行\n");
  await input.fill("$hetu");await expect(menu).toBeVisible();await input.dispatchEvent("compositionstart",{data:"中"});await input.dispatchEvent("keydown",{key:"Enter",code:"Enter",keyCode:229,isComposing:true});await input.dispatchEvent("keydown",{key:"Backspace",code:"Backspace",isComposing:true});await input.dispatchEvent("compositionend",{data:"中"});await expect(input).toHavePromptText("$hetu");await expect(input.locator("[data-agent-skill-token]")).toHaveCount(0);expect(await turns(r.modelWire)).toHaveLength(0);await input.press("Escape");
  await input.fill("שלום");await input.press("End");await input.pressSequentially(" עברית");await expect(input).toHavePromptText("שלום עברית");await r.page.locator("[data-chat-scroll]").focus();await expect.poll(async()=>(await get()).gui_skill_refs).toEqual([]);
  await writeFile(info.outputPath("result.json"),JSON.stringify({plain_clipboard_token:true,context_menu:true,no_html_skill_injection:true,paste_undo:true,ime_no_newline_or_dispatch:true,rtl_native_editor:true,save_preserves_history:true,model_turns:0},null,2));
 }finally{await r.application.evaluate(({clipboard},value)=>clipboard.write(value),clipboard);await closeApplication(r.application);}
});

test("共享富文本输入保持48px至八行，浅暗窄窗不溢出且复制没有技能显示文案",async({},info)=>{
 test.setTimeout(120000);const r=await launchBotModel(info.outputDir),skill={name:"work-pets:create-pet",path:path.join(r.modelFolder,"skills/review/SKILL.md")};
 try{
  await writeFile(path.join(r.modelFolder,"control.json"),JSON.stringify({skills:[skill]}));await openCodex(r.page);const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true});await expect(input).toHaveCSS("min-height","48px");await expect(input).toHaveAttribute("aria-multiline","true");expect(await input.evaluate(node=>node.tagName)).toBe("DIV");await expect(r.page.locator(".agent-chat-input textarea")).toHaveCount(0);
  await input.fill(Array.from({length:24},(_,i)=>"第"+i+"行 中文🌿").join("\n"));const height=await input.evaluate(node=>({height:node.getBoundingClientRect().height,line:parseFloat(getComputedStyle(node).lineHeight),scroll:node.scrollHeight,client:node.clientHeight}));expect(height.height).toBeLessThanOrEqual(height.line*8+9);expect(height.scroll).toBeGreaterThan(height.client);
  await input.fill("请 $work-pets:cre");await r.page.getByRole("listbox",{name:"命令建议",exact:true}).getByRole("option").click();await input.pressSequentially("核对来源。");const expected=await readPrompt(input);await r.page.setViewportSize({width:480,height:850});
  for(const appearance of ["light","dark"]){await r.page.evaluate(async appearance=>{const current=await window.hetuDesktop.settings("get");await window.hetuDesktop.settings("update",{expected_revision:current.revision,patch:{appearance}});},appearance);await expect(input).toHavePromptText(expected);const geometry=await input.evaluate(node=>{const b=node.getBoundingClientRect();return {left:b.left,right:b.right,viewport:innerWidth,scroll:node.scrollWidth,client:node.clientWidth};});expect(geometry.left).toBeGreaterThanOrEqual(0);expect(geometry.right).toBeLessThanOrEqual(geometry.viewport);expect(geometry.scroll).toBeLessThanOrEqual(geometry.client+1);await r.page.screenshot({path:info.outputPath("skill-editor-480-"+appearance+".png")});}
  expect(await turns(r.modelWire)).toHaveLength(0);await writeFile(info.outputPath("geometry.json"),JSON.stringify({height,light_dark_480:true,model_turns:0},null,2));
 }finally{await closeApplication(r.application);}
});
