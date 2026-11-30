import {test} from "node:test";
import assert from "node:assert/strict";
import type {WorkRef} from "@hetu/plugin-sdk";
import {SessionViews} from "../src/main/agent/session-views.ts";

function bind(views:SessionViews,id:string,session:string,work:WorkRef|undefined,epoch:number,instance=id){views.begin(id,instance,work,epoch);return views.bind(id,session,work,epoch,instance);}

test("窗格绑定隔离会话、作品与代次，关闭后的迟到请求不能借用新绑定",()=>{
  const views=new SessionViews(),work={workspace_id:"workspace-a",kind:"novel",object_id:"novel-a"} as any;
  const a={...bind(views,"pane-a","session-a",work,1),session_id:"session-a"};
  const b={...bind(views,"pane-b","session-b",work,1),session_id:"session-b"};
  views.assert(a,work,1);views.assert(b,work,1);
  assert.throws(()=>bind(views,"pane-b","session-a",work,1),/另一窗格/);
  assert.throws(()=>views.assert({...a,session_id:"session-b"},work,1),/已切换或关闭/);
  assert.throws(()=>views.assert(a,{...work,object_id:"novel-b"},1),/已切换或关闭/);
  assert.throws(()=>views.assert(a,work,2),/已切换或关闭/);
  const next={...bind(views,"pane-a","session-c",work,1),session_id:"session-c"};
  views.release(a);views.assert(next,work,1);assert.throws(()=>views.assert(a,work,1),/已切换或关闭/);
  views.release(next);assert.throws(()=>views.assert(next,work,1),/已切换或关闭/);
  views.assert(b,work,1);
});

test("同一窗格重挂载推进绑定，旧释放与迟到绑定不能覆盖新实例",()=>{
 const views=new SessionViews(),first={...bind(views,"pane-a","original",undefined,1,"mount-first"),session_id:"original"};
 const same=bind(views,"pane-a","original",undefined,1,"mount-first");assert.equal(same.view_generation,first.view_generation);
 views.begin("pane-a","mount-second",undefined,1);
 assert.throws(()=>views.bind("pane-a","original",undefined,1,"mount-first"),/已被替换/);
 const second={...views.bind("pane-a","original",undefined,1,"mount-second"),session_id:"original"};assert(second.view_generation>first.view_generation);
 views.release(first);views.assert(second,undefined,1);assert.throws(()=>views.assert(first,undefined,1),/已切换或关闭/);
 assert.throws(()=>views.begin("pane-a","mount-first",undefined,1),/已被替换/);
 assert.equal(views.read("pane-a",undefined,1,"mount-first"),undefined);
 views.release(second);const reopened={...bind(views,"pane-a","original",undefined,1,"mount-second"),session_id:"original"};assert(reopened.view_generation>second.view_generation);views.assert(reopened,undefined,1);
});
