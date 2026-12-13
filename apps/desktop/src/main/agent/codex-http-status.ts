export type CodexHttpStatus={http_status:number;retry_after_seconds?:number};

/** 只输出传输事实，诊断中的地址、Header及正文不离开本函数。 */
export function codexHttpStatus(line:string):CodexHttpStatus|undefined{
 if(!line.includes("codex_http_client::client:")||line.length>8192)return;
 const match=line.match(/Request completed method=POST url=\S+\/responses(?:\?\S*)? status=(\d{3})\b/);
 if(!match)return;
 const status=Number(match[1]);if(status<100||status>599)return;
 const delay=line.match(/"retry-after":\s*"(\d{1,7})"/i),seconds=delay?Number(delay[1]):undefined;
 return {http_status:status,...(seconds!==undefined&&seconds<=86400?{retry_after_seconds:seconds}:{})};
}

export function codexHttpNotice(status:CodexHttpStatus){
 const code=status.http_status;
 if(code<400)return;
 const message=code===401||code===403?`模型服务认证未通过（HTTP ${code}）。`:code===429?"模型服务请求达到限制（HTTP 429）。":code>=500?`模型服务暂时不可用（HTTP ${code}）。`:`模型服务未接受请求（HTTP ${code}）。`;
 return {...status,message,...(status.retry_after_seconds===undefined?{}:{retry_at:Date.now()+status.retry_after_seconds*1000})};
}
