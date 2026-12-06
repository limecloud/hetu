import { serveCrewMcp } from "./crew-mcp-stdio.ts";

void Promise.resolve().then(() => serveCrewMcp(JSON.parse(process.argv[2]))).catch(() => { process.exitCode = 1; });
