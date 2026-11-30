export type AgentNativeHistoryInput={query?:string;cursor?:string;limit?:number};
export type AgentNativeHistoryEntry={native_ref:string;thread_id:string;client:"codex";title:string;preview:string;updated_at:string;state:string;model?:string;cwd?:string};
export type AgentNativeHistoryPage={entries:AgentNativeHistoryEntry[];next_cursor:string|null};
export type AgentNativeOrigin={provider:"codex";thread_id:string;native_ref:string;operation_key:string};
export function validNativeOrigin(value:unknown,threadId:unknown):value is AgentNativeOrigin{
 const row=value as AgentNativeOrigin;
 return !!row&&!Array.isArray(row)&&Object.keys(row).every(key=>["provider","thread_id","native_ref","operation_key"].includes(key))&&row.provider==="codex"&&typeof row.thread_id==="string"&&row.thread_id===threadId&&/^[a-zA-Z0-9-]{1,128}$/.test(row.thread_id)&&typeof row.native_ref==="string"&&/^[a-f0-9]{64}$/.test(row.native_ref)&&typeof row.operation_key==="string"&&!!row.operation_key&&row.operation_key.length<=160&&!/[\u0000-\u001f\u007f]/.test(row.operation_key);
}
