import catalog from "../../../../contracts/shortcut-defaults.json" with {type:"json"};

export type ShortcutGroup="workspace"|"tabs"|"panes"|"terminal"|"chat"|"settings";
export type ShortcutContext="workspace"|"terminal"|"chat"|"editor"|"settings";
export type ShortcutChord={code:string;primary?:boolean;ctrl?:boolean;alt?:boolean;shift?:boolean;meta?:boolean};
export type ShortcutKeys={code:string;metaKey:boolean;ctrlKey:boolean;altKey:boolean;shiftKey:boolean};
export type WorkbenchShortcut={id:string;title:string;group:ShortcutGroup;scope:string;keys:ShortcutChord[];macKeys?:ShortcutChord[];macOnly?:boolean;aliases?:string;contexts:ShortcutContext[];terminalAlways:boolean};
export type ShortcutConfig={bindings:Record<string,ShortcutChord[]>;terminal_policy:"app-first"|"terminal-first";remembered?:Record<string,ShortcutChord[]>};
export const workbenchShortcuts=catalog.shortcuts as WorkbenchShortcut[];
export const shortcutGroups:Record<ShortcutGroup,string>={workspace:"工作区",tabs:"标签",panes:"分屏",terminal:"终端",chat:"聊天",settings:"设置"};
export const defaultShortcutConfig=():ShortcutConfig=>({bindings:{},terminal_policy:"app-first"});
export const defaultChords=(item:WorkbenchShortcut,mac:boolean)=>mac&&item.macKeys?item.macKeys:item.keys;
export const effectiveChords=(item:WorkbenchShortcut,mac:boolean,config:ShortcutConfig)=>config.bindings[item.id]??defaultChords(item,mac);
export function physicalChord(chord:ShortcutChord,mac:boolean):ShortcutKeys{return {code:chord.code,metaKey:!!(chord.meta||mac&&chord.primary),ctrlKey:!!(chord.ctrl||!mac&&chord.primary),altKey:!!chord.alt,shiftKey:!!chord.shift};}
export function chordIdentity(chord:ShortcutChord,mac:boolean){const key=physicalChord(chord,mac);return [key.code,key.metaKey,key.ctrlKey,key.altKey,key.shiftKey].join(":");}
export function chordMatches(chord:ShortcutChord,event:ShortcutKeys,mac:boolean){const key=physicalChord(chord,mac);return (key.code==="Digit1-9"?/^Digit[1-9]$/.test(event.code):key.code===event.code)&&key.metaKey===event.metaKey&&key.ctrlKey===event.ctrlKey&&key.altKey===event.altKey&&key.shiftKey===event.shiftKey;}
const codePattern=/^(Key[A-Z]|Digit[0-9]|Digit1-9|F([1-9]|1[0-9]|2[0-4])|Tab|Enter|Space|Backspace|Delete|Insert|Home|End|PageUp|PageDown|Arrow(Up|Down|Left|Right)|Bracket(Left|Right)|Comma|Period|Slash|Backslash|Semicolon|Quote|Backquote|Minus|Equal)$/;
export function validateChord(chord:ShortcutChord,id:string){
 if(!chord||typeof chord!=="object"||Object.entries(chord).some(([key,value])=>key!=="code"&&(!["primary","ctrl","alt","shift","meta"].includes(key)||value!==true))||!codePattern.test(chord.code))throw Error("按键组合无效。");
 if(!chord.primary&&!chord.ctrl&&!chord.meta&&!chord.alt)throw Error("快捷键需包含 Command、Ctrl 或 Alt。");
 if(chord.primary&&(chord.ctrl||chord.meta))throw Error("通用修饰键不能与 Command 或 Ctrl 混用。");
 if((id==="tabs.number")!==(chord.code==="Digit1-9"))throw Error("按位置选择标签需录制 1～9 数字组合。");
 const reserved=[{code:"KeyQ",primary:true},{code:"KeyH",primary:true},{code:"KeyM",primary:true},{code:"Tab",meta:true},{code:"Space",meta:true},{code:"F4",alt:true}];
 if([true,false].some(mac=>reserved.some(value=>chordIdentity(value,mac)===chordIdentity(chord,mac))))throw Error("此组合由系统或应用菜单保留，请选择其他按键。");
}
export function shortcutConfig(value:unknown):ShortcutConfig{
 if(value===undefined)return defaultShortcutConfig();
 if(!value||typeof value!=="object"||Array.isArray(value))throw Error("快捷键设置格式无效。");
 const config=value as ShortcutConfig;
 if(Object.keys(config).some(key=>!["bindings","terminal_policy","remembered"].includes(key))||!["app-first","terminal-first"].includes(config.terminal_policy)||!config.bindings||typeof config.bindings!=="object"||Array.isArray(config.bindings)||config.remembered!==undefined&&(!config.remembered||typeof config.remembered!=="object"||Array.isArray(config.remembered)))throw Error("快捷键设置字段无效。");
 for(const [id,keys] of [...Object.entries(config.bindings),...Object.entries(config.remembered??{})]){
  if(!workbenchShortcuts.some(row=>row.id===id)||!Array.isArray(keys)||keys.length>4)throw Error("快捷键动作或组合数量无效。");
  for(const key of keys)validateChord(key,id);
  for(const mac of [true,false])if(new Set(keys.map(key=>chordIdentity(key,mac))).size!==keys.length)throw Error("同一动作不能重复绑定相同按键。");
 }
 return structuredClone(config);
}
export function shortcutConflicts(config:ShortcutConfig,mac:boolean){
 const rows=workbenchShortcuts.filter(row=>!row.macOnly||mac),conflicts:{ids:string[];chord:ShortcutChord}[]=[];
 for(let i=0;i<rows.length;i++)for(let j=i+1;j<rows.length;j++){
  const a=rows[i],b=rows[j];if(!a.contexts.some(context=>b.contexts.includes(context)))continue;
  for(const chord of effectiveChords(a,mac,config))for(const other of effectiveChords(b,mac,config)){
   const left=physicalChord(chord,mac),right=physicalChord(other,mac);
   if(left.code==="Digit1-9"&&/^Digit[1-9]$/.test(right.code))left.code=right.code;
   if(right.code==="Digit1-9"&&/^Digit[1-9]$/.test(left.code))right.code=left.code;
   if(JSON.stringify(left)===JSON.stringify(right))conflicts.push({ids:[a.id,b.id],chord});
  }
 }
 return conflicts;
}
const names:Record<string,string>={Tab:"Tab",Enter:"Enter",Space:"Space",PageUp:"Page Up",PageDown:"Page Down",ArrowUp:"↑",ArrowDown:"↓",ArrowLeft:"←",ArrowRight:"→",BracketLeft:"[",BracketRight:"]",Comma:",",Period:".",Slash:"/",Backslash:"\\",Semicolon:";",Quote:"'",Backquote:"`",Minus:"-",Equal:"=","Digit1-9":"1–9"};
export function shortcutKeyLabels(chord:ShortcutChord,mac:boolean){const key=physicalChord(chord,mac),keys:string[]=[];if(key.ctrlKey)keys.push(mac?"⌃":"Ctrl");if(key.altKey)keys.push(mac?"⌥":"Alt");if(key.shiftKey)keys.push(mac?"⇧":"Shift");if(key.metaKey)keys.push(mac?"⌘":"Meta");keys.push(names[chord.code]??chord.code.replace(/^Key|^Digit/,""));return keys;}
export function captureShortcut(event:ShortcutKeys,id:string):ShortcutChord{
 const chord:ShortcutChord={code:id==="tabs.number"&&/^Digit[1-9]$/.test(event.code)?"Digit1-9":event.code,...(event.metaKey?{meta:true}:{}),...(event.ctrlKey?{ctrl:true}:{}),...(event.altKey?{alt:true}:{}),...(event.shiftKey?{shift:true}:{})};validateChord(chord,id);return chord;
}
export function shortcutAccelerator(chord:ShortcutChord,mac:boolean){const key=physicalChord(chord,mac);return [...(key.ctrlKey?["Control"]:[]),...(key.altKey?["Alt"]:[]),...(key.shiftKey?["Shift"]:[]),...(key.metaKey?["Command"]:[]),chord.code==="Comma"?",":chord.code.replace(/^Key|^Digit/,"")].join("+");}
