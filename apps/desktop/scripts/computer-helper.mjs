import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {mkdir,readFile,writeFile} from "node:fs/promises";
import path from "node:path";

/** 随桌面制品编译原生观察适配器，不改变本机系统权限。 */
export async function buildComputerHelper(desktop){
  if(process.platform!=="darwin")return;
  const architecture={arm64:"arm64",x64:"x86_64"}[process.arch];
  if(!architecture)throw Error("原生电脑观察尚未支持当前macOS架构。");
  const directory=path.join(desktop,"dist/native");await mkdir(directory,{recursive:true});
  const {macos}=JSON.parse(await readFile(path.join(desktop,"../../contracts/computer-helper.json"),"utf8"));
  const contents=path.join(directory,macos.bundle_name,"Contents");await mkdir(path.join(contents,"MacOS"),{recursive:true});
  await writeFile(path.join(contents,"Info.plist"),`<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${macos.development_bundle_id}</string><key>CFBundleName</key><string>${macos.display_name}</string><key>CFBundleExecutable</key><string>${macos.executable}</string><key>CFBundlePackageType</key><string>APPL</string><key>CFBundleVersion</key><string>1</string><key>LSUIElement</key><true/><key>LSMinimumSystemVersion</key><string>${macos.minimum_system_version}</string></dict></plist>\n`);
  await promisify(execFile)("/usr/bin/xcrun",["swiftc","-parse-as-library","-O","-target",architecture+"-apple-macos14.0","-module-name","HetuComputerObservation","-o",path.join(directory,macos.relative_executable),...['computer-helper.swift','computer-actions.swift','computer-session.swift'].map(file=>path.join(desktop,"native",file))],{timeout:300000,maxBuffer:1024*1024});
  await promisify(execFile)("/usr/bin/codesign",["--force","--sign","-","--timestamp=none",path.join(directory,macos.bundle_name)],{timeout:15000,maxBuffer:64*1024});
}
