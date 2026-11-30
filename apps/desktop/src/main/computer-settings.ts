import {execFile} from "node:child_process";
import {promisify} from "node:util";
import {lstat} from "node:fs/promises";
import path from "node:path";
import contract from "../../../../contracts/computer-helper.json" with {type:"json"};

export const computerPermissionPages:Record<string,string>={accessibility:"x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",screen_capture:"x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"};
const identities=new Set([contract.macos.bundle_id,contract.macos.development_bundle_id]);
const execute=promisify(execFile);
type ComputerSettingsOptions={platform?:string;read(method:string):Promise<any>;helper():Promise<string|undefined>;open(url:string):Promise<unknown>;confirm(message:string,detail:string):Promise<boolean>;reset?(service:string,owner:string):Promise<void>;setup?(helper:string,permission:string):Promise<void>};

export async function computerHelperPath(runtimeDirectory:string,desktopDist:string){
  const relative=contract.macos.relative_executable;
  for(const file of [path.join(runtimeDirectory,relative),path.join(runtimeDirectory,"../app/dist/native",relative),path.join(desktopDist,"native",relative)]){
    try{if((await lstat(file)).isFile())return file;}catch(error){if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;}
  }
}

/** 系统设置只作用于随包电脑适配器；普通电脑观察不进入此私有用例。 */
export class ComputerSettings {
  #changing=false;
  private options:ComputerSettingsOptions;
  constructor(options:ComputerSettingsOptions){this.options=options;}
  async status(){
    const capabilities=await this.options.read("capabilities");
    const permissions=capabilities.available?await this.options.read("permissions"):undefined;
    const owner=permissions?.permission_owner;
    return {capabilities,permissions,reset_supported:(this.options.platform??process.platform)==="darwin"&&identities.has(owner)&&!!await this.options.helper()};
  }
  async request(input:Record<string,unknown>){
    const {method}=input;
    if(!Object.keys(input).every(key=>key==="method"||method==="open_permission"&&key==="permission"))throw Error("计算机控制设置参数无效。");
    if(method==="status")return this.status();
    if(method!=="open_permission"&&method!=="reset_permissions")throw Error("未知计算机控制设置用例。");
    if((this.options.platform??process.platform)!=="darwin")throw Error("当前平台没有对应的系统权限设置。");
    if(this.#changing)throw Error("原权限操作尚未结束，请刷新后继续。");
    this.#changing=true;
    try{
      const current=await this.status();
      if(!current.capabilities.available)throw Error("当前安装没有可用的本机电脑适配器。");
      if(method==="open_permission"){
        if(typeof input.permission!=="string")throw Error("系统权限页面无效。");
        const permission=input.permission,target=computerPermissionPages[permission];
        if(!target)throw Error("系统权限页面无效。");
        const helper=await this.options.helper();
        if(!helper)throw Error("随包电脑权限适配器不可用。");
        await this.options.open(target);
        if(current.permissions?.[permission]!==true){
          if(this.options.setup)await this.options.setup(helper,permission);
          else await execute("/usr/bin/open",["-n",path.dirname(path.dirname(path.dirname(helper))),"--args","--permission-setup",permission],{timeout:10000,maxBuffer:64*1024,windowsHide:true});
        }
        return {opened:true,permission};
      }
      if(!current.reset_supported)throw Error("无法核对电脑适配器的应用身份，未重置系统权限。");
      if(!await this.options.confirm("重置河图计算机控制的访问权限？","将清除这个电脑适配器的无障碍和截图授权。下次操作本机应用时需要重新授权。\n应用身份："+current.permissions.permission_owner))return {cancelled:true};
      const verified=await this.status();
      if(!verified.reset_supported||verified.permissions?.permission_owner!==current.permissions.permission_owner)throw Error("电脑适配器身份在确认期间发生变化，未重置权限。");
      const completed:string[]=[];
      for(const [service,label] of [["Accessibility","无障碍"],["ScreenCapture","截图"]]){
        try{
          if(this.options.reset)await this.options.reset(service,current.permissions.permission_owner);
          else await execute("/usr/bin/tccutil",["reset",service,current.permissions.permission_owner],{timeout:10000,maxBuffer:64*1024,windowsHide:true});
          completed.push(label);
        }catch{throw Error((completed.length?"已重置"+completed.join("、")+"。":"")+label+"权限未取得重置回执，请刷新核对；没有自动重试。");}
      }
      return {...await this.status(),reset:true};
    }finally{this.#changing=false;}
  }
}
