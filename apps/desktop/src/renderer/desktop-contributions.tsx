import {EffectScope} from "../../../../packages/plugin-host/src/registry.ts";
import {verifyBaselineSurfaces} from "../../../../packages/plugin-sdk/src/baseline.ts";
import {AgentSession} from "./agent-session.tsx";
import {surfaces, type SurfaceContribution} from "./contributions.tsx";

const scope = new EffectScope();
const agent: SurfaceContribution = {id: "work.agent", title: "Agent 协作", kinds: ["novel", "drama", "video"], component: AgentSession};
surfaces.register("org.hetu.desktop", agent.id, agent, scope);
verifyBaselineSurfaces(surfaces.list().map(item => ({id: item.id, kinds: item.value.kinds})), "desktop");
