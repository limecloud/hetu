import {test,expect,type Locator} from "@playwright/test";
import {build} from "esbuild";
import {readFile} from "node:fs/promises";
import path from "node:path";
const modifier=process.platform==="darwin"?"Meta":"Control";
async function geometry(tab:Locator){return tab.evaluate(node=>{const row=node.parentElement!,box=row.getBoundingClientRect(),style=getComputedStyle(node);return {left:box.left,right:box.right,top:box.top,height:box.height,width:box.width,font:style.fontSize,weight:style.fontWeight,textAlign:style.textAlign,display:style.display,justify:style.justifyContent};});}
test("会话与章节标签共享连续轨道、宽度边界及标题对齐，窄窗切换关闭保持原会话",async({page},info)=>{
 const errors:string[]=[];page.on("pageerror",error=>errors.push(error.message));await page.addInitScript(()=>(window as any).hetuDesktop={});
 const bundle=await build({absWorkingDir:process.cwd(),entryPoints:["tests/fixtures/mixed-tabs.tsx"],bundle:true,write:false,outdir:"fixture",format:"iife",platform:"browser",plugins:process.env.HETU_MIXED_TAB_BASELINE?[{name:"original-tab-baseline",setup(plugin){plugin.onLoad({filter:/\/(?:agent-preview-tabs|execution-tabs)\.tsx$|\/(?:codex-session|execution-workspace)\.css$/},async args=>({contents:await readFile(path.join(process.env.HETU_MIXED_TAB_BASELINE!,"before-"+path.basename(args.path)),"utf8"),loader:args.path.endsWith(".tsx")?"tsx":"css",resolveDir:path.dirname(args.path)}));}}]:[]});
 await page.route("http://127.0.0.1/**",route=>route.fulfill({contentType:"text/html",body:'<!doctype html><meta charset="utf-8"><style>body{margin:0;font:13px system-ui;--page:white;--hover:#f5f5f5;--line:#ddd;--muted:#777;--ink:#111;--blue-9:#0090ff}.execution-pane{display:block;width:100vw;min-width:0;height:850px}</style><div id="root"></div>'}));
 await page.goto("http://127.0.0.1/mixed-tabs");
 await page.addStyleTag({content:bundle.outputFiles.find(row=>row.path.endsWith(".css"))!.text});await page.addScriptTag({content:bundle.outputFiles.find(row=>row.path.endsWith(".js"))!.text});
 const session=page.getByRole("tab",{name:"你好",exact:true}),chapter=page.getByRole("tab",{name:"第5章 清河村，开杀",exact:true});
 const measurements=[];
 for(const width of [1400,1200,620,360]){
  await page.setViewportSize({width,height:850});await chapter.click();
  const a=await geometry(session),b=await geometry(chapter);measurements.push({width,session:a,chapter:b});await page.screenshot({path:info.outputPath("mixed-tabs-"+width+".png")});
  expect(b.left-a.right).toBeGreaterThanOrEqual(-1);expect(b.left-a.right).toBeLessThanOrEqual(1);
  expect(a.width).toBeGreaterThanOrEqual(144);expect(a.width).toBeLessThanOrEqual(300);expect(b.width).toBeGreaterThanOrEqual(144);expect(b.width).toBeLessThanOrEqual(300);
  expect(a.height).toBe(b.height);expect(a.top).toBe(b.top);expect(a.font).toBe(b.font);expect(a.weight).toBe(b.weight);expect(b.justify).toBe("flex-start");
  const plus=await page.getByRole("button",{name:"新建会话",exact:true}).boundingBox();expect(plus!.x-b.right).toBeGreaterThanOrEqual(-1);expect(plus!.x-b.right).toBeLessThanOrEqual(8);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth-innerWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({path:info.outputPath("mixed-tabs-"+width+".png")});
 }
 await page.setViewportSize({width:1200,height:850});await chapter.dblclick();await expect(chapter).toHaveCSS("font-style","normal");
 await chapter.focus();await chapter.press("Home");await expect(session).toBeFocused();await session.press("Enter");await expect(session).toHaveAttribute("aria-selected","true");
 await session.press("End");await expect(chapter).toBeFocused();await chapter.press("Enter");await expect(chapter).toHaveAttribute("aria-selected","true");await chapter.press(modifier+"+w");
 await expect(chapter).toHaveCount(0);await expect(session).toHaveAttribute("aria-selected","true");expect(await page.evaluate(()=>(window as any).sessionClosed)).toBeUndefined();
 expect(errors).toEqual([]);await info.attach("mixed-tab-geometry",{body:JSON.stringify(measurements,null,2),contentType:"application/json"});
});
