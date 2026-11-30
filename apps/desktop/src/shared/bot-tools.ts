export type BotToolsRef={bot_id:string;revision:number;sha256:string};
export type BotToolSecret={name:string;value:string}|{name:string;keep:true};
export type BotToolInput={url:string;headers?:BotToolSecret[]}|{command:string;args:string[];env?:BotToolSecret[]};
export type BotToolView={name:string;url?:string;command?:string;args?:string[];headers?:{name:string;configured:true}[];env?:{name:string;configured:true}[]};
export type BotToolsCatalog={bot_ref:BotToolsRef;tools_ref:BotToolsRef;tools:BotToolView[];supported:boolean;read_only:boolean};
export type BotToolsLoaded={tools_ref:BotToolsRef;conflicts:string[]};

export const validBotToolName=(name:string)=>/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name)&&name.toLowerCase()!=="hetu";
export function freeBotToolName(name:string,taken:ReadonlySet<string>):string{
 const base=validBotToolName(name)?name:"tool";
 if(!taken.has(base))return base;
 for(let index=2;;index++){const suffix="-"+index,candidate=base.slice(0,64-suffix.length)+suffix;if(!taken.has(candidate))return candidate;}
}

const nameNoise=new Set(["mcp","server","servers","api","www","app","com","io","dev","ai"]);
/** 来源建议只用于新增项，保留已有工具名称。 */
export function botToolNameFrom(detail:string):string{
 const meaningful=(words:string[])=>words.map(word=>word.toLowerCase().replace(/[^a-z0-9]/g,"")).filter(word=>word&&!nameNoise.has(word)).join("-").slice(0,64);
 let name:string;
 try{name=meaningful(new URL(detail).hostname.split("."));}
 catch{
  const parts=detail.trim().split(/\s+/),pkg=parts.find((part,index)=>index>0&&!part.startsWith("-"))??parts[0]??"";
  const [scope,base]=pkg.startsWith("@")?pkg.slice(1).split("/"):[undefined,pkg];
  name=meaningful((base??"").replace(/@[^@]*$/,"").split(/[-_.]/))||meaningful([scope??""]);
 }
 return validBotToolName(name)?name:"tool";
}

/** 按执行平台分词；仅保存字面参数，不解释Shell语法或展开环境。 */
function commandTokens(text:string,platform:"posix"|"win32"):string[]{
 const escaping=platform!=="win32",parts:string[]=[];
 let current="",quote="",started=false,unsafe=false,index=0;
 while(index<text.length){
  const character=text[index],next=text[index+1];
  if(quote){
   if(escaping&&character==="\\"&&quote==='"'&&next!==undefined){unsafe||=!"$`\"\\".includes(next);current+=next;index+=2;continue;}
   unsafe||=quote==='"'&&(character==="`"||character==="$"&&"({".includes(next??"\0"));
   if(character===quote){quote="";started=true;}else current+=character;
   index++;continue;
  }
  if(character==='"'||character==="'"){quote=character;started=true;index++;continue;}
  if(escaping&&character==="\\"&&next!==undefined){current+=next;started=true;index+=2;continue;}
  if(/\s/.test(character)){if(started){parts.push(current);current="";started=false;}index++;continue;}
  unsafe||=escaping&&character==="\\"&&next===undefined||";&|<>`".includes(character)||character==="#"&&!started||character==="$"&&"({'\"".includes(next??"\0");
  current+=character;started=true;index++;
 }
 if(quote||unsafe||/[\r\n]/.test(text))throw Error("请填写引号闭合的单行启动命令。Shell表达式不受支持，也可手动填写详情。");
 if(started)parts.push(current);
 return parts;
}

/** 表单就地验证；Core仍独立核验精确输入、目录CAS和凭据来源。 */
export function botToolInputError(name:string,server:BotToolInput,saved?:BotToolView):string|undefined{
 const bytes=(text:string)=>new TextEncoder().encode(text).length,control=/[\u0000-\u001f\u007f-\u009f]/;
 if(!validBotToolName(name))return "名称须以字母或数字开头，最多64个字符，仅使用字母、数字、连字符和下划线，且不能使用宿主名称。";
 if("url" in server){
  try{const url=new URL(server.url);if(!["http:","https:"].includes(url.protocol)||!url.hostname||url.username||url.password||server.url.includes("#")||control.test(server.url)||bytes(server.url)>8192)throw Error();}catch{return "请填写不含用户凭据或片段的HTTP(S)工具URL。";}
 }else{
  if(!server.command.trim()||server.command!==server.command.trim()||bytes(server.command)>4096||control.test(server.command))return "请填写有效启动命令。";
  if(server.args.length>128||server.args.some(arg=>bytes(arg)>8192||control.test(arg)))return "参数超过预算或含有控制字符。";
 }
 const rows="url" in server?server.headers??[]:server.env??[],header="url" in server,names=new Set<string>();
 if(rows.length>64)return "环境变量或请求头最多64项。";
 for(const row of rows){
  const valid=header?/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/.test(row.name):/^[A-Za-z_][A-Za-z0-9_]*$/.test(row.name),key=header?row.name.toLowerCase():row.name;
  if(!valid||bytes(row.name)>128||names.has(key))return "环境变量或请求头名称无效或重复。";
  names.add(key);if("value" in row&&(bytes(row.value)>8192||control.test(row.value)))return "私密值超过预算或含有控制字符。";
 }
 if(rows.some(row=>"keep" in row)&&(!saved||("url" in server?server.url!==saved.url:server.command!==saved.command||JSON.stringify(server.args)!==JSON.stringify(saved.args))))return "工具地址或命令已变化，请重新填写私密值。";
}

/** 只分词，不运行命令或展开环境；URL、命令和标准MCP JSON共用详情编辑器。 */
export function parseBotToolSource(source:string,platform:"posix"|"win32"="posix"):{name:string;server:BotToolInput}{
 const text=source.trim();if(!text||text.length>64000)throw Error("请粘贴工具URL、启动命令或MCP配置。");
 if(text.startsWith("{")){
  let value:any;try{value=JSON.parse(text);}catch{throw Error("MCP配置不是有效JSON。");}
  const entries=value.mcpServers??value.mcp_servers;
  let name="tool",server=value;
  if(entries){const keys=Object.keys(entries);if(keys.length!==1)throw Error("请一次选择一项工具配置。");name=keys[0];server=entries[name];}
  else if(typeof value.name==="string")name=value.name;
  if(!server||typeof server!=="object"||Array.isArray(server))throw Error("MCP工具配置无效。");
  const secrets=(value:any):BotToolSecret[]=>{if(value===undefined)return [];if(!value||typeof value!=="object"||Array.isArray(value)||Object.values(value).some(v=>typeof v!=="string"))throw Error("环境变量和请求头须为文字键值。");return Object.entries(value).map(([name,value])=>({name,value:value as string}));};
  if(typeof server.url==="string")return {name,server:{url:server.url,headers:secrets(server.headers??server.http_headers)}};
  if(typeof server.command==="string"&&(server.args===undefined||Array.isArray(server.args)&&server.args.every((s:unknown)=>typeof s==="string")))return {name,server:{command:server.command,args:server.args??[],env:secrets(server.env)}};
  throw Error("MCP配置需要URL或启动命令。");
 }
 if(/^https?:|^[a-z][a-z0-9+.-]*:\/\//i.test(text)){
  const error=botToolInputError("tool",{url:text});if(error)throw Error(error);
  return {name:botToolNameFrom(text),server:{url:text}};
 }
 const parts=commandTokens(text,platform),environment=new Map<string,string>();let index=0;
 while(index<parts.length&&/^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[index])){
  const token=parts[index++],equals=token.indexOf("="),name=token.slice(0,equals);environment.delete(name);environment.set(name,token.slice(equals+1));
 }
 const command=parts[index]??"",args=parts.slice(index+1),name=botToolNameFrom([command,...args].join(" "));
 const server:BotToolInput={command,args,...(environment.size?{env:[...environment].map(([name,value])=>({name,value}))}:{})};
 const error=botToolInputError(name,server);if(error)throw Error(error);
 return {name,server};
}
