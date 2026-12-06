import {test,expect} from "@playwright/test";
import {mkdtemp,mkdir,readFile,writeFile,symlink,realpath,rename} from "node:fs/promises";
import path from "node:path";
import {tmpdir} from "node:os";
import {CreativeLibrary} from "../src/main/library.ts";
import {RecoveryStore} from "../src/main/recovery.ts";

test("旧登记和符号链接规范到同一位置，重开刷新不重复作品", async () => {
 const folder=await mkdtemp(path.join(tmpdir(),"hetu-library-alias-")),directory=path.join(folder,"work"),alias=path.join(folder,"alias"),file=path.join(folder,"library.json");
 await mkdir(directory);await symlink(directory,alias);
 const work={work_ref:{workspace_id:"workspace_alias",kind:"novel" as const,object_id:"novel_alias"},title:"同一作品"};
 await writeFile(file,JSON.stringify({schema_version:1,roots:[{path:alias,workspace_id:work.work_ref.workspace_id,works:[work]},{path:directory,workspace_id:work.work_ref.workspace_id,works:[work]}]}));
 const library=new CreativeLibrary(file,new RecoveryStore(),async()=>[work]);await library.load();await library.refresh([]);
 expect(library.rows()).toHaveLength(1);expect(library.resolve(work.work_ref)).toBe(await realpath(directory));
 expect(JSON.parse(await readFile(file,"utf8")).roots).toHaveLength(1);
});

test("缺失目录保留作品身份，只用完整同一工作区替换原登记", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "hetu-library-relocate-")));
  const original = path.join(root, "original"), moved = path.join(root, "moved");
  const file = path.join(root, "creative-library.json");
  await mkdir(original);
  const work = {work_ref: {workspace_id: "workspace_move", kind: "novel" as const, object_id: "novel_move"}, title: "原小说"};
  const drama = {work_ref: {workspace_id: "workspace_move", kind: "drama" as const, object_id: "drama_move"}, title: "原剧本"};
  const reads: string[] = [];
  const library = new CreativeLibrary(file, new RecoveryStore(), async directory => {
    reads.push(directory);
    return [work, drama];
  });
  await library.registerOpenedDirectory(original, [work, drama]);
  const before = JSON.parse(await readFile(file, "utf8"));
  await rename(original, moved);
  await library.refresh([]);
  expect(reads).toEqual([]);
  expect(library.rows()).toEqual([work, drama].map(item => ({
    ...item, unavailable: true, location_missing: true, error: "找不到作品目录。",
  })));
  expect(JSON.parse(await readFile(file, "utf8"))).toEqual(before);
  await expect(library.registerOpenedDirectory(moved, [drama], work.work_ref)).rejects.toThrow("所选目录没有该作品");
  await expect(library.registerOpenedDirectory(moved, [work], work.work_ref)).rejects.toThrow("缺少原来登记的作品");
  await library.registerOpenedDirectory(moved, [work, drama], work.work_ref);
  await library.refresh([]);
  expect(reads).toEqual([moved]);
  expect(library.rows()).toEqual([work, drama].map(item => ({...item, unavailable: false})));
  expect(library.resolve(work.work_ref)).toBe(moved);
  expect(JSON.parse(await readFile(file, "utf8")).roots).toHaveLength(1);
});

test("右键移除只作用于原登记，跨宿主刷新不重新接纳，显式打开可恢复", async () => {
  const folder = await realpath(await mkdtemp(path.join(tmpdir(), "hetu-library-remove-")));
  const directory = path.join(folder, "workspace"), offline = path.join(folder, "offline");
  const file = path.join(folder, "creative-library.json");
  await mkdir(directory);
  await writeFile(path.join(directory, "original.md"), "原稿");
  const novel = {work_ref: {workspace_id: "workspace_remove", kind: "novel" as const, object_id: "novel_remove"}, title: "小说"};
  const drama = {work_ref: {workspace_id: "workspace_remove", kind: "drama" as const, object_id: "drama_remove"}, title: "同根剧本"};
  const works = [novel, drama];
  const desktop = new CreativeLibrary(file, new RecoveryStore(), async () => works);
  const mcp = new CreativeLibrary(file, new RecoveryStore(), async () => works);
  await desktop.registerOpenedDirectory(directory, works);
  await rename(directory, offline);
  await desktop.refresh([]);
  const before = await readFile(file, "utf8");
  await desktop.remove(novel.work_ref, true, async () => false);
  expect(await readFile(file, "utf8")).toBe(before);
  await expect(desktop.remove(novel.work_ref, true, async () => {
    await rename(offline, directory);
    return true;
  })).rejects.toThrow("作品位置已变化");
  expect(await readFile(file, "utf8")).toBe(before);
  await rename(directory, offline);
  await desktop.remove(novel.work_ref, true, async () => true);
  const discovered = [{path: directory, workspace_id: novel.work_ref.workspace_id}];
  expect((await mcp.refresh(discovered)).map(row => row.title)).toEqual(["同根剧本"]);
  await mcp.remove(drama.work_ref, true, async () => true);
  expect(await desktop.refresh(discovered)).toEqual([]);
  await rename(offline, directory);
  expect(await mcp.refresh(discovered)).toEqual([]);
  await mcp.registerOpenedDirectory(directory, works);
  await desktop.remove(novel.work_ref, false, async () => true);
  expect((await mcp.refresh(discovered)).map(row => row.title)).toEqual(["同根剧本"]);
  expect(await readFile(path.join(directory, "original.md"), "utf8")).toBe("原稿");
});

test("旧的重新定位不能在另一宿主清理登记后改写同根作品的位置", async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "hetu-library-stale-location-")));
  const original = path.join(root, "original"), moved = path.join(root, "moved");
  const file = path.join(root, "creative-library.json");
  await mkdir(original);
  const novel = {work_ref: {workspace_id: "workspace_moved", kind: "novel" as const, object_id: "novel_moved"}, title: "小说"};
  const drama = {work_ref: {workspace_id: "workspace_moved", kind: "drama" as const, object_id: "drama_moved"}, title: "同根剧本"};
  const works = [novel, drama];
  const desktop = new CreativeLibrary(file, new RecoveryStore(), async () => works);
  const mcp = new CreativeLibrary(file, new RecoveryStore(), async () => works);
  await desktop.registerOpenedDirectory(original, works);
  await rename(original, moved);
  expect(desktop.resolve(novel.work_ref)).toBe(original);

  await mcp.remove(novel.work_ref, true, async () => true);
  const afterRemoval = await readFile(file, "utf8");
  await expect(desktop.registerOpenedDirectory(moved, works, novel.work_ref)).rejects.toThrow("尚未登记");
  expect(await readFile(file, "utf8")).toBe(afterRemoval);
  expect(desktop.resolve(drama.work_ref)).toBe(original);

  await desktop.registerOpenedDirectory(moved, works, drama.work_ref);
  expect(desktop.resolve(drama.work_ref)).toBe(moved);
  expect(desktop.rows().map(row => row.work_ref)).toEqual([drama.work_ref]);
  await mcp.registerOpenedDirectory(moved, works);
  expect(mcp.resolve(novel.work_ref)).toBe(moved);
});

test("桌面与MCP两份创作库实例刷新和同时登记不会覆盖彼此的新作品",async()=>{
 const folder=await mkdtemp(path.join(tmpdir(),"hetu-shared-library-")),file=path.join(folder,"profile/creative-library.json");
 const paths=[path.join(folder,"一"),path.join(folder,"二"),path.join(folder,"三")];
 await Promise.all(paths.map(directory=>mkdir(directory)));
 const works=paths.map((directory,index)=>({work_ref:{workspace_id:"workspace_"+index,kind:"novel" as const,object_id:"novel_"+index},title:"作品"+index}));
 const read=async(directory:string)=>[works[paths.findIndex(item=>path.basename(item)===path.basename(directory))]];
 const desktop=new CreativeLibrary(file,new RecoveryStore(),read),app=new CreativeLibrary(file,new RecoveryStore(),read);
 await Promise.all([desktop.load(),app.load()]);
 await Promise.all([desktop.registerOpenedDirectory(paths[0],[works[0]]),app.registerOpenedDirectory(paths[1],[works[1]])]);
 await desktop.refresh([]);
 expect(desktop.rows().map(work=>work.title).sort()).toEqual(["作品0","作品1"]);
 await app.registerOpenedDirectory(paths[2],[works[2]]);
 await desktop.refresh([]);
 expect(desktop.rows().map(work=>work.title).sort()).toEqual(["作品0","作品1","作品2"]);
 expect(JSON.parse(await readFile(file,"utf8")).roots).toHaveLength(3);
});

test("创作库最多四路读取，完成顺序不改目录，错误和身份变化仅影响对应作品",async()=>{
 const folder=await mkdtemp(path.join(tmpdir(),"hetu-library-bounded-")),file=path.join(folder,"profile/creative-library.json");
 const paths=Array.from({length:7},(_,index)=>path.join(folder,String(index)));
 await Promise.all(paths.map(directory=>mkdir(directory)));
 const works=paths.map((_,index)=>({work_ref:{workspace_id:"workspace_"+index,kind:"novel" as const,object_id:"novel_"+index},title:"作品"+index}));
 let active=0,maximum=0;
 const library=new CreativeLibrary(file,new RecoveryStore(),async directory=>{
  const index=Number(path.basename(directory));maximum=Math.max(maximum,++active);
  try{
   await new Promise(resolve=>setTimeout(resolve,(7-index)*5));
   if(index===5)throw new Error("位置无法读取");
   return index===2?[works[1]]:[works[index]];
  }finally{active--;}
 });
 for(const [index,directory] of paths.entries())await library.registerOpenedDirectory(directory,[works[index]]);
 await library.refresh([]);
 expect(maximum).toBe(4);
 expect(library.rows().map(row=>row.title)).toEqual(works.map(row=>row.title));
 expect(library.rows().filter(row=>row.unavailable).map(row=>row.title)).toEqual(["作品2","作品5"]);
 expect(library.rows()[2].error).toContain("身份已变化");
 expect(library.rows()[5].error).toBe("位置无法读取");
 expect(JSON.parse(await readFile(file,"utf8")).roots.map((row:any)=>row.works[0].work_ref)).toEqual(works.map(row=>row.work_ref));
});

test("已知作品只刷新原位置，同根作品和其他实例的新登记保持，无关位置不参与读取",async()=>{
 const folder=await mkdtemp(path.join(tmpdir(),"hetu-library-local-")),file=path.join(folder,"profile/creative-library.json");
 const paths=await Promise.all(["当前","无关","新增"].map(async name=>{const directory=path.join(folder,name);await mkdir(directory);return realpath(directory);}));
 const novel={work_ref:{workspace_id:"workspace_current",kind:"novel" as const,object_id:"novel_current"},title:"当前小说",chapter_count:1};
 const drama={work_ref:{workspace_id:"workspace_current",kind:"drama" as const,object_id:"drama_current"},title:"同根剧本"};
 const other={work_ref:{workspace_id:"workspace_other",kind:"novel" as const,object_id:"novel_other"},title:"无关小说"};
 const added={work_ref:{workspace_id:"workspace_added",kind:"novel" as const,object_id:"novel_added"},title:"另一实例新登记"};
 const records=new Map([[paths[0],[novel,drama]],[paths[1],[other]],[paths[2],[added]]]);
 const reads:string[]=[];let localOnly=false,wrongIdentity=false;
 const read=async(directory:string)=>{reads.push(directory);if(localOnly&&directory!==paths[0])throw Error("无关位置被读取");return wrongIdentity?[other]:records.get(directory)!;};
 const library=new CreativeLibrary(file,new RecoveryStore(),read),peer=new CreativeLibrary(file,new RecoveryStore(),read);
 await library.registerOpenedDirectory(paths[0],[novel,drama]);await library.registerOpenedDirectory(paths[1],[other]);await library.refresh([]);
 await peer.registerOpenedDirectory(paths[2],[added]);
 records.set(paths[0],[{...novel,chapter_count:2},{...drama,title:"同根剧本已更新"}]);reads.length=0;localOnly=true;
 await library.refresh([],novel.work_ref);
 expect(reads).toEqual([paths[0]]);
 expect(library.rows().map(row=>row.title)).toEqual(["当前小说","同根剧本已更新","无关小说","另一实例新登记"]);
 expect(library.rows()[0].chapter_count).toBe(2);expect(library.rows()[2].unavailable).toBe(false);
 expect(JSON.parse(await readFile(file,"utf8")).roots).toHaveLength(3);
 reads.length=0;
 await expect(library.refresh([],{...novel.work_ref,object_id:"novel_not_registered"})).rejects.toThrow("尚未登记");
 expect(reads).toEqual([]);
 wrongIdentity=true;await library.refresh([],novel.work_ref);
 expect(library.rows().filter(row=>row.unavailable&&row.work_ref.workspace_id===novel.work_ref.workspace_id)).toHaveLength(2);
 expect(library.rows()[0].error).toContain("身份已变化");expect(library.rows()[2].unavailable).toBe(false);
});
