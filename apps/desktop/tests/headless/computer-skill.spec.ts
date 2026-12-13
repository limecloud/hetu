import {test,expect} from "@playwright/test";
import {build} from "esbuild";

test("电脑技能安装回执后核验失败清除旧状态，重新检查不重复安装",async({page})=>{
  const bundle=await build({bundle:true,write:false,outdir:"fixture",loader:{".woff2":"dataurl"},stdin:{
    resolveDir:process.cwd(),loader:"tsx",contents:`
      import React from "react";
      import {createRoot} from "react-dom/client";
      import {ComputerUseSettings} from "./src/renderer/computer-use-settings.tsx";
      createRoot(document.querySelector("main")).render(<ComputerUseSettings notify={message=>document.querySelector("output").textContent=message}/>);
    `,
  }});
  await page.setContent("<main></main><output></output>");
  await page.evaluate(()=>{
    let reads=0;
    (window as any).hetuDesktop={
      settings:async(method:string)=>{
        if(method==="computer")return {capabilities:{available:false}};
        if(method!=="computer_skill"||++reads===2)throw Error("核验读取失败");
        return {client:"codex",associated_client:reads>2?"claudeCode":"codex",installable:reads<=2,computer_use_skill:{installed:true},version_differs:false};
      },
      installConnection:async(client:string)=>{document.body.dataset.calls=(document.body.dataset.calls??"")+client;},
    };
  });
  await page.addScriptTag({content:bundle.outputFiles.find(file=>file.path.endsWith(".js"))!.text});
  const skill=page.getByRole("region",{name:"Computer Use 技能"});
  await skill.getByRole("button",{name:"重新安装"}).click();
  await expect(skill.getByRole("alert")).toHaveText("核验读取失败");
  await expect(skill.getByText("未核验",{exact:true})).toBeVisible();
  await expect(skill.getByRole("status")).toHaveCount(0);
  await expect(page.locator("output")).toBeEmpty();
  await skill.getByRole("button",{name:"重新检查"}).click();
  await expect(skill.getByRole("status")).toContainText("文件已核验");
  await expect(skill).toContainText("当前关联 Claude Code");
  await expect(skill.getByRole("button",{name:"重新安装 Codex 连接包"})).toBeDisabled();
  await expect(page.locator("body")).toHaveAttribute("data-calls","codex");
});
