import {writeFile} from "node:fs/promises";
import path from "node:path";
import {launchExecutionWorkspace,createExecutionChat} from "./execution-workspace.ts";

/** 独立ACP进程报告原生命令，所有请求进入线缆日志，不访问模型服务。 */
export async function launchComposer(evidence:string){
 const result=await launchExecutionWorkspace({seedWork:true,evidence});
 await writeFile(path.join(result.folder,"kilo"),String.raw`#!${path.join(result.folder,"node")}
if(process.argv.includes('--version')){console.log('2.0.14');process.exit(0);}
const fs=require('node:fs'),readline=require('node:readline');let session='session-'+process.pid,count=0,revision=1,prompt;
const send=value=>process.stdout.write(JSON.stringify(value)+'\n');
const commands=()=>send({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'available_commands_update',availableCommands:[{name:'review',description:'核对原稿结构 '+revision,input:{hint:'审阅重点'}},{name:'clear',description:'清理原会话上下文'},...Array.from({length:12},(_,i)=>({name:'tool-'+i,description:'原生目录项目 '+i}))]}}});
process.on('SIGUSR1',()=>{revision++;commands();});
fs.appendFileSync(process.env.TEST_PROTOCOL_LOG,JSON.stringify({kind:'composer-start',role_present:fs.existsSync('AGENTS.md')&&fs.readFileSync('AGENTS.md','utf8').includes('保留固定角色')})+'\n');
readline.createInterface({input:process.stdin}).on('line',line=>{
 const value=JSON.parse(line);fs.appendFileSync(process.env.TEST_PROTOCOL_LOG,JSON.stringify(value)+'\n');
 if(value.method==='initialize')return send({id:value.id,result:{protocolVersion:1,agentCapabilities:{loadSession:true,_meta:{antigravity:{systemPrompt:{append:true}}}}}});
 if(value.method==='session/new'||value.method==='session/load'){if(value.params.sessionId)session=value.params.sessionId;send({id:value.id,result:{sessionId:session,models:{availableModels:[{modelId:'test-model',name:'测试模型'}]}}});commands();return;}
 if(value.method==='session/set_model')return send({id:value.id,result:{}});
 if(value.method==='session/prompt'){
  prompt=value.id;const text=value.params.prompt.filter(item=>item.type==='text').map(item=>item.text).join('\n');
  if(text.includes('WAIT-PERMISSION'))return send({id:'permission-fixed',method:'session/request_permission',params:{sessionId:session,toolCall:{title:'原审批'},options:[{optionId:'allow-once',name:'允许一次',kind:'allow_once'}]}});
  send({method:'session/update',params:{sessionId:session,update:{sessionUpdate:'agent_message_chunk',content:{type:'text',text:'原请求已完成 '+(++count)+'\n\n'+String.fromCharCode(96).repeat(3)+'js\nconst original = true;\n'+String.fromCharCode(96).repeat(3)}}}});
  return send({id:value.id,result:{stopReason:'end_turn'}});
 }
 if(value.id==='permission-fixed'&&value.result)return send({id:prompt,result:{stopReason:'end_turn'}});
 if(value.method==='session/cancel')return send({id:prompt,result:{stopReason:'cancelled'}});
 if(value.id!==undefined)send({id:value.id,result:{}});
});
`,{mode:0o700});
 await result.page.getByRole("dialog",{name:"创建会话",exact:true}).getByRole("combobox",{name:"会话作品",exact:true}).selectOption({label:"外部执行隔离小说"});
 await createExecutionChat(result.page,"kilo");
 return result;
}
