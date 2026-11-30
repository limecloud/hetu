import type {SessionSnapshot} from "../../agent-session-contract.ts";

/** 只投影公开错误类型；上游HTML、地址、Header及凭据留在引擎诊断中。 */
export function codexTurnError(error:any,turnId:string|undefined,retrying:boolean):NonNullable<SessionSnapshot["turn_error"]>{
 const info=error?.codexErrorInfo;
 const status=info&&typeof info==="object"?Object.values(info).map((value:any)=>value?.httpStatusCode).find(value=>Number.isInteger(value)&&value>=400&&value<=599):undefined;
 const messages:Record<string,string>={unauthorized:"模型服务认证未通过，请检查引擎登录或渠道配置。",rateLimitExceeded:"模型服务请求达到限制，请稍后继续。",usageLimitExceeded:"模型服务用量已达到限制。",contextWindowExceeded:"当前会话已达到模型上下文上限。",modelNotFound:"当前模型不可用，请检查模型选择。",serverOverloaded:"模型服务暂时繁忙。",badRequest:"模型服务未接受本轮请求。"};
 const message=status?status===401||status===403?`模型服务认证未通过（HTTP ${status}）。`:status===429?"模型服务请求达到限制（HTTP 429）。":status>=500?`模型服务暂时不可用（HTTP ${status}）。`:`模型服务未接受本轮请求（HTTP ${status}）。`:typeof info==="string"&&messages[info]||"引擎未能完成本轮请求，请核对原线程。";
 const kind=typeof info==="string"?info:info&&typeof info==="object"?Object.keys(info).find(key=>key in messages):undefined;
 return {turn_id:turnId,message,retrying,...(kind&&kind in messages?{code:kind}:{}),...(status?{http_status:status}:{})};
}
