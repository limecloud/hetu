import { expect, test } from "@playwright/test";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { connectSessionWorkspacePage, sessionWorkspaceHost } from "./session-workspace-host.ts";

test("共享链接设置显示 Skill 的固定文件内容并释放原候选", async ({ page }) => {
  const host = await sessionWorkspaceHost(undefined, false, true);
  try {
    const folder = path.join(host.folder, "scene-notes");
    await mkdir(path.join(folder, "scripts"), { recursive: true });
    await writeFile(path.join(folder, "SKILL.md"), "---\nname: scene-notes\ndescription: 共享说明\n---\n# 场景记录");
    const script = path.join(folder, "scripts", "example.sh");
    await writeFile(script, "#!/bin/sh\n# 初始说明");
    await chmod(script, 0o700);
    await writeFile(path.join(folder, "reference.bin"), Buffer.from([0, 1, 2]));
    host.chooseSkillFolders([folder]);
    await connectSessionWorkspacePage(page, host, { view: "settings" });
    await page.getByRole("tab", { name: "共享链接" }).click();
    await expect(page.getByRole("region", { name: "Bot 链接" })).toBeVisible();
    const area = page.getByRole("region", { name: "技能分享" });
    await area.getByLabel("技能包名称").fill("shared-scenes");
    await area.getByRole("button", { name: "选择技能文件夹" }).click();
    const file = area.getByRole("button", { name: "scripts/example.sh" });
    await expect(file).toBeVisible();
    await expect(file.locator("..")).toContainText("脚本 可执行");
    await expect(area.getByRole("button", { name: "reference.bin" }).locator("..")).toContainText("二进制");
    await writeFile(script, "#!/bin/sh\n# 稍后修改");
    await file.click();
    const viewer = area.getByRole("article", { name: "技能文件内容" });
    await expect(viewer).toContainText("初始说明");
    await expect(viewer.locator("code")).toHaveText(/^[a-f0-9]{64}$/);
    await expect(viewer).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(file).toBeFocused();
    await page.setViewportSize({ width: 560, height: 720 });
    await expect(file).toBeVisible();
    await area.getByRole("button", { name: "关闭预览" }).click();
    await expect(file).toHaveCount(0);
    await expect.poll(() => host.calls.filter(call => call.method === "settings" &&
      call.args[0] === "skill_share" && call.args[1].method === "release").length).toBe(1);
    expect(host.calls.filter(call => call.method === "settings" && call.args[0] === "skill_share")
      .map(call => call.args[1].method).filter(method => method !== "install_status")).toEqual(["publication_pending", "prepare", "view", "release"]);
  } finally {
    await page.close();
    await host.close();
  }
});

test("恢复中断的共享技能更新时显示原版本已恢复", async ({ page }) => {
  const host = await sessionWorkspaceHost(undefined, false, true);
  try {
    const receipt = { operation_id: "interrupted-update", package_name: "shared-pack",
      directory: path.join(host.folder, "作品", ".agents", "skills") };
    await page.route("**/rpc", async route => {
      const { method, args } = route.request().postDataJSON();
      if (method !== "settings" || args[0] !== "skill_share") return route.continue();
      if (args[1].method === "install_status") {
        return route.fulfill({ json: { value: { ...receipt, state: "pending", skills: [{ name: "scene-notes", state: "pending" }] } } });
      }
      if (args[1].method === "install_resume") {
        expect(args[1].operation_id).toBe(receipt.operation_id);
        return route.fulfill({ json: { value: { ...receipt, state: "finished", skills: [{ name: "scene-notes", state: "restored" }] } } });
      }
      return route.continue();
    });
    await connectSessionWorkspacePage(page, host, { view: "settings" });
    await page.getByRole("tab", { name: "共享链接" }).click();
    await page.getByRole("button", { name: "继续原安装" }).click();
    await expect(page.getByText("scene-notes 已恢复原版本")).toBeVisible();
    await expect(page.getByRole("button", { name: "继续原安装" })).toHaveCount(0);
  } finally {
    await page.close();
    await host.close();
  }
});

test("接收技能按所选范围核对安装并在重开后继续原回执", async ({ page }) => {
  const host = await sessionWorkspaceHost(undefined, false, true);
  try {
    const directory = path.join(host.folder, "作品", ".agents", "skills");
    const claudeDirectory = path.join(host.folder, "作品", ".claude", "skills");
    const claude = { id: "claude-code", label: "Claude Code", directory: claudeDirectory };
    const droid = { id: "droid", label: "Droid", directory: path.join(host.folder, "作品", ".factory", "skills") };
    let installed = false;
    let pending = false;
    let removed = false;
    const confirmed: Record<string, unknown>[] = [];
    await page.route("**/rpc", async route => {
      const { method, args } = route.request().postDataJSON();
      if (method !== "settings" || args[0] !== "skill_share") return route.continue();
      const input = args[1];
      const receipt = { operation_id: "checked-install", package_name: "shared-pack", directory,
        state: installed ? "finished" : "pending", skills: [{ name: "scene-notes", state: installed ? "installed" : "pending" }] };
      let value;
      switch (input.method) {
        case "receive_review":
          value = { name: "shared-pack", review_id: "read-pack", skills: ["scene-notes", "maps"].map(name => ({ name, files: [] })) };
          break;
        case "receive_release": value = { released: true }; break;
        case "install_targets": value = [{ id: "project:fixed", label: "隔离小说", providers: [claude, droid] }]; break;
        case "install_status": value = pending ? receipt : null; break;
        case "install_prepare":
          confirmed.push(input);
          value = { plan_id: "checked-install", directory, placements: [claude, droid], skills: [{ name: "scene-notes", state: "conflict",
            local_copy: { kind: "modified", files: 2, bytes: 128 } }] };
          break;
        case "install_apply":
          confirmed.push(input);
          pending = true;
          return route.fulfill({ json: { error: "安装回执待核对。" } });
        case "install_resume":
          confirmed.push(input);
          installed = true;
          value = { ...receipt, state: "finished", skills: [{ name: "scene-notes", state: "installed",
            placements: [{ ...claude, status: "copied" }, { ...droid, status: "linked" }] }] };
          break;
        case "install_managed":
          value = removed ? [] : [{id:"first", name:"scene-notes", directory, state:"unchanged"},
            {id:"second", name:"local-notes", directory, state:"modified"}];
          break;
        case "install_remove_prepare":
          confirmed.push(input);
          value = {plan_id:"checked-removal", name:"scene-notes", directory};
          break;
        case "install_remove_apply":
          confirmed.push(input);
          removed = true;
          value = {...receipt, operation_id:"checked-removal", action:"remove", skills:[{name:"scene-notes",state:"removed"}]};
          break;
        default: return route.continue();
      }
      await route.fulfill({ json: { value } });
    });
    await connectSessionWorkspacePage(page, host, { view: "settings" });
    await page.getByRole("tab", { name: "共享链接" }).click();
    const receiver = page.getByRole("region", { name: "查看收到的技能包" });
    await receiver.getByLabel("技能分享链接").fill("https://example.test/share/skill/#fixture");
    await receiver.getByRole("button", { name: "查看技能包" }).click();
    await receiver.getByLabel("安装到").selectOption({ label: "隔离小说" });
    await receiver.getByRole("checkbox", { name: "Claude Code" }).check();
    await receiver.getByRole("checkbox", { name: "Droid" }).check();
    await receiver.getByRole("checkbox", { name: "maps" }).uncheck();
    await receiver.getByRole("button", { name: "核对安装" }).press("Enter");
    await expect(receiver.getByRole("region", { name: "安装预览" })).toContainText(directory);
    await expect(receiver.getByRole("region", { name: "安装预览" })).toContainText(claudeDirectory);
    await expect(receiver.getByRole("region", { name: "安装预览" })).toContainText(droid.directory);
    await page.setViewportSize({ width: 560, height: 720 });
    const replacement = receiver.getByRole("checkbox",{name:/替换 scene-notes.*已有本地修改/});
    await expect(replacement).not.toBeChecked();
    await expect(receiver.getByRole("button", { name: "确认安装" })).toBeDisabled();
    await replacement.press("Space");
    await expect(replacement).toBeChecked();
    await receiver.getByRole("button", { name: "确认安装" }).click();
    await expect(receiver.getByRole("button", { name: "继续原安装" })).toBeVisible();
    await page.reload();
    await page.getByRole("tab", { name: "共享链接" }).click();
    await receiver.getByRole("button", { name: "继续原安装" }).click();
    await expect(receiver.getByText("scene-notes 已写入")).toBeVisible();
    await expect(receiver.getByText(/Claude Code 副本已写入/)).toContainText(claudeDirectory);
    await expect(receiver.getByText(/Droid 已关联/)).toContainText(droid.directory);
    await expect(receiver.getByText("可在 Codex、Gemini CLI、OpenCode 和 Pi 的技能目录中查看。")).toBeVisible();
    await receiver.getByText("已安装的共享技能",{exact:true}).click();
    await expect(receiver.getByText("local-notes 本地已修改")).toBeVisible();
    await expect(receiver.getByRole("button",{name:"移除 local-notes"})).toHaveCount(0);
    await receiver.getByRole("button",{name:"移除 scene-notes"}).click();
    const removal = receiver.getByRole("region",{name:"核对技能移除"});
    await expect(removal).toContainText(directory);
    await removal.getByRole("button",{name:"确认移除"}).click();
    await expect(receiver.getByText("scene-notes 已移除")).toBeVisible();
    await expect(receiver.getByText("暂无安装记录。")).toBeVisible();
    expect(confirmed).toEqual([
      { method: "install_prepare", review_id: "read-pack", selected: ["scene-notes"], target_id: "project:fixed", providers: ["claude-code", "droid"] },
      { method: "install_apply", plan_id: "checked-install", replace:["scene-notes"] },
      { method: "install_resume", operation_id: "checked-install" },
      { method: "install_remove_prepare", id: "first" },
      { method: "install_remove_apply", plan_id: "checked-removal" },
    ]);
  } finally {
    await page.close();
    await host.close();
  }
});
