import {diffArrays, parsePatch, structuredPatch} from "diff";
import {classHighlighter,highlightTree} from "@lezer/highlight";
import {scriptParser} from "./code-syntax.ts";
import {markdownLanguage} from "@codemirror/lang-markdown";
import type {AgentTool} from "../agent-session-contract.ts";
import {fileToolInput} from "../session-transcript.ts";

const words = new Intl.Segmenter("zh", {granularity:"word"});
const split = (text:string) => Array.from(words.segment(text), part => part.segment);

export function changedWords(before:string, after:string) {
  if (before.length + after.length > 2000) return;
  return diffArrays(split(before), split(after), {maxEditLength:128});
}

const eof="\\ No newline at end of file";
type Range={from:number;to:number;style:string};

export function diffRows(path:string,lines:string[]){
  const parser=/\.(md|markdown)$/i.test(path)?markdownLanguage.parser:scriptParser(path.match(/\.([cm]?[tj]s)$/i)?.[1]??"");
  const marks:Range[][]=lines.map(()=>[]);
  let removed:number[]=[],added:number[]=[],inHunk=false;
  function flush(){
    if(removed.length===added.length)removed.forEach((left,index)=>{
      const right=added[index];
      const parts=changedWords(lines[left].slice(1),lines[right].slice(1));
      let a=0,b=0;
      for(const part of parts??[]){
        const size=part.value.join("").length;
        if(part.removed)marks[left].push({from:a,to:a+size,style:"changed"});
        if(part.added)marks[right].push({from:b,to:b+size,style:"changed"});
        if(!part.added)a+=size;
        if(!part.removed)b+=size;
      }
    });
    removed=[];added=[];
  }
  const rows=lines.map((line,i)=>{
    if(line.startsWith("@@"))inHunk=true;
    if(line===eof)return {sign:"",text:"文件末尾无换行",tokens:[] as Range[]};
    const sign=inHunk&&/^[+ -]/.test(line)?line[0]:"";
    if(sign==="-"){if(added.length)flush();removed.push(i);}
    else if(sign==="+")added.push(i);
    else flush();
    const text=line.slice(sign.length),tokens:Range[]=[];
    if(parser&&sign&&text.length<=2000)highlightTree(parser.parse(text),classHighlighter,(from,to,style)=>tokens.push({from,to,style}));
    return {sign,text,tokens};
  });
  flush();
  return rows.map(({sign,text,tokens},i)=>{
    const ranges=marks[i];
    const ends=new Set([text.length]);
    for(const range of [...tokens,...ranges]){ends.add(range.from);ends.add(range.to);}
    let start=0,t=0,m=0;
    const parts=[];
    for(const end of [...ends].sort((a,b)=>a-b)){
      if(end===start)continue;
      while(tokens[t]?.to<=start)t++;
      while(ranges[m]?.to<=start)m++;
      parts.push({text:text.slice(start,end),style:tokens[t]?.from<=start?tokens[t].style:undefined,changed:ranges[m]?.from<=start});
      start=end;
    }
    return {sign,parts};
  });
}

export function toolDiff(tool:AgentTool):{path:string;lines:string[];proposed?:boolean}[]|undefined {
  try {
    if (tool.diffLengths && tool.output) {
      const [pathSize, oldSize, newSize] = tool.diffLengths;
      const source = tool.output;
      const path = source.slice(3, 3 + pathSize);
      const start = `文件：${path}\n原内容：\n`.length;
      const before = source.slice(start, start + oldSize);
      const after = source.slice(source.length - newSize);
      if (source !== `文件：${path}\n原内容：\n${before}\n新内容：\n${after}`) return;
      const patch = structuredPatch(path,path,before,after,"","",{context:3,maxEditLength:400});
      if (patch?.hunks.length) return [{path, lines:patch.hunks.flatMap(h => [`@@ -${h.oldStart} +${h.newStart} @@`, ...h.lines])}];
    }
    if (tool.diffLengths || !tool.input || tool.input.length > 32000) return;
    if (tool.kind !== "fileChange") {
      const file=fileToolInput(tool);
      if(!file||file.read)return;
      const {input,path}=file;
      const entries=input.edits??input.Edits??input.ReplacementChunks??[input];
      if(!Array.isArray(entries)||!entries.length||entries.length>200)return;
      const lines:string[]=[];
      for(const [index,edit] of entries.entries()){
        const before=edit.old_string??edit.Target??edit.TargetContent;
        const after=edit.new_string??edit.Replacement??edit.ReplacementContent??edit.content??edit.Content??edit.CodeContent;
        const rewrite=edit===input&&before===undefined&&["write_to_file","write_file","edit_file"].includes(tool.name??tool.title);
        if(typeof after!=="string"||(!rewrite&&typeof before!=="string")||(!before&&!after))return;
        lines.push(`@@ 片段 ${index+1} @@`);
        if(before)lines.push(...before.split(/\r?\n/).map((line:string)=>"-"+line));
        if(after)lines.push(...after.split(/\r?\n/).map((line:string)=>"+"+line));
        if(lines.length>600)return;
      }
      return [{path,lines,proposed:true}];
    }
    const changes = JSON.parse(tool.input);
    if (!Array.isArray(changes) || !changes.length || changes.length > 16) return;
    const files = [];
    for (const change of changes) {
      if (typeof change?.path !== "string" || typeof change.diff !== "string") return;
      const patches = parsePatch(change.diff);
      if (patches.length !== 1 || !patches[0].hunks.length) return;
      files.push({path:change.path as string, lines:change.diff.split("\n")});
    }
    return files;
  } catch { return; } // 截断的 JSON 或补丁只显示原记录。
}
