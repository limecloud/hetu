import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { projectCodexAccountUsage, usageObject, usageUnixMillis,
  type CodexAccountResetOutcome, type CodexAccountResetResult, type CodexAccountUsage } from "../../shared/codex-account-usage.ts";
import { CodexRpcError, type CodexRpc } from "./codex-rpc.ts";
import { withLocalStoreLock } from "./attachment-store-lock.ts";
import { atomicJson } from "./session-storage.ts";

export type CodexResetScope = { key: string; accountId?: string };
type UsageConnection = { rpc: CodexRpc; check(): void; verify(): Promise<CodexResetScope | undefined> };
type Attempt = { token: string; key: string; credit: string; outcome?: CodexAccountResetOutcome };
const outcomes = new Set(["reset", "alreadyRedeemed", "nothingToReset", "noCredit", "unsupported"]);
const tokenPattern = /^[0-9a-f]{64}$/;
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const validCredit = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;

function offer(scope: CodexResetScope, value: unknown) {
  const usage = usageObject(value);
  if (scope.accountId && typeof usage?.accountId === "string" && usage.accountId !== scope.accountId) return;
  const credits = usageObject(usage?.rateLimitResetCredits);
  if (typeof credits?.availableCount !== "number" || !Number.isSafeInteger(credits.availableCount)
    || credits.availableCount < 1 || !Array.isArray(credits.credits)) return;
  const now = Date.now();
  let next: { credit: string; expires: number } | undefined;
  for (const row of credits.credits) {
    const item = usageObject(row);
    if (item?.status !== "available" || item.resetType !== "codexRateLimits" || !validCredit(item.id)) continue;
    const expires = item.expiresAt == null ? Infinity : usageUnixMillis(item.expiresAt);
    if (expires === undefined || expires <= now) continue;
    if (!next || expires < next.expires || (expires === next.expires && item.id < next.credit))
      next = { credit: item.id, expires };
  }
  if (!next) return;
  const token = createHash("sha256").update(JSON.stringify([scope.key, next.credit])).digest("hex");
  return { token, credit: next.credit };
}

function requestKey(token: string) {
  const key = createHash("sha256").update("codex-reset:" + token).digest("hex");
  return `${key.slice(0, 8)}-${key.slice(8, 12)}-8${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
}

export class CodexAccountReset {
  private readonly directory: string;

  constructor(directory: string) {
    this.directory = directory;
  }

  #file(scope: string) { return path.join(this.directory, "codex-reset-" + scope + ".json"); }

  async #attempt(scope: string): Promise<Attempt | undefined> {
    const bytes = await readFile(this.#file(scope), "utf8").catch(error => {
      if (error.code === "ENOENT") return;
      throw error;
    });
    if (bytes === undefined) return;
    const saved = usageObject(JSON.parse(bytes));
    if (typeof saved?.token !== "string" || !tokenPattern.test(saved.token)
      || typeof saved.key !== "string" || !uuidPattern.test(saved.key) || !validCredit(saved.credit)
      || (saved.outcome !== undefined && (typeof saved.outcome !== "string" || !outcomes.has(saved.outcome))))
      throw Error("原 Codex 额度重置记录无法核对。");
    return saved as Attempt;
  }

  async read(raw: unknown, scope: CodexResetScope | undefined, usage: CodexAccountUsage = projectCodexAccountUsage(raw)):
    Promise<CodexAccountUsage> {
    if (!scope) return usage;
    const previous = await this.#attempt(scope.key);
    const pending = previous && !previous.outcome;
    if (pending) return { ...(usage.state === "ok" ? usage : { state: "ok", windows: [] }),
      reset: { token: previous.token, pending: true } };
    if (usage.state !== "ok") return usage;
    const current = offer(scope, raw);
    return current && current.token !== previous?.token
      ? { ...usage, reset: { token: current.token, pending: false } } : usage;
  }

  async redeem(connection: UsageConnection, scope: CodexResetScope | undefined, token: string): Promise<CodexAccountResetResult> {
    if (!scope || typeof token !== "string" || !tokenPattern.test(token)) return { state: "changed" };
    const { rpc, check, verify } = connection;
    return withLocalStoreLock<CodexAccountResetResult>(path.join(this.directory, "codex-reset-lock.sqlite"), async () => {
      const previous = await this.#attempt(scope.key);
      if (previous?.token === token && previous.outcome) return { state: "settled", outcome: previous.outcome };
      if (previous && !previous.outcome && previous.token !== token) return { state: "changed" };
      let attempt = previous?.token === token ? previous : undefined;
      const fresh = !attempt;
      if (!attempt) {
        const current = offer(scope, await rpc.request("account/rateLimits/read", {}));
        if (current?.token !== token) return { state: "changed" };
        attempt = { ...current, key: requestKey(token) };
      }
      if ((await verify())?.key !== scope.key) return { state: "changed" };
      check();
      if (fresh) await atomicJson(this.#file(scope.key), attempt, true);
      check();
      let outcome: unknown;
      try {
        const result = await rpc.request("account/rateLimitResetCredit/consume", {
          creditId: attempt.credit, idempotencyKey: attempt.key,
        });
        outcome = usageObject(result)?.outcome;
      } catch (error) {
        if (fresh && error instanceof CodexRpcError && error.code === -32601) outcome = "unsupported";
      }
      if (typeof outcome !== "string" || !outcomes.has(outcome)) return { state: "pending" };
      await atomicJson(this.#file(scope.key), { ...attempt, outcome }, true);
      return { state: "settled", outcome: outcome as CodexAccountResetOutcome };
    }).catch(error => {
      if ((error as { errcode?: number }).errcode === 5) return { state: "busy" };
      throw error;
    });
  }
}
