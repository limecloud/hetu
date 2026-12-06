const privateSettings = new Set(["computer", "computer_skill", "bots", "bot_items", "runtime_catalog", "runtime_models", "notification_test"]);

/** App的宿主提供Agent；私有桌面执行能力不进入App桥接。 */
export function assertMcpAppMethod(method: string, args: readonly unknown[] = []) {
  const request = args[0] as {action?: string; input?: {command?: {action?: string}}} | undefined;
  const privateAction = (action?: string) => ["hetu.sessions.request", "hetu.bots.request", "hetu.computer.request"].includes(action ?? "");
  if (["agentSession", "onAgentSession"].includes(method) || method === "settings" && privateSettings.has(String(args[0])) || method === "execution" && (privateAction(request?.action) || privateAction(request?.input?.command?.action)))
    throw new Error("此操作属于独立应用的 AI 工作区，请在当前宿主对话中继续。");
}
