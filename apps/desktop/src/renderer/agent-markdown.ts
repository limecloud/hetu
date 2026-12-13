import type {Options} from "react-markdown";
import remarkGfm from "remark-gfm";

type MarkdownNode={type:string;value?:string;children?:MarkdownNode[];data?:{hName?:string;hProperties?:Record<string,unknown>}};

const rtlLetter=/[\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Syriac}\p{Script=Thaana}\p{Script=Nko}\p{Script=Samaritan}\p{Script=Mandaic}]/u;

function proseDirection(root:MarkdownNode){
 const stack=[root];let sample="";
 while(stack.length&&sample.length<2000){
  const node=stack.pop()!;
  if(node.type==="text")sample+=(node.value??"").slice(0,2000-sample.length);
  else if(node.type==="break"||node.type==="inlineCode")sample+=" ";
  else if(node.children)for(let i=node.children.length-1;i>=0;i--)stack.push(node.children[i]);
 }
 if(!rtlLetter.test(sample))return "ltr";
 let balance=0,first=0;
 for(const word of sample.split(/\s+/)){
  if(/[\\/]/.test(word))continue;
  const letter=word.match(/\p{L}/u)?.[0];if(!letter)continue;
  const sign=rtlLetter.test(letter)?1:-1;
  first||=sign;balance+=sign;
 }
 return (balance||first)>0?"rtl":"ltr";
}

function remarkProseDirection(){
 return (root:MarkdownNode)=>{
  const stack=[root];
  while(stack.length){
   const node=stack.pop()!;
   if(node.type==="paragraph"||node.type==="heading"||node.type==="tableCell"){
    if(proseDirection(node)==="rtl"){
     const hProperties={dir:"rtl"};
     node.data={...node.data,hProperties:{...node.data?.hProperties,...hProperties}};
     // 紧凑列表会去掉段落标签，用行内容器隔离文字方向，保留列表标记位置。
     if(node.type==="paragraph")node.children=[{type:"directionRun",data:{hName:"bdi",hProperties},children:node.children}];
    }
   }else if(node.type==="inlineCode")node.data={...node.data,hProperties:{...node.data?.hProperties,dir:"ltr"}};
   if(node.children)for(const child of node.children)stack.push(child);
  }
 };
}

/** 保留Agent原换行；逐节点追加，避免长段落展开参数超过调用栈。 */
export function remarkAgentLineBreaks(){
 return (root:MarkdownNode)=>{
  const stack=[root];
  while(stack.length){
   const parent=stack.pop()!,children=parent.children;if(!children)continue;
   let result:MarkdownNode[]|undefined;
   for(let index=0;index<children.length;index++){
    const child=children[index],value=child.value;
    if(child.type==="text"&&value!==undefined&&/[\r\n]/.test(value)){
     result??=children.slice(0,index);let start=0;
     for(let offset=0;offset<value.length;offset++){
      const code=value.charCodeAt(offset);if(code!==10&&code!==13)continue;
      if(offset>start)result.push({type:"text",value:value.slice(start,offset)});
      result.push({type:"break"});if(code===13&&value.charCodeAt(offset+1)===10)offset++;start=offset+1;
     }
     if(start<value.length)result.push({type:"text",value:value.slice(start)});
    }else{result?.push(child);if(child.children)stack.push(child);}
   }
   if(result)parent.children=result;
  }
 };
}

export const agentMarkdownPlugins:Options["remarkPlugins"]=[[remarkGfm,{singleTilde:false}],remarkProseDirection,remarkAgentLineBreaks];
