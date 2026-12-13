import type {State,Tokenizer} from "micromark-util-types";
import type {Processor} from "unified";
import type {} from "remark-parse";

declare module "micromark-util-types" {
  interface TokenTypeMap {chatFormula:"chatFormula";chatFormulaBreak:"chatFormulaBreak";chatFormulaEnd:"chatFormulaEnd"}
}

function price(body:string){
  if(!/^\d[\d.,]*[\s!):;?]/.test(body))return false;
  if(!/\\[a-zA-Z]|[_^]/.test(body))return true;
  let depth=0;
  for(const [token] of body.matchAll(/\\[a-zA-Z]+|\\.|[{}]|\p{L}{3,}/gu)){
    if(token==="{")depth++;
    else if(token==="}")depth=Math.max(0,depth-1);
    else if(!depth&&!token.startsWith("\\"))return true;
  }
  return false;
}

// 在 Markdown 转义和强调之前读取 TeX，失败时交回原分词器。
const tokenize:Tokenizer=function(effects,ok,nok){
  let delimiter="",body="",escaped=false,closing=0;
  const start:State=code=>{
    if(code===36&&this.previous===36)return nok(code);
    effects.enter("chatFormula");
    effects.consume(code);
    if(code===92)return bracket;
    delimiter="$";
    return dollars;
  };
  const bracket:State=code=>{
    if(code!==40&&code!==91)return nok(code);
    delimiter=code===40?"\\(":"\\[";
    effects.consume(code);
    return read;
  };
  const dollars:State=code=>{
    if(code!==36)return read(code);
    effects.consume(code);
    delimiter+="$";
    return dollars;
  };
  const finish:State=code=>{
    if(!body.trim()||delimiter==="\\["&&/^[\d\s,]+$/.test(body))return nok(code);
    if(delimiter==="$"&&(/\s$/.test(body)||code!==null&&code>=48&&code<=57||price(body)))return nok(code);
    effects.exit("chatFormulaEnd");
    effects.exit("chatFormula");
    return ok(code);
  };
  const read:State=code=>{
    if(body.length>8192||escaped&&(code===40||code===91)&&delimiter.startsWith("\\"))return nok(code);
    if(closing&&code!==36)return closing===delimiter.length?finish(code):nok(code);
    if(code===null||code===96)return nok(code);
    const char=code<0?" ":String.fromCharCode(code);
    if(!body&&delimiter==="$"&&/\s/.test(char))return nok(code);
    const newline=code>=-5&&code<=-3;
    const dollarEnd=!escaped&&code===36&&delimiter.startsWith("$");
    const bracketEnd=escaped&&((delimiter==="\\("&&code===41)||(delimiter==="\\["&&code===93));
    // 每个物理行须有自己的子事件，尤其是仅含结束符的最后一行。
    if(bracketEnd||dollarEnd&&!closing)effects.enter("chatFormulaEnd");
    if(newline)effects.enter("chatFormulaBreak");
    effects.consume(code);
    if(newline)effects.exit("chatFormulaBreak");
    if(dollarEnd)closing++;
    else if(bracketEnd){
      body=body.slice(0,-1);
      return finish;
    }else{
      body+=char;
      escaped=!escaped&&code===92;
    }
    return read;
  };
  return start;
};

export function remarkChatMath(this:Processor){
  const data=this.data();
  (data.micromarkExtensions??=[]).push({text:{36:{tokenize},92:{tokenize}}});
  (data.fromMarkdownExtensions??=[]).push({
    enter:{chatFormula(token){
      this.enter({type:"inlineCode",value:this.sliceSerialize(token),data:{hName:"span",hProperties:{className:["chat-formula"]}}},token);
    }},
    exit:{chatFormula(token){this.exit(token);}},
  });
}
