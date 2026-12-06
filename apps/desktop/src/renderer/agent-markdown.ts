import type {Options} from "react-markdown";
import remarkGfm from "remark-gfm";

type MarkdownNode={type:string;value?:string;children?:MarkdownNode[]};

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

export const agentMarkdownPlugins:Options["remarkPlugins"]=[[remarkGfm,{singleTilde:false}],remarkAgentLineBreaks];
