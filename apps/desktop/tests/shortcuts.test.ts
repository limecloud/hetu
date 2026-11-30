import {test} from "node:test";
import assert from "node:assert/strict";
import {shortcutConfig,defaultShortcutConfig,shortcutConflicts,workbenchShortcuts,effectiveChords,captureShortcut,chordMatches,type ShortcutKeys} from "../src/shared/shortcuts.ts";
import {WindowShortcuts,settingsAccelerator} from "../src/main/shortcuts.ts";

const event=(code:string,keys:Partial<ShortcutKeys>={}):ShortcutKeys=>({code,metaKey:false,ctrlKey:false,altKey:false,shiftKey:false,...keys});
test("effective context conflicts and digit ranges agree with the actual physical modifiers",()=>{
 assert.deepEqual(shortcutConflicts(defaultShortcutConfig(),true),[]);assert.deepEqual(shortcutConflicts(defaultShortcutConfig(),false),[]);
 const config=shortcutConfig({bindings:{"tabs.close":[{code:"KeyP",primary:true}]},terminal_policy:"app-first"});
 assert.deepEqual(shortcutConflicts(config,true)[0].ids,["workspace.quickOpen","tabs.close"]);
 const digit=shortcutConfig({bindings:{"tabs.close":[{code:"Digit2",ctrl:true}]},terminal_policy:"app-first"});
 assert(shortcutConflicts(digit,true).some(value=>value.ids.includes("tabs.number")));
 assert(chordMatches({code:"Digit1-9",ctrl:true},event("Digit9",{ctrlKey:true}),true));
 assert(!chordMatches({code:"Digit1-9",ctrl:true},event("Digit9",{ctrlKey:true,altKey:true}),true));
});
test("recording rejects bare, reserved, repeated and invalid index combinations",()=>{
 for(const value of [event("KeyJ"),event("KeyQ",{metaKey:true})])assert.throws(()=>captureShortcut(value,"tabs.close"));
 assert.throws(()=>captureShortcut(event("KeyJ",{ctrlKey:true}),"tabs.number"));
 assert.deepEqual(captureShortcut(event("Digit7",{ctrlKey:true}),"tabs.number"),{code:"Digit1-9",ctrl:true});
 assert.throws(()=>shortcutConfig({bindings:{"tabs.close":[{code:"KeyJ",primary:true},{code:"KeyJ",ctrl:true}]},terminal_policy:"app-first"}));
 assert.throws(()=>shortcutConfig({bindings:{"fake.action":[]},terminal_policy:"app-first"}));
});
test("disabled and remembered chords stay separate from inherited defaults",()=>{
 const item=workbenchShortcuts.find(row=>row.id==="tabs.close")!;
 const config=shortcutConfig({bindings:{"tabs.close":[]},remembered:{"tabs.close":[{code:"KeyJ",ctrl:true,alt:true}]},terminal_policy:"terminal-first"});
 assert.deepEqual(effectiveChords(item,true,config),[]);delete config.bindings["tabs.close"];assert.deepEqual(effectiveChords(item,true,config),[{code:"KeyW",primary:true}]);
 assert.equal(settingsAccelerator({},true),"Command+,");assert.equal(settingsAccelerator({},false),undefined);
});
test("native menus yield during recording and terminal-first, all configured settings chords share the original action",()=>{
 const ignored:boolean[]=[],opened:number[]=[];let preferences:any={shortcuts:{bindings:{"settings.open":[{code:"KeyJ",ctrl:true,alt:true},{code:"KeyO",ctrl:true,alt:true}]},terminal_policy:"app-first"}};
 const controller=new WindowShortcuts({preferences:()=>preferences,ignoreMenu:value=>ignored.push(value),openSettings:()=>opened.push(1)}),consumed:number[]=[];
 const send=(code:string)=>controller.input({preventDefault:()=>consumed.push(1)},{...event(code,{ctrlKey:true,altKey:true}),type:"keyDown"},true);
 controller.state({recording:true});send("KeyJ");assert.equal(opened.length,0);assert.equal(ignored.at(-1),true);
 controller.state({recording:false,context:"terminal"});preferences.shortcuts.terminal_policy="terminal-first";send("KeyJ");assert.equal(opened.length,0);
 preferences.shortcuts.terminal_policy="app-first";send("KeyJ");send("KeyO");assert.equal(opened.length,2);assert.equal(consumed.length,2);
 controller.state({recording:true});controller.blur();send("KeyJ");assert.equal(opened.length,3);
 assert.throws(()=>controller.state({context:"fake" as any}));
});
