import type {AgentModel} from "../agent-session-contract.ts";
import type {AgentPickerValue} from "./agent-launch-picker.tsx";

export type BotExecution={provider_id:string;surface:string;model_id:string;reasoning_effort?:string;service_tier?:string|null};
export const botExecutionChoice=(execution:BotExecution):AgentPickerValue=>({client:execution.provider_id,model:execution.model_id,...(execution.reasoning_effort?{reasoning_effort:execution.reasoning_effort}:{}),...(execution.service_tier!==undefined?{service_tier:execution.service_tier}:{})});
export const fixedBotExecution=(choice:AgentPickerValue,surface:string):BotExecution=>({provider_id:choice.client,surface,model_id:choice.model!,...(choice.reasoning_effort?{reasoning_effort:choice.reasoning_effort}:{}),...(choice.service_tier!==undefined?{service_tier:choice.service_tier}:{})});
export const botSurfaceChoice=(choice:AgentPickerValue,surface:string):AgentPickerValue=>surface==="tui"&&choice.client!=="codex"?{client:choice.client,model:choice.model}:choice;
export const botExecutionModels=(models:AgentModel[],client:string,surface:string)=>surface==="tui"&&client!=="codex"?models.map(model=>({...model,efforts:[],service_tiers:[]})):models;
