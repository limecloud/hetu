export const itemStatuses={planned:"计划中",working:"进行中",waiting:"等待中",needs_you:"需要你",done:"完成",canceled:"取消"} as const;
export type BotItemStatus=keyof typeof itemStatuses;
export const itemGroups={needs_you:"需要你",working:"进行中",waiting:"等待中",planned:"计划中",snoozed:"已延后",stale:"长期未更新",closed:"已关闭"} as const;
export type BotItemGroup=keyof typeof itemGroups;
export type BotItemRef={bot_id:string;item_id:string;revision:number;sha256:string};
export type {BotItemAsk,BotItemReplyTo,BotItemAskState} from "./bot-item-questions.ts";
export type BotItem={item_ref:BotItemRef;number:number;title:string;status:BotItemStatus;group:BotItemGroup;source:{client:string;session_id:string;thread_id?:string;bot_ref:unknown};chat_target?:{session_id:string;is_home:boolean;fallback:boolean}|null;wait?:string;question_gist?:string;snoozed_until?:number;last_event_id:number;others_last_event_id:number;last_activity_ms:number;created_ms:number;updated_ms:number;closed_ms?:number;links_total:number;description?:string;done_means?:string;question?:string;close_note?:string;links?:{kind:"url";ref:string}[];events_total?:number;[key:string]:unknown};
export type BotItemsList={bot_ref:{bot_id:string;revision:number;sha256:string};catalog_revision:number;items:BotItem[];groups:Partial<Record<BotItemGroup,number>>;total:number;next_offset:number|null;through_event_id:number;seen_event_id:number;now_ms:number};
