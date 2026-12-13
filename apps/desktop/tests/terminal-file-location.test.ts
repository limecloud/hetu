import test from "node:test";
import assert from "node:assert/strict";
import {terminalLocations,locationOffset,terminalFileProvider,markdownFileLocation} from "../src/renderer/terminal-file-location.ts";

test("聊天文件链接保留裸百分号，片段优先且排除其他协议",()=>{
  assert.deepEqual(markdownFileLocation("C:/My%20Draft/%E7%AB%A0.md#L9C2"),{path:"C:/My Draft/章.md",line:9,column:2});
  assert.equal(markdownFileLocation("C:chapter.md:2"),undefined);
  assert.deepEqual(markdownFileLocation("SOUL.md:2:2"),{path:"SOUL.md",line:2,column:2});
  assert.deepEqual(markdownFileLocation("draft.md:8#L2"),{path:"draft.md",line:2,column:1});
  assert.equal(markdownFileLocation("custom:other.md:2:2"),undefined);
  assert.deepEqual(markdownFileLocation("100%成稿%20A.md:2:9#L3C0"),{path:"100%成稿 A.md",line:3,column:1});
  assert.deepEqual(markdownFileLocation("file:///tmp/x%23y.md:3:4"),{path:"/tmp/x#y.md",line:3,column:4});
  for(const href of ["custom:data.md","file://remote/file.md","//remote/file.md","a.md?x=1","path%2Fa.md","a.md#L0","a.md#other","%00.md"])
    assert.equal(markdownFileLocation(href),undefined,href);
});

test("已知无后缀文件按显式位置识别，排除主机端口",()=>{
  for(const path of ["makefile","src/GNUmakefile","Containerfile","justfile","Justfile","README",".gitignore"]){
    assert.deepEqual(markdownFileLocation(path+":2"),{path,line:2,column:1});
    assert.deepEqual(terminalLocations(path+":2: warning"),[{path,line:2,column:1,start:0,end:path.length+2}]);
  }
  assert.equal(markdownFileLocation("localhost:3000"),undefined);
  assert.deepEqual(terminalLocations("localhost:3000 folder/unknown:22"),[]);
});

test("终端文件定位保留回溯、零列和片段范围起点，排除网址",()=>{
  const locations=terminalLocations('  File "/tmp/草 稿.py", line 23, in run\n[说明](src/a.ts#L10C5-L12) C:\\src\\a.ts:2:0 https://example.org/a.ts:1:1');
  assert.deepEqual(locations.map(({path,line,column})=>[path,line,column]),[["/tmp/草 稿.py",23,1],["src/a.ts",10,5],["C:\\src\\a.ts",2,1]]);
  assert.equal(terminalLocations("/tmp/SOUL.md:2")[0].path,"/tmp/SOUL.md");
  assert.deepEqual(terminalLocations("[说明](src/a.ts:10#L20C5)").map(({line,column})=>[line,column]),[[20,5]]);
  assert.equal(terminalLocations('File "C:\\Program Files\\main.py", line 337')[0].line,337);
  assert.equal(terminalLocations("../memory/test.md:0:2").length,0);
  assert.equal(locationOffset("首行\n𠀀文",{path:"a",line:2,column:2}),5);
  assert.equal(locationOffset("行",{path:"a",line:2,column:1}),undefined);
});

test("本机文件地址解码路径，裸路径与显式行列按原顺序且不覆盖回溯",()=>{
  const text='README.md (file:///tmp/第一%20章.md#L4C0) src/a.ts:5 file://localhost/tmp/x.txt File "test.py", line 8';
  assert.deepEqual(terminalLocations(text).map(({path,line,column,start,end})=>[path,line,column,text.slice(start,end)]),[
    ["README.md",1,1,"README.md"],["/tmp/第一 章.md",4,1,"file:///tmp/第一%20章.md#L4C0"],
    ["src/a.ts",5,1,"src/a.ts:5"],["/tmp/x.txt",1,1,"file://localhost/tmp/x.txt"],["test.py",8,1,"test.py"],
  ]);
  assert.deepEqual(terminalLocations("file://remote/a.md file:///tmp/%00.md file:///bad%xx.md https://example.org/a.md //server/share.md file:////server/a.md"),[]);
});

test("文件 URI 按原字符拆分位置，保留编码冒号、配对括号和回溯行",()=>{
  const text='[稿](file:///tmp/稿(1)[a].md:8:0) file:///tmp/a%3A3.md:2:3#L5C4 File "file:///tmp/run.py", line 42 100%.md';
  assert.deepEqual(terminalLocations(text).map(({path,line,column,start,end})=>[path,line,column,text.slice(start,end)]),[
    ["/tmp/稿(1)[a].md",8,1,"file:///tmp/稿(1)[a].md:8:0"],
    ["/tmp/a:3.md",5,4,"file:///tmp/a%3A3.md:2:3#L5C4"],
    ["/tmp/run.py",42,1,"file:///tmp/run.py"],["100%.md",1,1,"100%.md"],
  ]);
  assert.equal(terminalLocations("file:///tmp/draft.md%3A7")[0].path,"/tmp/draft.md:7");
  assert.deepEqual(terminalLocations("file:///tmp/a.md:0 file:///tmp/b.md:9007199254740992 file:///tmp/%2F.md:3"),[]);
});

test("中文宽字符后的软换行链接按终端单元格定位",()=>{
  const lines=[["甲",""," ","a",".","t"],["s",":","2",":","0"," "]].map((cells,y)=>({
    isWrapped:y===1,length:cells.length,getCell:(x:number)=>({getChars:()=>cells[x],getWidth:()=>y===0&&x<2?2-2*x:1}),
  }));
  const provider=terminalFileProvider({buffer:{active:{getLine:(i:number)=>lines[i]}}} as any,()=>{});
  for(const row of [1,2])provider.provideLinks(row,links=>{
    assert.deepEqual(links?.[0].range,{start:{x:4,y:1},end:{x:5,y:2}});
  });
});
