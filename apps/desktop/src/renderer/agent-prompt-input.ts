import type {AgentSkillRef} from "../shared/agent-skills.ts";
import type {PromptChange} from "./prompt-markdown.ts";

/** GUI与Bot只依赖输入能力，不把富文本编辑器伪装成textarea。 */
export type AgentPromptInput={
 readonly element:HTMLElement;
 text():string;
 skills():AgentSkillRef[];
 selection():{from:number;to:number};
 focus(options?:FocusOptions):void;
 select(from:number,to?:number):void;
 replace(text:string,skills?:readonly AgentSkillRef[]):void;
 insertText(text:string|null,changes?:readonly PromptChange[]):boolean;
 insertSkill(skill:AgentSkillRef,from:number,to:number):boolean;
 atVisualEdge(edge:"start"|"end"):boolean;
};
