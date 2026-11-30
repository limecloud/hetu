import type {AgentModel,SessionLaunch} from "../agent-session-contract.ts";
import {validateBotPermission} from "./agent-permissions.ts";
import {validBotBackgroundRun} from "./bot-background.ts";

/** 创建只接受已接线的有界选项；实际模型目录在原执行端核对。 */
export function validateLaunchChoices(value:SessionLaunch):void{
 validateBotPermission(value.client,value.bot_context?.permission_mode);
 if(value.bot_context?.background_run!==undefined&&(!validBotBackgroundRun(value.bot_context.background_run)||value.client!=="codex"||value.surface!=="gui"))throw Error("此后台运行仅支持受限Codex结构化会话。");
 for(const [name,limit] of [["model",255],["reasoning_effort",80],["service_tier",80]] as const){
  const selected=value[name];if(selected===undefined||name==="service_tier"&&selected===null)continue;
  if(typeof selected!=="string"||!selected.trim()||selected.length>limit||/[\u0000-\u001f\u007f]/.test(selected))throw Error("模型、推理强度或速度标识无效。");
 }
 if((value.reasoning_effort!==undefined||value.service_tier!==undefined)&&!value.model)throw Error("请先选择对应模型。");
 if(value.service_tier!==undefined&&value.client!=="codex")throw Error("此引擎尚无速度启动适配。");
 if(value.reasoning_effort!==undefined&&value.client!=="codex"&&value.surface!=="gui")throw Error("此原生终端尚无推理强度启动适配。");
}

export function validateModelChoices(models:readonly AgentModel[],value:Pick<SessionLaunch,"model"|"reasoning_effort"|"service_tier">):void{
 const chosen=models.find(model=>model.id===value.model);
 if(!chosen)throw Error("模型已不可用，请重新选择。");
 if(value.reasoning_effort!==undefined&&!chosen.efforts.includes(value.reasoning_effort))throw Error("该模型不支持所选推理档位。");
 if(value.service_tier!==undefined&&(!chosen.service_tiers?.length||value.service_tier!==null&&!chosen.service_tiers.some(tier=>tier.id===value.service_tier)))throw Error("速度档位已不可用，原配置保持。");
}

/** 目录和会话读取使用同一原生字段投影，不推测模型说明或速度档位。 */
export function codexModelOptions(rows:any[]):AgentModel[]{
 return rows.filter(item=>typeof item?.model==="string"&&typeof item.displayName==="string").map(item=>({
  id:item.model,name:item.displayName,...(typeof item.description==="string"?{description:item.description}:{}),
  efforts:(item.supportedReasoningEfforts??[]).filter((option:any)=>typeof option?.reasoningEffort==="string").map((option:any)=>option.reasoningEffort),
  effort_descriptions:Object.fromEntries((item.supportedReasoningEfforts??[]).filter((option:any)=>typeof option?.reasoningEffort==="string"&&typeof option.description==="string").map((option:any)=>[option.reasoningEffort,option.description])),
  ...(typeof item.defaultReasoningEffort==="string"?{default_effort:item.defaultReasoningEffort}:{}),
  service_tiers:(item.serviceTiers??[]).filter((tier:any)=>typeof tier?.id==="string"&&typeof tier.name==="string"&&typeof tier.description==="string").map((tier:any)=>({id:tier.id,name:tier.name,description:tier.description})),
  ...(item.defaultServiceTier===null||typeof item.defaultServiceTier==="string"?{default_service_tier:item.defaultServiceTier}:{}),
 }));
}
