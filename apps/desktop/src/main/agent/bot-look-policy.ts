/** 巡视的原生命令只做读取；按实际Shell词法核验，不接受模型自报的效果。 */
export type LookShell="bash"|"powershell";
type Word={text:string;quoted:boolean};
const plain=/^[A-Za-z0-9._/:=@,+-]+$/;
const wrapper=/^(?:(?:\/usr|\/usr\/local|\/opt\/homebrew)?\/bin\/)?(?:ba|z)?sh[ \t]+-l?c[ \t]+((?:'[^']*'(?!')|"(?:[^"\\$`!]|\\["\\])*"|\\')+)$/;
function unwrap(text:string){const trimmed=text.replace(/^[ \t]+|[ \t]+$/g,"");const match=wrapper.exec(trimmed);return match?match[1].replace(/'([^']*)'|"((?:[^"\\]|\\.)*)"|\\(')/g,(_,single,double,quote)=>single??double?.replace(/\\(.)/g,"$1")??quote):trimmed;}
function words(text:string):Word[]|null{
 const result:Word[]=[];let consumed="";
 for(const match of text.matchAll(/(?<=^|[ \t])(?:'([^'\n\r]*)'|"((?:[^"\\$`\n\r]|\\[^$`\n\r])*)"|([^\s'"]+))(?=[ \t]|$)/g)){
  if(match[3]!==undefined&&(!plain.test(match[3])||match[3].startsWith("=")))return null;
  result.push({text:match[1]??match[2]?.replace(/\\(["\\])/g,"$1")??match[3],quoted:match[3]===undefined});consumed+=match[0];
 }
 return consumed.replace(/[ \t]/g,"")===text.replace(/[ \t]/g,"")?result:null;
}
function parts(text:string){const result:string[]=[];let start=0,quote="";for(let i=0;i<text.length;i++){const char=text[i];if(quote==='"'&&char==="\\"){i++;continue;}if(char==="'"||char==='"'){if(!quote)quote=char;else if(quote===char)quote="";}else if(!quote&&(char===";"||"&|".includes(char)&&text[i+1]===char)){result.push(text.slice(start,i));i+=char===";"?0:1;start=i+1;}}result.push(text.slice(start));return result;}
const commands:Record<string,string[][]>={
 git:[["log"],["show"],["diff"],["status"],["branch"],["rev-parse"],["ls-files"]],
 gh:[["pr","view"],["pr","list"],["pr","checks"],["pr","diff"],["issue","view"],["issue","list"],["run","view"],["run","list"]],
 cat:[[]],head:[[]],ls:[[]],rg:[[]],
};
function partAllowed(text:string,shell:LookShell,platform:NodeJS.Platform){
 const redirect=shell==="bash"?/[ \t]+2>(?:&1|\/dev\/null)$/:/[ \t]+2>&1$/;
 const parsed=words(text.replace(/^[ \t]+|[ \t]+$/g,"").replace(redirect,""));if(!parsed?.length)return false;
 if(shell==="powershell"&&parsed.some(word=>word.quoted?(word.text.includes('"')||!word.text||word.text.endsWith("\\")):word.text.startsWith("@")||word.text.includes(",")))return false;
 if((shell==="powershell"||platform==="win32")&&parsed.some(word=>word.quoted&&(/[&|<>^%!]/.test(word.text)||/[,;]/.test(word.text)&&!/[ \t]/.test(word.text))))return false;
 const [program,...args]=parsed.map(word=>word.text),prefix=Object.hasOwn(commands,program)?commands[program].find(prefix=>prefix.every((word,i)=>args[i]===word)):undefined;
 if(!prefix)return false;const rest=args.slice(prefix.length);
 if(program==="git"){
  if(rest.some(word=>word.startsWith("-c")||/^-[^-]*o/.test(word)||/^--(output|exec|ext-diff|textconv|upload-pack|receive-pack)/.test(word)||word.startsWith(":")))return false;
  if(prefix[0]==="branch"&&!rest.every(word=>["-a","-r","--all","--remotes"].includes(word)))return false;
 }
 if(program==="gh"){
  const repo=/^(?:github\.com\/)?[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
  if(rest.some((word,i)=>/^--(method|input|field|raw-field)/.test(word)||/^-[^-]*[XfF]/.test(word)
   ||word==="--web"||word.startsWith("--web=")||/^-[^-]*[Rw]/.test(word)&&word!=="-R"
   ||(rest[i-1]==="-R"||rest[i-1]==="--repo")&&!repo.test(word)
   ||word.startsWith("--repo=")&&!repo.test(word.slice(7))||word.includes("://")&&!word.startsWith("https://github.com/")))return false;
 }
 if(program==="rg"&&rest.some(word=>/^--(pre|hostname-bin|hyperlink-format)/.test(word)))return false;
 // 原生文件读取不进入作品私有目录或常见认证文件；作品沿受管MCP读取。
 if(parsed.some(word=>/(?:^|[/\\])(?:\.hetu|\.ssh|\.aws|\.gnupg|\.env|auth\.json|credentials(?:\.json)?)(?:$|[/\\.])/i.test(word.text)))return false;
 return true;
}
export function lookCommandAllowed(command:unknown,platform:NodeJS.Platform=process.platform):boolean{
 if(typeof command!=="string"||command.length>16_384||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u0085\u2013-\u201e\u2028\u2029\ufeff]/.test(command))return false;
 const shells:LookShell[]=platform==="win32"?["powershell","bash"]:["bash"];
 return shells.every(shell=>parts(shell==="bash"?unwrap(command):command).every(part=>partAllowed(part,shell,platform)));
}
