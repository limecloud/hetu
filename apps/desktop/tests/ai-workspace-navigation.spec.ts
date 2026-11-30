import {expect as baseExpect} from "./fixtures/prompt.ts";
import {test} from "@playwright/test";
import {readFile,writeFile} from "node:fs/promises";
import {launchExecutionWorkspace,createExecutionChat} from "./fixtures/execution-workspace.ts";
import {closeApplication,openSettings,closeSettings} from "./navigation.ts";

const expect=baseExpect.configure({timeout:30000});

test("首页一级导航与二级分类、底部目录切换和设置电脑入口保持原会话",async({},info)=>{
  test.setTimeout(240000);test.skip(process.platform==="win32","协议夹具使用Unix可执行入口。");
  const r=await launchExecutionWorkspace({seedWork:true,openAIWorkspace:false,evidence:info.outputDir});
  const errors:string[]=[],captures:any[]=[];r.page.on("pageerror",error=>errors.push(error.message));
  const get=()=>r.page.evaluate(()=>window.hetuDesktop.agentSession("get",{scope:"library"}));
  const identity=(value:any)=>({session_id:value.session_id,thread_id:value.thread_id,generation:value.generation,client:value.client});
  const capture=async(name:string)=>{
    const metrics=await r.page.evaluate(()=>({width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth+1,appearance:document.documentElement.dataset.effectiveAppearance,visibleWorkspaces:[...document.querySelectorAll<HTMLElement>('.workbench-workspace-navigation')].filter(element=>element.checkVisibility({visibilityProperty:true})&&!element.closest('[aria-hidden="true"]')).length}));
    expect(metrics.width,name).toBe(Number(name.match(/-(\d+)$/)?.[1]));expect(metrics.height,name).toBe(900);
    expect(metrics.overflow,name).toBe(false);expect(metrics.visibleWorkspaces,name).toBeLessThanOrEqual(1);
    captures.push({name,...metrics});await r.page.screenshot({path:info.outputPath(name+".png"),scale:"css"});
  };
  try{
    expect(await r.page.evaluate(()=>window.hetuDesktop.agentSessionHost)).toBe(true);
    const library=r.page.getByRole("complementary",{name:"创作库导航",exact:true});
    await expect(library.getByRole("navigation",{name:"工作区",exact:true})).toBeVisible();
    await expect(library.getByRole("button",{name:"创作库",exact:true})).toHaveAttribute("aria-current","page");
    const categories=library.getByRole("group",{name:"创作库分类",exact:true});
    for(const kind of ["小说","剧本","视频"]){
      await categories.getByRole("button",{name:kind,exact:true}).click();
      await expect(r.page.getByRole("heading",{name:kind,exact:true})).toBeVisible();
      await expect(categories.getByRole("button",{name:kind,exact:true})).toHaveAttribute("aria-current","page");
    }
    await library.getByRole("button",{name:"小说",exact:true}).click();
    await expect(r.page.getByRole("heading",{name:"小说",exact:true})).toBeVisible();
    await r.page.setViewportSize({width:1440,height:900});await capture("library-default-light-1440");
    const search=r.page.getByRole("textbox",{name:"搜索作品",exact:true}),status=r.page.getByRole("combobox",{name:"创作状态筛选",exact:true});
    await search.fill("隔离");await status.selectOption("completed");await r.page.getByRole("button",{name:"列表视图",exact:true}).click();
    const entry=library.getByRole("button",{name:"AI 工作区",exact:true});await entry.focus();await entry.press("Enter");
    await expect(r.page.getByRole("dialog",{name:"创建会话",exact:true})).toBeVisible();
    const initial=await get();expect(initial.thread_id).toBeFalsy();expect(initial.state).toBe("idle");
    await createExecutionChat(r.page,"kilo");
    const input=r.page.getByRole("textbox",{name:"发送给 Agent",exact:true}),draft="保留首页进入AI工作区后的草稿。\n不自动发送。";
    await input.fill(draft);const original=identity(await get());
    let workspace=r.page.getByRole("main",{name:"AI 工作区",exact:true});
    await expect(workspace.getByRole("navigation",{name:"工作区",exact:true}).getByRole("button",{name:"AI 工作区",exact:true})).toHaveAttribute("aria-current","page");
    await workspace.getByRole("navigation",{name:"工作区",exact:true}).getByRole("button",{name:"创作库",exact:true}).click();
    await expect(r.page.locator(".library-content")).toBeVisible();await expect(library.getByRole("button",{name:"小说",exact:true})).toHaveAttribute("aria-current","page");
    await expect(search).toHaveValue("隔离");await expect(status).toHaveValue("completed");await expect(r.page.getByRole("button",{name:"列表视图",exact:true})).toHaveAttribute("aria-pressed","true");await status.selectOption("all");
    await library.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(input).toHavePromptText(draft);expect(identity(await get())).toEqual(original);
    await expect(workspace.getByRole("button",{name:"计算机控制",exact:true})).toHaveCount(0);
    for(const appearance of ["light","dark"] as const){
      await r.page.evaluate(async appearance=>{const state=await window.hetuDesktop.settings("preferences");await window.hetuDesktop.settings("update",{expected_revision:state.revision,patch:{appearance}});},appearance);
      await expect(r.page.locator("html")).toHaveAttribute("data-appearance",appearance);
      await r.page.setViewportSize({width:1440,height:900});await capture("ai-"+appearance+"-1440");
      const settings=await openSettings(r.application,r.page);await settings.getByRole("tab",{name:"计算机控制",exact:true}).click();
      await expect(settings.getByRole("region",{name:"计算机控制权限",exact:true})).toBeVisible();
      await settings.setViewportSize({width:520,height:720});await settings.screenshot({path:info.outputPath("computer-settings-"+appearance+"-520.png")});await closeSettings(settings);
      await expect(input).toHavePromptText(draft);expect(identity(await get())).toEqual(original);
      await workspace.getByRole("navigation",{name:"工作区",exact:true}).getByRole("button",{name:"创作库",exact:true}).click();
      await r.page.setViewportSize({width:520,height:900});await expect(library).not.toBeVisible();await capture("library-"+appearance+"-520");
      await r.page.getByRole("button",{name:"创作库导航",exact:true}).click();
      await expect(library.getByRole("group",{name:"创作库分类",exact:true}).getByRole("button",{name:"小说",exact:true})).toBeVisible();
      await library.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(input).toHavePromptText(draft);expect(identity(await get())).toEqual(original);
      await r.page.getByRole("button",{name:"展开左侧栏",exact:true}).click();
    }
    await r.page.setViewportSize({width:1440,height:900});await workspace.getByRole("navigation",{name:"工作区",exact:true}).getByRole("button",{name:"创作库",exact:true}).click();
    await r.page.getByRole("button",{name:"打开作品 外部执行隔离小说",exact:true}).click();
    const project=r.page.getByRole("complementary",{name:"项目导航",exact:true});await project.getByRole("button",{name:"显示项目导航",exact:true}).click();await expect(project.getByRole("button",{name:"AI 工作区",exact:true})).toBeVisible();
    await project.getByRole("button",{name:"AI 工作区",exact:true}).click();await expect(r.page.getByRole("dialog",{name:"创建会话",exact:true})).toBeVisible();
    const workSnapshot=await r.page.evaluate(work=>window.hetuDesktop.agentSession("get",{work_ref:work}),r.work);expect(workSnapshot.work_ref).toEqual(r.work);expect(workSnapshot.thread_id).toBeFalsy();
    const wire=(await readFile(r.wire,"utf8")).split("\n").filter(Boolean).map(line=>JSON.parse(line));expect(wire.filter(row=>row.method==="session/prompt")).toEqual([]);
    expect(errors).toEqual([]);
    await writeFile(info.outputPath("result.json"),JSON.stringify({packaged:!!process.env.HETU_PACKAGED_APP,protocol_fixture:true,model_turns:0,original,draft_retained:true,library_filter_retained:true,library_search_status_and_layout_retained:true,computer_only_in_settings:true,primary_navigation_and_nested_types:true,current_work_ref_retained:true,private_workspace_available:true,page_errors:errors,captures},null,2)+"\n");
  }finally{await writeFile(info.outputPath("captures.json"),JSON.stringify(captures,null,2)+"\n");await closeApplication(r.application);}
});
