import type { ILinkProvider, Terminal } from "@xterm/xterm";

export type TerminalFileLocation = {path:string; line:number; column:number};

const extensionless=new Set(["Makefile","makefile","GNUmakefile","Dockerfile","Containerfile","justfile","Justfile",
  "Rakefile","Gemfile","Procfile","LICENSE","README","CHANGELOG","AUTHORS","NOTICE","CONTRIBUTING"]);
function hasFileName(path:string){
  const name=path.split(/[\\/]/).at(-1)!;
  return extensionless.has(name)||/\.[\p{L}\p{N}_-]+$/u.test(name);
}

function uriToken(raw:string){
  const closing:string[]=[];
  for(let i=0;i<raw.length;i++){
    const char=raw[i];
    const index="([{".indexOf(char);
    if(index>=0)closing.push(")]}"[index]);
    else if(")]}".includes(char)&&closing.pop()!==char)return raw.slice(0,i);
  }
  return raw.replace(/[.!?。:]+$/u,"");
}

function uriLocation(token:string,traceLine?:string):TerminalFileLocation|undefined {
  if(token.length>2048||!/^file:\/\/(?:localhost)?\//i.test(token)||/[?\\]|%2f|%5c/i.test(token))return;
  try{
    const url=new URL(token);
    const fragment=/^#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?$/i.exec(url.hash);
    if(url.host||url.hash&&!fragment)return;
    // 先拆位置再解码，保留文件名里的 %3A 和 %23。
    const suffix=/:(\d+)(?::(\d+))?$/.exec(url.pathname);
    const path=decodeURIComponent(url.pathname.slice(0,suffix?.index));
    if(path.startsWith("//")||path.endsWith("/")||/[\x00-\x1f\x7f]/.test(path))return;
    const position=fragment??suffix;
    const line=Number(position?.[1]??traceLine??1),column=Math.max(1,Number(position?.[2]??1));
    if(Number.isSafeInteger(line)&&line>0&&Number.isSafeInteger(column))return {path,line,column};
  }catch{return;}
}

export function markdownFileLocation(href:string):TerminalFileLocation|undefined {
  if(!href||href.length>2048||/^[\\/]{2}|[?\\]|%2f|%5c/i.test(href))return;
  if(/^file:\/\//i.test(href))return uriLocation(href);
  const match=/^([^#]+?)(?::(\d+)(?::(\d+))?)?(?:#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?)?$/i.exec(href);
  // 先移除行列，避免把 SOUL.md:2:2 的文件名当作协议名。
  if(!match||(/^[a-z][\w+.-]*:/i.test(match[1])&&!/^[a-z]:\//i.test(match[1])))return;
  try{
    const path=decodeURIComponent(match[1].replace(/%(?![\da-f]{2})/gi,"%25"));
    if(!hasFileName(path)||/[\x00-\x1f\x7f]/.test(path))return;
    const line=Number(match[4]??match[2]??1),column=Math.max(1,Number((match[4]?match[5]:match[3])??1));
    if(Number.isSafeInteger(line)&&line>0&&Number.isSafeInteger(column))return {path,line,column};
  }catch{return;}
}

export function terminalLocations(text:string) {
  const locations: Array<TerminalFileLocation & {start:number; end:number}> = [];
  if(text.length > 8192) return locations;
  for(const match of text.matchAll(/(?:^|[\s(`\["'])(file:\/\/[^\s"'`<>,;|]+)/giu)){
    const start=match.index!+match[0].length-match[1].length;
    const token=uriToken(match[1]),end=start+token.length;
    const traceLine=text.slice(0,start).endsWith('File "')?/^", line (\d+)\b/.exec(text.slice(end))?.[1]:undefined;
    const location=uriLocation(token,traceLine);
    if(location)locations.push({...location,start,end});
  }
  // 只解析显式位置。网页 URL 由 WebLinksAddon 处理。
  const pattern = /(?:^|[\s(`\["'])(?:File "([^"\n]+)", line (\d+)|((?:[A-Za-z]:[\\/])?[^\s"'`<>()[\]#:]+)(?=:\d|#L\d)(?::(\d+)(?::(\d+))?)?(?:#L(\d+)(?:C(\d+))?(?:-L\d+(?:C\d+)?)?)?)(?=$|[\s),.:\]`'"])/gu;
  for(const match of text.matchAll(pattern)){
    const path=match[1]??match[3],line=Number(match[2]??match[6]??match[4]);
    if(!match[1]&&!hasFileName(path))continue;
    const column=Math.max(1,Number((match[6]?match[7]:match[5])??1));
    if(!Number.isSafeInteger(line)||line<1||!Number.isSafeInteger(column)||path.includes("://")||path.startsWith("//")) continue;
    const start=match.index!+match[0].indexOf(path);
    if(locations.some(link=>start>=link.start&&start<link.end))continue;
    locations.push({path,line,column,start,end:match[1]?start+path.length:match.index!+match[0].length});
  }
  // 无位置路径只识别常见文本，不为悬停探测本机文件系统。
  const tokens=/(?:^|[\s(`\["'])([^\s"'`<>()\[\],;|]+)/gu;
  for(const match of text.matchAll(tokens)){
    const token=match[1].replace(/[.!?。]+$/u,"");
    const start=match.index!+match[0].length-match[1].length,end=start+token.length;
    if(!token||token.length>2048||locations.some(link=>start<link.end&&end>link.start))continue;
    if(!/^(?:[A-Za-z]:[\\/])?(?![\\/]{2})[\p{L}\p{N}_~.\\/+%\-]+\.(?:md|txt|json|ya?ml|tsx?|jsx?|py|rs|css|html|toml|csv|tsv|log)$/iu.test(token))continue;
    locations.push({path:token,line:1,column:1,start,end});
  }
  return locations.sort((a,b)=>a.start-b.start);
}

export function locationOffset(text:string,{line,column}:TerminalFileLocation){
  let start=0;
  for(let n=1;n<line;n++){
    const end=text.indexOf("\n",start);
    if(end<0)return undefined;
    start=end+1;
  }
  for(let n=1;n<column;n++){
    if(start>=text.length||text[start]==="\n")return undefined;
    start+=text.codePointAt(start)!>0xffff?2:1;
  }
  return start;
}

export function terminalFileProvider(terminal:Terminal,open:(location:TerminalFileLocation)=>void):ILinkProvider {
  return {provideLinks(row,done){
    const buffer=terminal.buffer.active;
    let first=row-1;
    while(first>0&&buffer.getLine(first)?.isWrapped){
      if(row-first>32)return done(undefined);
      first--;
    }
    let text="";
    const cells:{x:number;y:number;width:number}[]=[];
    for(let y=first;;y++){
      const line=buffer.getLine(y);
      if(!line||y-first>=32)return done(undefined);
      const wrapped=buffer.getLine(y+1)?.isWrapped;
      for(let x=0;x<line.length;x++){
        const cell=line.getCell(x);
        if(!cell||!cell.getWidth())continue;
        if(wrapped&&x===line.length-1&&!cell.getChars()&&buffer.getLine(y+1)?.getCell(0)?.getWidth()===2)continue;
        const chars=cell.getChars()||" ";
        text+=chars;
        if(text.length>8192)return done(undefined);
        for(let i=0;i<chars.length;i++)cells.push({x:x+1,y:y+1,width:cell.getWidth()});
      }
      if(!wrapped)break;
    }
    done(terminalLocations(text).filter(link=>cells[link.start].y<=row&&cells[link.end-1].y>=row).map(({start,end,...location})=>{
      const a=cells[start],b=cells[end-1];
      return {text:text.slice(start,end),range:{start:{x:a.x,y:a.y},end:{x:b.x+b.width-1,y:b.y}},activate(event){event.preventDefault();open(location);}};
    }));
  }};
}
