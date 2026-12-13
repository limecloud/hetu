import {access,constants,open,readdir} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import {readLoginShellEnvironment} from "./shell-environment.ts";

export function providerSearchPaths(id:string,paths:string[],env:NodeJS.ProcessEnv){
 const home=process.platform==="win32"?env.USERPROFILE:env.HOME;
 if(id==="dsh"&&home&&path.isAbsolute(home)){
   if(process.platform==="win32")return [...paths,...[path.join(env.LOCALAPPDATA||path.join(home,"AppData","Local"),"Programs"),env.ProgramFiles||"C:\\Program Files"].filter(root=>path.isAbsolute(root)).map(root=>path.join(root,"DeepSeek Harness","resources","runtime","cli","bin"))];
   const bundle="Applications/DeepSeek Harness.app/Contents/Resources/runtime/cli/bin";
   return [...paths,...(process.platform==="darwin"?[path.join("/",bundle),path.join(home,bundle)]:[]),path.join(home,".local","bin"),"/usr/local/bin"];
 }
 if(id!=="qoder-cn"||!home||!path.isAbsolute(home))return paths;
 const bin=path.join(home,".qoder-cn","bin");
 return [...paths,...(process.platform==="win32"?[path.join(bin,"qoderclicn")]:[path.join(home,".local","bin")]),bin,path.join(home,".qoder-cn","entry")];
}

export function executableCandidates(name:string,directories:string[],platform=process.platform){
 const paths=platform==="win32"?path.win32:path;
 // 配置只接受单个程序入口，保留路径中的空格及特殊字符。
 const quote=name[0];
 if(quote==='"'||quote==="'"){
  const binary=name.slice(1,-1);
  if(!name.endsWith(quote)||binary.includes(quote)||/[\r\n\0*?\[\]]/.test(binary)||!paths.isAbsolute(binary))return [];
  return [binary];
 }
 if(paths.isAbsolute(name))return [name];
 const names=platform==="win32"&&!/\.(exe|cmd|bat|com)$/i.test(name)?[name+".exe",name+".cmd"]:[name];
 return directories.flatMap(directory=>{
  if(platform==="win32"){
   directory=directory.trim().replace(/^"([^"]+)"$/,"$1");
   if(directory.includes('"')||!paths.isAbsolute(directory)||paths.parse(directory).root.length<3)return [];
  }
  return names.map(value=>paths.join(directory,value));
 });
}

/** Windows 自动附加的兼容层可能引起子进程重启，保留用户指定的其他项。 */
export function engineEnvironment(source:NodeJS.ProcessEnv,platform:NodeJS.Platform=process.platform):NodeJS.ProcessEnv {
 const env={...source};
 if(platform!=="win32")return env;
 for(const key of Object.keys(env)){
  if(key.toUpperCase()!=="__COMPAT_LAYER"||env[key]===undefined)continue;
  const layers=env[key].split(/\s+/).filter(layer=>layer&&!/^detectors/i.test(layer));
  if(layers.length)env[key]=layers.join(" ");
  else delete env[key];
 }
 return env;
}

/** Shell路径优先，已知安装目录及随包运行时只作兜底。 */
export async function engineSearchEnvironment(runtimeDirectory?:string){
 const shell=await readLoginShellEnvironment();
 let nodePaths:string[]=[];
 try{nodePaths=(await readdir(path.join(os.homedir(),".nvm/versions/node"))).sort((a,b)=>b.localeCompare(a,undefined,{numeric:true})).map(version=>path.join(os.homedir(),".nvm/versions/node",version,"bin"));}
 catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
 const paths=[...new Set([...(shell.PATH??"").split(path.delimiter),...(process.env.PATH??"").split(path.delimiter),path.join(os.homedir(),".local/bin"),...(process.env.BUN_INSTALL?[path.join(process.env.BUN_INSTALL,"bin")]:[]),path.join(os.homedir(),".bun/bin"),...(process.platform==="win32"?[]:["/opt/homebrew/bin","/usr/local/bin"]),...nodePaths,...(runtimeDirectory?[runtimeDirectory]:[])].filter(Boolean))];
 return {paths,env:{...engineEnvironment(process.env),...shell,PATH:paths.join(path.delimiter)}};
}
/** 执行位不代表脚本可启动：旧安装器可能仍指向已移除的绝对解释器。 */
export async function runnableCommand(candidate:string,platform=process.platform){
 try{
  await access(candidate,platform==="win32"?constants.F_OK:constants.X_OK);
  if(platform==="win32")return true;
  const handle=await open(candidate,"r");
  try{
   if(!(await handle.stat()).isFile())return false;
   const bytes=Buffer.alloc(512),{bytesRead}=await handle.read(bytes,0,bytes.length,0),header=bytes.subarray(0,bytesRead).toString("utf8");
   if(header.startsWith("#!")){
    const interpreter=header.split("\n",1)[0].match(/^#!\s*(\/[^\s]+)/)?.[1];
    if(!interpreter)return false;
    await access(interpreter,constants.X_OK);
   }
   return true;
  }finally{await handle.close();}
 }catch(error){if(["ENOENT","EACCES","ENOTDIR"].includes((error as NodeJS.ErrnoException).code??""))return false;throw error;}
}
