import {markdownLanguage} from "@codemirror/lang-markdown";
import type {Mapping} from "@tiptap/pm/transform";

export type PromptChange={start:number;end:number;text:string};
type Node=ReturnType<typeof markdownLanguage.parser.parse>["topNode"];
const listLine=/^([ \t]*)([-+*]|(\d{1,9})([.)]))[ \t]+(\[[ xX]\][ \t]+)?(.*)$/;

type PromptTree=ReturnType<typeof markdownLanguage.parser.parse>;
export type PromptBlocks=Map<string,PromptTree>;

// 行装饰的校验成本随文档段落数增长。只在首次解析该块时统计行数。
const lineCosts=new WeakMap<PromptTree,number>();
export function promptLineStyles(blocks:ReturnType<typeof promptBlocks>,paragraphs:number,text:string){
  let total=0;
  for(const {offset,tree} of blocks){
    let cost=lineCosts.get(tree);
    if(cost===undefined){
      let lines=0;
      tree.iterate({enter({name,from,to}){
        if(name==="ListMark"&&to-from===1||name==="HorizontalRule"||name.startsWith("ATXHeading")){lines++;return;}
        if(name!=="Blockquote"&&name!=="FencedCode"&&!name.startsWith("SetextHeading"))return;
        let rows=1;
        for(let i=offset+from;i<offset+to;i++)if(text[i]==="\n")rows++;
        if(name==="FencedCode"&&rows>200)return false;
        lines+=name.startsWith("SetextHeading")?rows-1:rows;
      }});
      lineCosts.set(tree,lines);cost=lines;
    }
    total+=cost;
    if(total*paragraphs>200000)return false;
  }
  return true;
}

// 只检查定界符所在的词，避免相邻路径的通配符被配成一对。
export function insidePromptPath(text:string,from:number,to:number){
  const boundary=/[\s()[\]{}<>"'`\ufffc]/;
  let start=from,end=to;
  while(start>0&&from-start<256&&!boundary.test(text[start-1]))start--;
  while(end<text.length&&end-to<256&&!boundary.test(text[end]))end++;
  const word=text.slice(start,end).replace(/[.,;:!?，。；：！？]+$/u,"");
  if(from===start||to===start+word.length)return false;
  return /[/\\]|\.[a-z0-9]{1,24}$/i.test(word.replace(/[*_~]+$/,""));
}

// 每一步的坐标均基于上一步的结果。同文替换也会移除原来的装饰。
export function mapPromptBlocks<T extends {end:number}>(blocks:Map<number,T>,mapping:Mapping){
  let current=blocks;
  for(const step of mapping.maps){
    const spans:{from:number;to:number}[]=[];
    step.forEach((from,to)=>spans.push({from,to}));
    if(!spans.length)continue;
    const next=new Map<number,T>();
    let index=0;
    for(const [start,block] of current){
      while(index<spans.length&&spans[index].to<start)index++;
      if(index<spans.length&&spans[index].from<=block.end)continue;
      const mapped=step.map(start);
      next.set(mapped,mapped===start?block:{...block,end:block.end+mapped-start});
    }
    current=next;
    if(!current.size)break;
  }
  return current;
}

// 只缓存当前草稿。解析树使用块内坐标，前文增删不影响后面相同的段落。
export function promptBlocks(text:string,cache:PromptBlocks){
  const current:PromptBlocks=new Map();
  const blocks:{offset:number;tree:PromptTree}[]=[];
  let start=0;
  function add(end:number,code=false){
    if(end<=start||end-start>(code?32768:5000))return;
    const source=text.slice(start,end);
    if(!code&&(source.match(/[*_~`]/g)?.length??0)>200)return;
    const tree=current.get(source)??cache.get(source)??markdownLanguage.parser.parse(source);
    current.set(source,tree);
    blocks.push({offset:start,tree});
  }
  const listColumns:number[]=[];
  let fence:{marker:string;minimum:number;column:number}|undefined;
  for(let at=0;at<text.length;){
    const newline=text.indexOf("\n",at),end=newline<0?text.length:newline;
    const line=text.slice(at,end);
    const indent=width(line.match(/^[ \t]*/)![0]);
    if(fence&&line.trim()&&indent<fence.minimum){
      add(at-1,true);start=at;fence=undefined;
    }
    if(fence){
      const close=/^[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(line);
      if(close?.[1].startsWith(fence.marker)&&indent<=fence.column+3){
        add(end,true);start=end+1;fence=undefined;
      }
    }else if(!line.trim()){
      add(at-1);start=end+1;
    }else{
      while(listColumns.length&&listColumns.at(-1)!>indent)listColumns.pop();
      const parent=listColumns.at(-1)??0;
      const item=/^[ \t]*(?:[-+*]|\d{1,9}[.)])[ \t]+/.exec(line);
      if(item&&indent<=parent+3)listColumns.push(width(item[0]));
      const open=/^([ \t]*(?:(?:[-+*]|\d{1,9}[.)])[ \t]+)?)(`{3,}|~{3,})(.*)$/.exec(line);
      if(open&&!(open[2][0]==="`"&&open[3].includes("`"))){
        const minimum=listColumns.at(-1)??0,column=width(open[1]);
        if(column<=minimum+3){
          // 深层缩进需要前面的列表标记才能被解析器识别为围栏。
          if(!parent){add(at-1);start=at;}
          fence={marker:open[2],minimum,column};
        }
      }
    }
    at=end+1;
  }
  add(text.length,!!fence);
  cache.clear();
  for(const [source,tree] of current)cache.set(source,tree);
  return blocks;
}

function width(indent:string){
  let column=0;
  for(const char of indent)column+=char==="\t"?4-column%4:1;
  return column;
}

function shiftRows(text:string,start:number,end:number,delta:number,minimum:number,changes:PromptChange[]){
  while(start<end){
    const newline=text.indexOf("\n",start);
    const row=text.slice(start,newline<0?text.length:newline);
    const space=row.match(/^[ \t]*/)![0],columns=width(space);
    const next=Math.max(minimum,columns+delta);
    if(row.trim()&&columns>=minimum&&columns!==next)changes.push({start,end:start+space.length,text:" ".repeat(next)});
    if(newline<0)break;
    start=newline+1;
  }
}

function renumber(text:string,item:Node,number:number,changes:PromptChange[]){
  for(let sibling=item.nextSibling;sibling;sibling=sibling.nextSibling){
    const mark=sibling.firstChild;
    if(mark?.name!=="ListMark")break;
    const digits=text.slice(mark.from,mark.to-1);
    if(!/^\d+$/.test(digits))break;
    const next=String(++number).padStart(/^0/.test(digits)?digits.length:1,"0");
    if(next===digits)continue;
    changes.push({start:mark.from,end:mark.to-1,text:next});
    const row=text.indexOf("\n",mark.to);
    if(row>=0&&next.length!==digits.length)shiftRows(text,row+1,sibling.to,next.length-digits.length,0,changes);
  }
}

export function promptListBreak(text:string,from:number){
  if(from!==text.length&&text[from]!=="\n")return;
  const start=text.lastIndexOf("\n",from-1)+1;
  let line=listLine.exec(text.slice(start,from));
  if(!line)return;
  let item=markdownLanguage.parser.parse(text).resolve(start+line[1].length,1);
  if(item.name!=="ListMark"||item.parent?.name!=="ListItem")return;
  item=item.parent;
  const empty=!line[6].trim();
  if(empty){
    const parent=item.parent?.parent;
    if(parent?.name!=="ListItem")return {start,text:"",changes:[]};
    const head=text.lastIndexOf("\n",parent.from-1)+1;
    line=listLine.exec(text.slice(head,text.indexOf("\n",parent.from)));
    if(!line)return;
    item=parent;
  }
  const changes:PromptChange[]=[];
  let marker=line[2];
  if(line[3]){
    const number=Number(line[3])+1;
    marker=String(number).padStart(line[3].length,"0")+line[4];
    // 仅处理同一列表的直接子项，代码中的数字和嵌套编号保持原样。
    renumber(text,item,number,changes);
  }
  return {start:empty?start:from,text:(empty?"":"\n")+line[1]+marker+" "+(line[5]?"[ ] ":""),changes};
}

function listHead(text:string,item:Node){
  const start=text.lastIndexOf("\n",item.from-1)+1;
  const head=listLine.exec(text.slice(start,text.indexOf("\n",item.from)<0?text.length:text.indexOf("\n",item.from)));
  if(!head||start+head[1].length!==item.from)return;
  return {start,indent:width(head[1]),marker:head[2],number:Number(head[3]),content:width(head[0].match(/^[ \t]*\S+[ \t]+/)![0])};
}

export function promptTab(text:string,from:number,to:number,outdent:boolean){
  const start=text.lastIndexOf("\n",from-1)+1,changes:PromptChange[]=[];
  const tree=markdownLanguage.parser.parse(text);
  let node=tree.resolve(from,1);
  if(node.name==="Document"||text[from]==="\n")node=tree.resolve(from,-1);
  while(node.parent&&node.name!=="FencedCode")node=node.parent;
  if(node.name==="FencedCode"){
    const [open,close]=node.getChildren("CodeMark");
    if(!open||start<=open.to||to>(close?.from??node.to)||close&&start===text.lastIndexOf("\n",close.from-1)+1)return [];
    if(!outdent&&from===to)return [{start:from,end:from,text:"  "}];
    const minimum=node.parent?.name==="ListItem"?listHead(text,node.parent)?.content??0:0;
    shiftRows(text,start,Math.max(to,start+1),outdent?-2:2,minimum,changes);
    return changes;
  }
  if(from!==to)return [];
  const first=start+text.slice(start).match(/^[ \t]*/)![0].length;
  const mark=tree.resolve(first,1),item=mark.parent;
  if(mark.name!=="ListMark"||item?.name!=="ListItem"||from<mark.to)return [];
  const anchor=outdent?item.parent?.parent:item.prevSibling;
  if(anchor?.name!=="ListItem")return [];
  const old=listHead(text,item),base=listHead(text,anchor);
  if(!old||!base)return [];
  const indent=outdent?base.indent:base.content;
  const nested=anchor.lastChild;
  const previous=nested?.name==="OrderedList"&&nested.lastChild?listHead(text,nested.lastChild):undefined;
  const ordered=outdent?base.number:old.number;
  const number=outdent?base.number+1:(previous?.number??0)+1;
  const marker=outdent?base.marker:old.marker;
  const next=Number.isFinite(ordered)?number+marker.slice(-1):marker;
  changes.push({start,end:mark.to,text:" ".repeat(indent)+next});
  const row=text.indexOf("\n",mark.to);
  if(row>=0)shiftRows(text,row+1,item.to,indent-old.indent+next.length-old.marker.length,0,changes);
  if(Number.isFinite(old.number))renumber(text,item,outdent?0:old.number-1,changes);
  if(outdent&&Number.isFinite(base.number))renumber(text,anchor,number,changes);
  return changes;
}

export function promptFenceBreak(text:string,from:number,to:number){
  const prefix=text.slice(0,from);
  if(!/```|~~~/.test(prefix))return;
  let node=markdownLanguage.parser.parse(text).resolve(from,-1);
  while(node.name!=="FencedCode"&&node.parent)node=node.parent;
  if(node.name!=="FencedCode")return;
  const [open,close]=node.getChildren("CodeMark");
  if(!open||from<open.to||close&&from>=close.to)return;
  const lineStart=prefix.lastIndexOf("\n")+1;
  const lead=text.slice(text.lastIndexOf("\n",open.from-1)+1,open.from);
  const indent=lead.replace(/[^\t >]/g," ");
  // 只改末尾两行，避免覆盖后文的结束标记或已有技能标签。
  if(!close&&from===to&&from===text.length&&lineStart>open.to){
    const previous=prefix.lastIndexOf("\n",lineStart-2)+1;
    if(previous>open.to&&/^[ \t]*\n[ \t]*$/.test(prefix.slice(previous))){
      return {start:previous,text:indent+text.slice(open.from,open.to)+"\n"};
    }
  }
  const padding=lineStart<=open.from?indent:prefix.slice(lineStart).match(/^[ \t]*/)![0];
  return {start:from,text:"\n"+padding};
}
