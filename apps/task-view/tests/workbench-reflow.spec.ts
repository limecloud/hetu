import {test, expect} from "@playwright/test";
import {mkdtemp, mkdir, writeFile, stat} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {spawnSync} from "node:child_process";
import {AppServer} from "../../desktop/src/main/rpc.ts";
import {navigate} from "../../desktop/tests/navigation.ts";
import {openWorkbenchHost} from "./workbench-host.ts";

for (const appearance of ["light", "dark"] as const) test(`stdio ${appearance} 工作台在320及480宽度重排，阅读和设置操作保持可达`, async ({page}, info) => {
  test.setTimeout(180000);
  const root = path.resolve(import.meta.dirname, "../../.."), folder = await mkdtemp(path.join(tmpdir(), "hetu-reflow-"));
  const workspace = path.join(folder, "work"), profile = path.join(folder, "profile"), collaboration = path.join(folder, "collaboration");
  const bin = process.env.HETU_ACCEPT_MCP_BINARY ? path.dirname(process.env.HETU_ACCEPT_MCP_BINARY) : path.join(root, "target/debug");
  const fixtures = process.env.HETU_ACCEPT_FIXTURE_DIRECTORY ?? path.join(root, "target/debug/examples"), suffix = process.platform === "win32" ? ".exe" : "";
  const seed = spawnSync(path.join(fixtures, "baseline_fixture" + suffix), [workspace, collaboration], {encoding: "utf8"});
  expect(seed.status, seed.error?.message ?? seed.stderr).toBe(0); const refs = JSON.parse(seed.stdout);
  await mkdir(profile); await writeFile(path.join(profile, "creative-library.json"), JSON.stringify({schema_version: 1, roots: [{path: workspace, workspace_id: refs.novel.workspace_id, works: [{work_ref: refs.novel, title: "默认小说"}]}]}));
  const core = await AppServer.open(path.join(bin, "hetu-app-server" + suffix), workspace);
  const before = await core.request("workspace/request", {action: "hetu.documents.get", input: {document_id: refs.document.document.document_id}, contract_revision: "1"});
  expect(before.status).toBe("succeeded");
  const failures: unknown[] = [], privateCalls: unknown[] = [];
  const host = await openWorkbenchHost("stdio", page, {...process.env, HETU_DESKTOP_PROFILE: profile, HETU_LOCAL_SETTINGS_DIR: path.join(profile, "LocalSettings"), HETU_PLUGIN_STATE_DIR: profile, HETU_COLLABORATION_DIR: collaboration, HETU_PLUGIN_NODE: process.execPath, HETU_APP_SERVER: path.join(bin, "hetu-app-server" + suffix), HETU_CLI: path.join(bin, "hetu" + suffix), ...(!process.env.HETU_PACKAGED_APP ? {HETU_INTEGRATIONS_DIR: path.join(root, "integrations")} : {})}, async (method, args, run) => {
    if(method==="agentSession"||method==="settings"&&["computer","computer_skill","bots","bot_items","runtime_catalog","runtime_models"].includes(args[0]))privateCalls.push({method,action:args[0]});
    try {const result = await run(); if (result.isError || result.structuredContent?.error) failures.push({method, action: typeof args[0] === "string" ? args[0] : undefined, error: result.structuredContent?.error}); return result;}
    catch (error) {failures.push({method, action: typeof args[0] === "string" ? args[0] : undefined, error: String(error)}); throw error;}
  });
  const view = host.view, metrics: unknown[] = [];
  await view.locator("#root").evaluate(()=>{const audit:any[]=[];(window as any).__navigationAudit=audit;document.addEventListener("click",event=>{const button=(event.target as Element).closest("button");if(!button)return;const row={label:button.getAttribute("aria-label")??button.textContent?.trim().slice(0,60),x:event.clientX,y:event.clientY,pressed:button.getAttribute("aria-pressed"),project_visible:document.querySelector<HTMLElement>(".sidebar-project")?.checkVisibility()};audit.push(row);if(audit.length>128)audit.shift();queueMicrotask(()=>Object.assign(row,{settled_pressed:button.getAttribute("aria-pressed"),settled_project_visible:document.querySelector<HTMLElement>(".sidebar-project")?.checkVisibility()}));},true);});
  const measure = async (stage: string, width: number) => {
    await page.setViewportSize({width, height: 900});
    const value = await view.locator("#root").evaluate(() => {
      const surface = Array.from(document.querySelectorAll<HTMLDialogElement>("dialog:modal")).at(-1) ?? document;
      const clipped = Array.from(surface.querySelectorAll<HTMLElement>("button,summary,input,select,textarea")).filter(element => {
        if (!element.checkVisibility() || element.closest('[hidden],[aria-hidden="true"],.settings-tabs,.document-tabs')) return false;
        const rect = element.getBoundingClientRect();
        return rect.top < innerHeight && rect.bottom > 0 && (rect.left < -1 || rect.right > innerWidth + 1);
      }).map(element => ({tag: element.tagName, label: element.getAttribute("aria-label") ?? element.textContent?.trim().slice(0, 60), x: element.getBoundingClientRect().x, width: element.getBoundingClientRect().width}));
      return {width: innerWidth, root_overflow: document.documentElement.scrollWidth > innerWidth + 1, clipped_controls: clipped,
        settings_overflow: Array.from(document.querySelectorAll(".settings-panel")).some(element => element.scrollWidth > element.clientWidth + 1)};
    });
    metrics.push({stage, ...value}); await page.screenshot({path: info.outputPath(`${stage}-${width}.png`)});
    expect.soft(value.root_overflow, stage + " page overflow").toBe(false);
    expect.soft(value.clipped_controls, stage + " clipped controls").toEqual([]);
    expect.soft(value.settings_overflow, stage + " settings overflow").toBe(false);
  };
  try {
    await page.setViewportSize({width: 1280, height: 900});
    await expect(view.getByRole("button", {name: "打开作品 默认小说", exact: true})).toBeVisible();
    expect(await view.locator("#root").evaluate(()=>window.hetuDesktop.agentSessionHost)).toBe(false);
    await expect(view.locator("html")).toHaveAttribute("data-application-host", "mcp-app");
    const rejected = await view.locator("#root").evaluate(async () => {
      const bridge = window.hetuDesktop;
      const attempts = [() => bridge.agentSession("start"), () => bridge.execution({action: "hetu.computer.request", contract_revision: "1", input: {method: "observe"}}), ...(["computer", "computer_skill", "bots", "bot_items", "runtime_catalog", "runtime_models"] as const).map(method => () => bridge.settings(method))];
      return Promise.all(attempts.map(async attempt => {try {await attempt(); return "accepted";} catch (error) {return (error as Error).message;}}));
    });
    expect(rejected).toHaveLength(8);
    for (const message of rejected) expect(message).toContain("当前宿主对话");
    expect(privateCalls).toEqual([]);
    await expect(view.getByRole("button",{name:"AI 工作区",exact:true})).toHaveCount(0);
    await expect(view.getByRole("button",{name:"打开终端工作区",exact:true})).toHaveCount(0);
    await expect(view.locator(".agent-workspace")).toHaveCount(0);
    await expect(view.locator(".workbench-workspace-navigation")).toHaveCount(0);
    await expect(view.getByRole("tablist",{name:"会话标签",exact:true,includeHidden:true})).toHaveCount(0);
    await expect(view.getByRole("textbox",{name:"发送给 Agent",exact:true,includeHidden:true})).toHaveCount(0);
    expect(await view.locator("#root").evaluate(() => [typeof window.hetuDesktop.maximize, typeof window.hetuDesktop.fullscreen, typeof window.hetuDesktop.windowLayout])).toEqual(["undefined", "undefined", "undefined"]);
    await view.locator("#root").evaluate(async (_element, appearance) => {const state = await window.hetuDesktop.settings("preferences"); await window.hetuDesktop.settings("update", {expected_revision: state.revision, patch: {appearance}});}, appearance);
    await expect(view.locator("html")).toHaveAttribute("data-appearance", appearance);
    for (const width of [480, 320]) await measure("library", width);
    const library = view.locator(".library-content");
    const statusFilter = library.getByRole("combobox", {name: "创作状态筛选"});
    const searchWorks = library.getByRole("textbox", {name: "搜索作品"});
    const listView = library.getByRole("button", {name: "列表视图"});
    const coverView = library.getByRole("button", {name: "封面视图"});
    await coverView.click();
    const cards = library.getByRole("button", {name: /^打开作品 /});
    await expect(cards).toHaveCount(3);
    const [firstCard, secondCard, filter, searchBounds, toggle] = await Promise.all([
      cards.nth(0).boundingBox(), cards.nth(1).boundingBox(), statusFilter.boundingBox(),
      searchWorks.boundingBox(), listView.boundingBox(),
    ]);
    expect(firstCard!.y).toBeCloseTo(secondCard!.y, 0);
    expect(secondCard!.x).toBeGreaterThan(firstCard!.x + firstCard!.width);
    expect(filter!.x + filter!.width).toBeLessThan(searchBounds!.x);
    expect(searchBounds!.x + searchBounds!.width).toBeLessThan(toggle!.x);
    for (const control of [filter!, toggle!]) {
      expect(control.y + control.height / 2).toBeCloseTo(searchBounds!.y + searchBounds!.height / 2, 0);
    }
    expect(await searchWorks.evaluate((node: HTMLInputElement) => {
      const context = document.createElement("canvas").getContext("2d")!;
      const {fontSize, fontFamily} = getComputedStyle(node, "::placeholder");
      context.font = `${fontSize} ${fontFamily}`;
      return context.measureText(node.placeholder).width <= node.clientWidth;
    })).toBe(true);
    await statusFilter.focus();
    await page.keyboard.press("Tab"); await expect(searchWorks).toBeFocused();
    await page.keyboard.press("Tab"); await expect(listView).toBeFocused();
    await measure("library-cover", 320);
    await listView.press("Enter"); await expect(listView).toHaveAttribute("aria-pressed", "true");
    await expect(library.locator(".library-grid")).toHaveCount(0);
    await coverView.click();
    await page.setViewportSize({width: 1280, height: 900}); await view.getByRole("button", {name: "打开作品 默认小说", exact: true}).click();
    await navigate(view, "小说"); await expect(view.getByRole("textbox", {name: "文稿编辑", exact: true})).toContainText(before.data.content.split(/\r?\n/)[0]);
    await expect(view.getByRole("button",{name:"Agent 协作",exact:true})).toHaveCount(0);
    for (const width of [480, 320]) await measure("reader", width);
    await page.setViewportSize({width: 1280, height: 900});
    if (!await view.getByRole("complementary", {name: "项目导航", exact: true}).isVisible()) await view.getByRole("button", {name: "项目导航", exact: true}).click();
    await navigate(view, "返回创作库");
    await view.getByRole("button", {name: "本机设置", exact: true}).first().click();
    const settings = view.getByRole("region", {name: "本机设置", exact: true}); await expect(settings).toBeVisible();
    await expect(settings.getByRole("tab",{name:"计算机控制",exact:true})).toHaveCount(0);
    await expect(settings.getByRole("tab",{name:"Bots",exact:true})).toHaveCount(0);
    const search=settings.getByRole("combobox",{name:"搜索设置",exact:true});await search.fill("computer use");
    await expect(settings.getByRole("tab")).toHaveCount(0);await expect(settings.getByText("没有匹配的设置",{exact:true})).toBeVisible();await search.fill("");
    await search.fill("enter_sends");await expect(settings.getByRole("listbox",{name:"设置搜索结果",exact:true}).getByRole("option")).toHaveCount(0);await expect(settings.getByText("没有匹配的设置",{exact:true})).toBeVisible();await search.fill("");
    for (const width of [480, 320]) {
      await measure("settings-general", width);
      expect.soft(await settings.getByRole("tablist", {name: "设置分类", exact: true}).getAttribute("aria-orientation")).toBe(width <= 760 ? "horizontal" : "vertical");
    }
    const generalTab = settings.getByRole("tab", {name: "通用", exact: true});
    await generalTab.focus(); await generalTab.press("ArrowRight");
    await expect(settings.getByRole("tab", {name: "存储空间", exact: true})).toBeFocused();
    await settings.getByRole("tab", {name: "写作", exact: true}).press("Home"); await expect(settings.getByRole("tab",{name:"智能体",exact:true})).toBeFocused();
    const visualTabs = ["智能体", "模型服务", "通用", "存储空间", "版本", "外观", "输入与编辑", "写作", "关于"];
    for (const width of [1280, 320]) {
      await page.setViewportSize({width, height: 900});
      const tabList = settings.getByRole("tablist", {name: "设置分类", exact: true});
      await expect(tabList.getByRole("tab")).toHaveText(visualTabs);
      for (const [index, label] of visualTabs.entries()) {
        const currentTab = tabList.getByRole("tab", {name: label, exact: true}); await currentTab.focus();
        await currentTab.press(width <= 440 ? "ArrowRight" : "ArrowDown");
        await expect.soft(tabList.getByRole("tab", {name: visualTabs[(index + 1) % visualTabs.length], exact: true}), `${width}: ${label} next visual tab`).toBeFocused();
      }
      await generalTab.press("End"); await expect(tabList.getByRole("tab", {name: "关于", exact: true})).toBeFocused();
      await tabList.getByRole("tab", {name: "关于", exact: true}).press("Home"); await expect(settings.getByRole("tab",{name:"智能体",exact:true})).toBeFocused();
    }
    for (const [label, id] of [["写作", "writing"], ["存储空间", "storage"], ["智能体", "agents"], ["版本", "versions"], ["关于", "about"]]) {
      await settings.getByRole("tab", {name: label, exact: true}).click();
      for (const width of [480, 320]) await measure("settings-" + id, width);
    }
    await settings.getByRole("tab", {name: "智能体", exact: true}).click();
    await settings.getByText("外部客户端、MCP App与Skills接入", {exact: true}).click();
    const integration = settings.getByRole("region", {name: "默认AI协作", exact: true});
    await expect(integration).toHaveAttribute("aria-busy", "false");
    await expect(integration.getByRole("combobox", {name: "题材 Skills 套件", exact: true})).toBeVisible();
    for (const summary of ["按分类查找或由外部 Agent 引导", "套件包含的 Skills", "安装状态"]) {
      const trigger = integration.locator("summary").filter({hasText: summary});
      await expect(trigger).toHaveCount(1);
      if (!await trigger.evaluate(node => (node.parentElement as HTMLDetailsElement).open)) await trigger.click();
    }
    for (const width of [480, 320]) {
      await measure("settings-agents-expanded", width);
      for (const label of ["搜索题材套件", "题材平台", "题材频道", "套件选择目标", "Agent 套件建议"]) {
        const control = integration.getByRole(label.includes("平台") || label.includes("频道") ? "combobox" : "textbox", {name: label, exact: true});
        await control.scrollIntoViewIfNeeded();
        const rect = await control.boundingBox(); expect.soft(rect?.x, label).toBeGreaterThanOrEqual(0); expect.soft(rect && rect.x + rect.width, label).toBeLessThanOrEqual(width + 1);
      }
    }
    const guide = integration.getByRole("button", {name: "安装与接入说明", exact: true}); await guide.click();
    await expect(integration.getByRole("dialog")).toBeVisible(); await measure("settings-agents-guide", 320);
    await page.keyboard.press("Escape"); await expect(integration.getByRole("dialog")).toHaveCount(0); await expect(settings).toBeVisible(); await expect.soft(guide).toBeFocused();
    await guide.press("Enter"); await expect(integration.getByRole("dialog", {name: "安装与接入说明", exact: true})).toBeVisible();
    await integration.getByRole("button", {name: "关闭接入窗口", exact: true}).click(); await expect(integration.getByRole("dialog")).toHaveCount(0); await expect(guide).toBeFocused();
    await settings.getByRole("tab", {name: "模型服务", exact: true}).click(); await settings.getByRole("button", {name: "添加渠道", exact: true}).click();
    await expect(settings.getByRole("dialog", {name: "添加渠道", exact: true})).toBeVisible(); await measure("settings-model-dialog", 320);
    await page.keyboard.press("Escape"); await expect(settings.getByRole("dialog", {name: "添加渠道", exact: true})).toHaveCount(0);
    await expect(settings).toBeVisible(); await expect(settings.getByRole("button", {name: "添加渠道", exact: true})).toBeFocused();
    await settings.getByRole("button", {name: "添加渠道", exact: true}).press("Enter");
    await expect(settings.getByRole("dialog", {name: "添加渠道", exact: true})).toBeVisible();
    const channel = view.locator(".model-channel-dialog");
    const channelName = channel.getByLabel("渠道名称", {exact: true});
    const saveChannel = channel.getByRole("button", {name: "保存渠道", exact: true});
    const readModels = () => view.locator("#root").evaluate(() => window.hetuDesktop.models("inspect"));
    await channelName.fill("隔离模型渠道");
    await saveChannel.click();
    await expect(channel).toBeVisible();
    const channelNames = async () => Object.values((await readModels()).custom_channels ?? {});
    expect(await channelNames()).toEqual([]);
    const serviceUrl = channel.getByLabel("服务地址", {exact: true});
    await expect(serviceUrl).toBeFocused({timeout: 4000});
    await serviceUrl.fill("https://provider.test/v1");
    await channel.getByLabel("API Key", {exact: true}).fill("isolated-fixture-key");
    const textModels = channel.getByRole("textbox", {name: "文字模型", exact: true});
    await textModels.fill("text-one");
    await page.keyboard.press("Enter");
    await page.keyboard.press("t");
    await expect(textModels).toHaveValue("text-one\nt");
    await textModels.fill("text-one\ntext-two");
    await channelName.dispatchEvent("keydown", {key: "Enter", keyCode: 229, isComposing: true});
    await expect(channel).toBeVisible();
    expect(await channelNames()).toEqual([]);
    if (appearance === "light") await saveChannel.click();
    else await channelName.press("Enter");
    await expect(channel).toHaveCount(0, {timeout: 10000});
    await expect(settings.getByRole("button", {name: "添加渠道", exact: true})).toBeFocused();
    const savedChannels = await channelNames();
    expect(savedChannels).toMatchObject([{name: "隔离模型渠道", base_url: "https://provider.test/v1", models: {text: ["text-one", "text-two"]}}]);
    expect(JSON.stringify(savedChannels)).not.toContain("isolated-fixture-key");
    await settings.getByRole("button", {name: "关闭设置", exact: true}).click(); await expect(settings).toHaveCount(0);
    const after = await core.request("workspace/request", {action: "hetu.documents.get", input: {document_id: refs.document.document.document_id}, contract_revision: "1"});
    expect(after.status).toBe("succeeded"); expect(after.data).toEqual(before.data);
    expect(failures).toEqual([]);
    expect(privateCalls).toEqual([]);
    expect(await stat(path.join(profile, "agent-sessions")).then(() => true, error => {if (error.code === "ENOENT") return false; throw error;})).toBe(false);
  } catch(error) {
    await page.screenshot({path:info.outputPath("failure-before-teardown.png")}).catch(()=>{});
    await writeFile(info.outputPath("failure-before-teardown.yaml"),await view.locator("#root").ariaSnapshot().catch(()=>"工作面已关闭"));
    throw error;
  } finally {
    await writeFile(info.outputPath("reflow-metrics.json"), JSON.stringify(metrics, null, 2) + "\n");
    await writeFile(info.outputPath("failed-calls.json"), JSON.stringify(failures, null, 2) + "\n");
    await writeFile(info.outputPath("private-calls.json"), JSON.stringify(privateCalls, null, 2) + "\n");
    await writeFile(info.outputPath("navigation-events.json"),JSON.stringify(await view.locator("#root").evaluate(()=>(window as any).__navigationAudit).catch(()=>[]),null,2)+"\n");
    try{await host.close();}finally{await test.step("关闭布局复核Core",()=>core.close(),{timeout:15000});}
  }
});
