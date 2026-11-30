import {shortcutConfig,workbenchShortcuts,effectiveChords,chordMatches,shortcutAccelerator,type ShortcutContext,type ShortcutKeys} from "../shared/shortcuts.ts";

/** 原生菜单先于Web键盘执行；按同一绑定决定转交，录制时冻结原生动作。 */
export class WindowShortcuts{
 #recording=false;#context:ShortcutContext="workspace";
 private options:{preferences():any;openSettings():void;ignoreMenu(value:boolean):void;};
 constructor(options:WindowShortcuts["options"]){this.options=options;}
 state(input:{recording?:boolean;context?:ShortcutContext}){
  if(!input||typeof input!=="object"||Array.isArray(input)||Object.keys(input).some(key=>!["recording","context"].includes(key))||input.recording!==undefined&&typeof input.recording!=="boolean"||input.context!==undefined&&!["workspace","terminal","chat","editor","settings"].includes(input.context))throw Error("键盘工作面状态无效。");
  if(input.recording!==undefined)this.#recording=input.recording;if(input.context)this.#context=input.context;
  this.options.ignoreMenu(this.#recording);
 }
 blur(){this.#recording=false;this.options.ignoreMenu(false);}
 input(event:{preventDefault():void},input:ShortcutKeys&{type:string;isComposing?:boolean},mac=process.platform==="darwin"){
  if(this.#recording){this.options.ignoreMenu(true);return;}
  const config=shortcutConfig(this.options.preferences().shortcuts);
  const matches=workbenchShortcuts.filter(row=>(!row.macOnly||mac)&&row.contexts.includes(this.#context)&&effectiveChords(row,mac,config).some(chord=>chordMatches(chord,input,mac)));
  // 声明内的组合由同一个Owner执行，避免原生菜单先截走改绑按键。
  this.options.ignoreMenu(matches.length>0);
  if(input.type!=="keyDown"||input.isComposing)return;
  const settings=matches.find(row=>row.id==="settings.open");
  if(settings&&(this.#context!=="terminal"||config.terminal_policy!=="terminal-first"||settings.terminalAlways)){event.preventDefault();this.options.openSettings();}
 }
}
export function settingsAccelerator(preferences:any,mac=process.platform==="darwin"){
 const item=workbenchShortcuts.find(row=>row.id==="settings.open")!,key=effectiveChords(item,mac,shortcutConfig(preferences.shortcuts))[0];return key?shortcutAccelerator(key,mac):undefined;
}
