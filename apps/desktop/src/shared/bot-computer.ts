export type BotComputerInfo={
 bot_ref:{bot_id:string;revision:number;sha256:string};
 host:{name:string;platform:string;account:string};
 home_path:string;
 chat:{status:"no-chat"|"missing-record"|"ready";session_id?:string;provider_id?:string;surface?:string;cwd?:string};
 read_only:true;
};
