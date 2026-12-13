import {test,expect} from "@playwright/test";
import {sessionWorkspaceHost,connectSessionWorkspacePage} from "./session-workspace-host.ts";

test("提示词粘贴和代码围栏回车不误发",async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"输入检查"});
  try{
    await connectSessionWorkspacePage(page,host);
    const input=page.locator(".agent-prompt-editor:visible").first();
    const paste=(text:string)=>input.evaluate((node,text)=>{const data=new DataTransfer();data.setData("text/plain",text);node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));},text);
    await input.focus();await paste("甲\u200b乙\u202e\u{E0061}👩‍💻");await expect(input).toHaveText("甲乙👩‍💻");
    await input.selectText();await paste("\u200b");await expect(input).toHaveText("甲乙👩‍💻");
    const markdown=["# 场次","","- **开场** *镜头* `对白` [来源](原文)","","> 对照","","```js","const x=1","```"];
    markdown.push("```jsx","<Panel />","```","```tsx","<View />","```","```html",'<section title="x">',"```","```css","a { color: red }","```");
    await input.selectText();await paste(markdown.join("\n"));
    await expect(input.locator(".prompt-md-code.tok-typeName")).toHaveText(["Panel","View","section","a"]);
    await input.press("ControlOrMeta+Home");await page.keyboard.insertText("前文");
    await expect(input.locator(".prompt-md-code.tok-propertyName")).toHaveText(["title","color"]);
    await input.press("ControlOrMeta+z");
    await expect(input.locator(".prompt-md-strong").filter({hasText:"开场"})).toBeVisible();
    await expect(input.locator(".prompt-md-emphasis").filter({hasText:"镜头"})).toBeVisible();
    for(const style of ["heading","link","bullet"])await expect(input.locator(".prompt-md-"+style).first()).toBeVisible();
    await expect(input.locator(".prompt-md-code.tok-keyword")).toHaveText("const");
    await expect(input.locator(".prompt-md-code.tok-number")).toHaveText("1");
    const toggle=(enabled:boolean)=>page.evaluate(async composer_markdown=>{
      const settings=(window as any).hetuDesktop.settings;
      const current=await settings("get");
      await settings("update",{expected_revision:current.revision,patch:{agent_session:{composer_markdown}}});
    },enabled);
    await toggle(false);
    await expect(input.locator(".tok-keyword")).toHaveCount(0);
    await expect(input.locator(".prompt-md-strong")).toHaveCount(0);
    expect(await input.locator("p").allTextContents()).toEqual(markdown);
    await toggle(true);
    await expect(input.locator(".prompt-md-strong").filter({hasText:"开场"})).toBeVisible();
    expect(await input.locator("p").allTextContents()).toEqual(markdown);
    await input.press("ControlOrMeta+z");await expect(input).toHaveText("甲乙👩‍💻");
    for(const [text,marker] of [["- [x] 已完成","- [ ] "],["09) 核对","10) "],["01. 开篇","02. "]]){
      await input.fill(text);await input.press("End");await input.press("Shift+Enter");
      await expect.poll(()=>input.textContent()).toBe(text+marker);
      await input.press("Shift+Enter");await expect.poll(()=>input.textContent()).toBe(text);
    }
    await input.press("ControlOrMeta+a");await paste("1. 甲\n2. 乙\n3. 丙");
    await input.locator("p").nth(1).click();await input.press("End");await input.press("Tab");
    await expect.poll(()=>input.locator("p").allTextContents()).toEqual(["1. 甲","   1. 乙","2. 丙"]);
    await input.press("Shift+Tab");await page.keyboard.insertText("字");
    await expect.poll(()=>input.locator("p").allTextContents()).toEqual(["1. 甲","2. 乙字","3. 丙"]);
    await input.press("ControlOrMeta+a");await paste("8. 甲\n9. ```\n   3. code\n   ```\n10. 乙");
    await input.locator("p").first().click();await input.press("End");await input.press("Shift+Enter");
    await page.keyboard.insertText("插入");
    await expect.poll(()=>input.locator("p").allTextContents()).toEqual(["8. 甲","9. 插入","10. ```","    3. code","    ```","11. 乙"]);
    await input.fill("- ```js");await input.press("End");await input.press("Enter");
    await expect.poll(()=>input.textContent()).toBe("- ```js  ");
    await page.keyboard.insertText("code");
    for(let i=0;i<3;i++)await input.press("Enter");
    await expect.poll(()=>input.textContent()).toBe("- ```js  code  ```");
    for(const fence of ["```","~~~"]){
      await input.fill(fence+"ts");await input.press("End");await input.press("Enter");await page.keyboard.insertText("正文");
      await expect(input).toHaveText(fence+"ts正文");
    }
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
    await input.press("Enter");await page.keyboard.insertText("  缩进");await input.press("Enter");
    await expect.poll(()=>input.textContent()).toMatch(/缩进  $/);
    await page.keyboard.insertText("~~~");await input.press("Enter");
    await expect.poll(async()=>(await host.wire()).filter(row=>row.method==="turn/start").length).toBe(1);
  }finally{await page.close();await host.close();}
});

test("长草稿局部排版，组词确认后更新删除线和强调",async({page})=>{
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"长稿输入"});
  try{
    await connectSessionWorkspacePage(page,host);
    const input=page.locator(".agent-prompt-editor:visible").first();
    const lines=["**"+"a".repeat(34000)+"**","","~原文~ ~~删去~~","```ts","const a=1","","const b=2","```","**保留**",""];
    await input.focus();
    await page.keyboard.insertText(lines[0]);
    const paste=(value:string)=>input.evaluate((node,text)=>{const data=new DataTransfer();data.setData("text/plain",text);node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));},value);
    await paste("\n"+lines.slice(1).join("\n"));
    await expect(input.locator("p").first().locator(".prompt-md-strong")).toHaveCount(0);
    await expect(input.locator(".prompt-md-strike").filter({hasText:"删去"})).toHaveCSS("text-decoration-line","line-through");
    await expect(input.locator(".prompt-md-strike").filter({hasText:"原文"})).toHaveCount(0);
    await expect(input.locator(".tok-keyword")).toHaveText(["const","const"]);
    await expect(input.locator(".prompt-md-strong").filter({hasText:"保留"})).toHaveCount(1);
    await input.dispatchEvent("compositionstart");
    await page.keyboard.insertText("**组");
    await page.keyboard.insertText("词**");
    const styled=input.locator(".prompt-md-strong").filter({hasText:"组词"});
    await expect(input.locator("p").last()).toHaveText("**组词**");
    await expect(styled).toHaveCount(0);
    await input.dispatchEvent("compositionend");
    await expect(styled).toHaveCount(1);
    expect(await input.locator("p").allTextContents()).toEqual([...lines.slice(0,-1),"**组词**"]);
    const tail=input.locator("p").last();
    await tail.selectText();await paste("**组词**");
    await expect(styled).toHaveCount(1);
    await input.press("End");await input.press("Backspace");
    await expect(styled).toHaveCount(0);
    await expect(input.locator(".prompt-md-strike").filter({hasText:"删去"})).toHaveCount(1);
    await input.press("ControlOrMeta+z");await expect(tail).toHaveText("**组词**");await expect(styled).toHaveCount(1);
    await expect(input.locator(".tok-keyword")).toHaveText(["const","const"]);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
});

test("提示词路径和块标记在排版与编辑之间保留原文",async({page})=>{
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"段落排版"});
  try{
    await connectSessionWorkspacePage(page,host);
    const input=page.locator(".agent-prompt-editor:visible").first();
    const lines=["# 甲","## 乙","#### 丙","","> > 引用","> 第二行","","---","","- 条目","","下划线","===","","edit src/__init__.py, [__init__.py](x), __icon__.webmanifest, src/*.ts or lib/*.js, but (_src/app.ts_) is"];
    await input.focus();
    await input.evaluate((node,text)=>{const data=new DataTransfer();data.setData("text/plain",text);node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));},lines.join("\n"));
    await expect(input.locator(".prompt-md-strong")).toHaveCount(0);
    await expect(input.locator(".prompt-md-emphasis").filter({hasText:/[^_]/})).toHaveText("src/app.ts");
    const sizes=await input.locator(".prompt-md-heading").evaluateAll(nodes=>nodes.map(node=>parseFloat(getComputedStyle(node).fontSize)));
    expect(sizes).toHaveLength(4);expect(sizes[0]).toBeGreaterThan(sizes[1]);expect(sizes[1]).toBeGreaterThan(sizes[2]);expect(sizes[3]).toBe(sizes[0]);
    await expect(input.locator(".prompt-md-quote")).toHaveCount(2);
    for(const style of ["prefix","separator","bullet"]){
      const marker=input.locator(".prompt-md-"+style).first();
      await expect(marker).toHaveCSS("font-size","0px");
      await marker.locator("..").click();await input.press("Home");
      await expect(marker).not.toHaveCSS("font-size","0px");
      await input.press("ControlOrMeta+End");
    }
    expect(await input.locator("p").allTextContents()).toEqual(lines);
    await input.press("ControlOrMeta+a");await input.press("ArrowLeft");
    await expect.poll(()=>input.evaluate(node=>{
      const selection=node.ownerDocument.getSelection();
      if(!selection?.rangeCount||!node.contains(selection.anchorNode))return -1;
      const range=selection.getRangeAt(0).cloneRange();
      range.setStart(node,0);return range.toString().length;
    })).toBe(0);
    await input.evaluate(node=>{const data=new DataTransfer();data.setData("text/plain","```\n");node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));});
    await expect(input.locator("p").first()).toHaveText("```");
    await expect(input.locator(".prompt-md-heading")).toHaveCount(0);
    await input.press("ControlOrMeta+z");await expect(input.locator(".prompt-md-heading")).toHaveCount(4);
    expect(await input.locator("p").allTextContents()).toEqual(lines);
  }finally{await page.close();await host.close();}
});

test("连续编辑的增量样式与完整重绘逐项一致",async({page})=>{
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"增量排版"});
  try{
    await connectSessionWorkspacePage(page,host);
    const input=page.locator(".agent-prompt-editor:visible").first();
    await input.focus();
    const result=await input.evaluate(node=>{
      const editor=(node as any).editor;
      const plugin=editor.state.plugins.find((p:any)=>p.key.startsWith("promptMarkdown$"));
      const doc=editor.schema.nodeFromJSON({type:"doc",content:["# 场次","**甲**和_乙_","","- [ ] 复核","", "```js","const a=1","```","","~~~ts","let b=2","~~~","","> 引用","---","尾段"].map(text=>({type:"paragraph",content:text?[{type:"text",text}]:[]}))});
      // 单独运行排版插件，避免将随机编辑写入实际会话草稿。
      const fresh=(doc:any)=>editor.state.constructor.create({doc,plugins:[plugin]});
      const drawn=(state:any)=>plugin.getState(state).styles.find().map((d:any)=>[d.from,d.to,d.type.attrs?.class??d.spec.key].join(" ")).sort();
      let state=fresh(doc),seed=1234,styled=0;
      const next=(limit:number)=>(seed=seed*16807%2147483647)%limit;
      const parts=["正文","_","**","`","~~~","```","- [ ] ","# ","> ","---","\t"];
      const prior=plugin.getState(state).painted;
      state=state.apply(state.tr.insertText("开头",3));
      const ids=new Set([...prior.values()].filter((b:any)=>b.code).map((b:any)=>b.id));
      const reused=[...plugin.getState(state).painted.values()].filter((b:any)=>ids.has(b.id)).length;
      for(let i=0;i<300;i++){
        const line=next(state.doc.childCount);
        let pos=1;
        for(let j=0;j<line;j++)pos+=state.doc.child(j).nodeSize;
        const size=state.doc.child(line).content.size,at=next(size+1);pos+=at;
        const tr=state.tr;
        if(at<size&&next(3)===0)tr.delete(pos,pos+Math.min(size-at,1+next(3)));
        else tr.insertText(parts[next(parts.length)],pos);
        if(next(5)===0)tr.split(tr.mapping.map(pos));
        if(next(13)===0)tr.replaceWith(0,tr.doc.content.size,tr.doc.content);
        state=state.apply(tr);
        const actual=drawn(state),full=drawn(fresh(state.doc));
        if(JSON.stringify(actual)!==JSON.stringify(full))return {i,actual,full};
        if(full.length)styled++;
      }
      return {styled,reused};
    });
    expect(result).toMatchObject({reused:2});expect(result.styled).toBeGreaterThan(200);
  }finally{await page.close();await host.close();}
});

test("长稿行样式降级仍保留原文与着色，撤销后恢复围栏",async({page})=>{
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"长稿排版"});
  try{
    await connectSessionWorkspacePage(page,host);
    const input=page.locator(".agent-prompt-editor:visible").first();
    const paste=(text:string)=>input.evaluate((node,text)=>{const data=new DataTransfer();data.setData("text/plain",text);node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));},text);
    const start=["**正文**","","```js","const a=1","```",""];
    await input.focus();await paste(start.join("\n"));
    const language=input.locator(".prompt-md-language"),keywords=input.locator(".tok-keyword");
    await expect(language).toHaveCount(1);
    const lines=Array.from({length:330},()=>"# 段落\n").join("\n");
    await paste(lines);
    await expect(language).toHaveCount(0);
    await expect(input.locator(".prompt-md-heading,.prompt-md-prefix,.prompt-md-line")).toHaveCount(0);
    await expect(input.locator(".prompt-md-strong").filter({hasText:"正文"})).toHaveCount(1);
    await expect(keywords).toHaveText("const");
    expect(await input.locator("p").allTextContents()).toEqual((start.join("\n")+lines).split("\n"));
    await input.press("ControlOrMeta+z");await expect(language).toHaveCount(1);
    expect(await input.locator("p").allTextContents()).toEqual(start);
    const moveToStart=()=>input.evaluate(node=>(node as any).editor.commands.setTextSelection(1));
    await moveToStart();
    await paste("```js\n//"+"x".repeat(4090)+"\n```\n\n");
    await expect(language).toHaveCount(2);await expect(keywords).toHaveCount(0);
    await input.press("ControlOrMeta+z");await expect(keywords).toHaveText("const");
    await moveToStart();await input.press("a");
    await expect(language).toHaveCount(1);await expect(keywords).toHaveText("const");
  }finally{await page.close();await host.close();}
});

test("提示词任务框和围栏语言只修改对应原文",async({page})=>{
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"输入标记"});
  try{
    await connectSessionWorkspacePage(page,host);
    const input=page.locator(".agent-prompt-editor:visible").first();
    const lines=["- [ ] **修订**","","```js title=demo","const a=1","```",""];
    await input.focus();
    await input.evaluate((node,text)=>{const data=new DataTransfer();data.setData("text/plain",text);node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));},lines.join("\n"));
    const marker=input.locator(".prompt-md-delimiter").first();
    await expect(marker).toHaveCSS("font-size","0px");
    await input.locator(".prompt-md-strong").filter({hasText:"修订"}).click();
    await expect(marker).not.toHaveCSS("font-size","0px");
    await input.press("ControlOrMeta+End");
    await input.locator(".prompt-md-task").click();
    await expect(input.locator("p").first()).toHaveText("- [x] **修订**");
    await input.press("ControlOrMeta+z");
    const language=input.getByRole("button",{name:"代码语言"}),search=page.getByRole("combobox",{name:"搜索代码语言"});
    await language.press("Enter");await expect(search).toBeFocused();
    await search.fill("zzz");await search.press("Enter");await expect(page.getByText("没有匹配的语言")).toBeVisible();
    await search.press("Escape");await expect(language).toBeFocused();
    await language.click();await search.fill("script");await search.press("ArrowDown");await search.press("Enter");
    await expect(input.locator("p").nth(2)).toHaveText("```ts title=demo");
    await expect(input).toBeFocused();
    await language.click();await page.getByRole("option",{name:"纯文本"}).click();
    await expect(input.locator("p").nth(2)).toHaveText("```text title=demo");
    await language.click();await search.fill("js");await search.press("Enter");
    await expect(input.locator("p").nth(2)).toHaveText("```js title=demo");
    await input.press("ControlOrMeta+z");
    await input.press("ControlOrMeta+z");
    await input.press("ControlOrMeta+z");
    expect(await input.locator("p").allTextContents()).toEqual(lines);
    await language.click();await search.fill("ruby");
    await input.evaluate(node=>{const data=new DataTransfer();data.setData("text/plain","新稿");node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));});
    await expect(search).toHaveCount(0);
    await input.press("ControlOrMeta+z");
    expect(await input.locator("p").allTextContents()).toEqual(lines);
    for(const n of [200,201]){
      await input.press("ControlOrMeta+a");
      const rows=["```custom",...Array(n-2).fill("内容"),"```"];
      await input.evaluate((node,text)=>{const data=new DataTransfer();data.setData("text/plain",text);node.dispatchEvent(new ClipboardEvent("paste",{clipboardData:data,bubbles:true,cancelable:true}));},rows.join("\n"));
      await expect(input.locator(".prompt-md-line")).toHaveCount(n===200?200:0);
      if(n===200)await expect(language).toHaveAccessibleDescription("custom");
      expect(await input.locator("p").allTextContents()).toEqual(rows);
    }
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
});

test("模型读取失败可在原聊天重新发现",async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"模型重试"});
  try{
    let failed=true;
    await page.route("**/rpc",route=>{
      const {method,args}=route.request().postDataJSON();
      if(failed&&method==="agentSession"&&args[0]==="models")return route.fulfill({json:{error:"模型暂时不可用"}});
      return route.continue();
    });
    await connectSessionWorkspacePage(page,host);
    const retry=page.getByRole("button",{name:"重新读取模型"});
    await expect(retry).toHaveAttribute("title",/模型暂时不可用/);
    failed=false;await retry.click();
    await page.getByRole("button",{name:/^模型(?: |$)/}).click();
    await expect(page.getByRole("option",{name:"Review Model",exact:true})).toBeVisible();
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
});

test("长聊天跨窗口查找可往返定位并保留渲染预算",async({page})=>{
  test.setTimeout(120000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"长会话"});
  try{
    await connectSessionWorkspacePage(page,host);
    await expect(page.getByRole("textbox",{name:"发送给 Agent",exact:true})).toBeVisible();
    const session=await host.sessions.get(host.work);
    await expect.poll(()=>session.snapshot().state).toBe("ready");
    const messages=Array.from({length:301},(_,i)=>({id:"m"+i,role:"user",text:(i===2||i===168?"伏笔":"内容")+i,at:new Date().toISOString()}));
    host.broadcast({type:"snapshot",snapshot:{...session.snapshot(),messages}});
    await expect(page.getByText("内容300",{exact:true})).toBeVisible();
    await page.getByRole("button",{name:"查找会话",exact:true}).click();
    const input=page.getByRole("textbox",{name:"查找会话内容"});await input.fill("伏笔");
    await expect(page.getByText("伏笔168",{exact:true})).toBeInViewport();
    await input.press("Shift+Enter");await expect(page.getByText("伏笔2",{exact:true})).toBeInViewport();
    await input.press("Enter");await expect(page.getByText("伏笔168",{exact:true})).toBeInViewport();
    await expect(input).toBeFocused();expect(await page.locator("[data-entry]").count()).toBeLessThanOrEqual(240);
    expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
});

test("聊天保持焦点时保存文字，模型查询无匹配时不创建",async({page})=>{
  test.setTimeout(90000);
  const host=await sessionWorkspaceHost({client:"codex",surface:"gui",title:"原会话"},false,false,"novel",undefined,{missingEngine:true});
  try{
    await connectSessionWorkspacePage(page,host);await page.setViewportSize({width:1600,height:900});
    const input=page.getByRole("textbox",{name:"发送给 Agent",exact:true});
    await input.fill("仅文本未失焦");
    await expect.poll(()=>page.evaluate(async work=>(await window.hetuDesktop.agentSession("get",{work_ref:work})).gui_draft,host.work)).toBe("仅文本未失焦");
    await expect(input).toBeFocused();
    await page.getByRole("button",{name:"向右分屏",exact:true}).click();
    await page.locator(".execution-pane").nth(1).getByRole("option",{name:"新建聊天",exact:true}).click();
    const dialog=page.getByRole("dialog",{name:"创建会话",exact:true});
    await dialog.getByRole("button",{name:/^引擎(?: |$)/}).click();
    const query=dialog.getByRole("searchbox",{name:"搜索模型"});
    const missing=dialog.getByRole("tab",{name:"Qoder CLI China"});
    await expect(missing).toHaveCount(0);
    await query.fill("China Qoder");await missing.click();
    await expect(missing).toHaveAttribute("aria-selected","true");
    await expect(dialog.getByRole("button",{name:"打开聊天"})).toBeDisabled();
    await expect(dialog.getByText("当前引擎未安装")).toBeVisible();
    await query.fill("DeepSeek");await dialog.getByRole("tab",{name:"DeepSeek Harness"}).click();
    await expect(dialog.getByRole("button",{name:"打开聊天"})).toBeEnabled();
    await expect(dialog.getByRole("button",{name:"打开终端"})).toHaveCount(0);
    await dialog.getByRole("tab",{name:"Codex",exact:true}).click();
    await expect(missing).toHaveCount(0);
    expect(host.calls.filter(call=>call.args[0]==="model_options"&&call.args[1]?.client==="qoder-cn")).toHaveLength(0);
    await query.fill("不存在的模型");await query.press("Enter");await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("option")).toHaveCount(0);
    await query.fill("gpt6 sol");const option=dialog.getByRole("option",{name:"GPT-6.1 Sol"});
    await expect(option).toBeVisible();await query.press("Enter");await expect(option).toHaveAttribute("aria-selected","true");
    await expect(dialog).toBeVisible();expect((await host.wire()).filter(row=>row.method==="turn/start")).toHaveLength(0);
  }finally{await page.close();await host.close();}
});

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
