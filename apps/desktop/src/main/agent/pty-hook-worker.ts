import { runPtyHook } from "./pty-native-hooks.ts";

void Promise.resolve(runPtyHook()).catch(() => { process.exitCode = 1; });
