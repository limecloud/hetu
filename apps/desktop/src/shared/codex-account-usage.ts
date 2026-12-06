export type CodexAccountUsage =
  | { state: "ok"; plan?: string; windows: CodexUsageWindow[]; reset_credits?: { available: number; expires_at?: number }; reset?: CodexAccountResetOffer }
  | { state: "offline" | "login" | "account_changed" | "api_key" | "unsupported" | "failed" };

export type CodexUsageWindow = {
  period: "primary" | "secondary";
  used: number;
  minutes?: number;
  resets_at?: number;
};

export type CodexAccountUsageInput = { generation: number; thread_id: string };
export type CodexAccountResetOffer = { token: string; pending: boolean };
export type CodexAccountResetInput = CodexAccountUsageInput & { token: string };
export type CodexAccountResetOutcome = "reset" | "alreadyRedeemed" | "nothingToReset" | "noCredit" | "unsupported";
export type CodexAccountResetResult = { state: "settled"; outcome: CodexAccountResetOutcome }
  | { state: "changed" | "pending" | "busy" | "failed" };

export function usageObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

export function usageUnixMillis(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8_640_000_000_000
    ? value * 1000 : undefined;
}

function projectResetCredits(value: unknown) {
  const raw = usageObject(value);
  const available = raw?.availableCount;
  if (typeof available !== "number" || !Number.isSafeInteger(available) || available < 0) return;
  let expires_at: number | undefined;
  if (available > 0 && Array.isArray(raw?.credits)) {
    for (const row of raw.credits) {
      const credit = usageObject(row);
      if (credit?.status !== "available") continue;
      const expires = usageUnixMillis(credit.expiresAt);
      if (expires !== undefined && (expires_at === undefined || expires < expires_at)) expires_at = expires;
    }
  }
  return { available, ...(expires_at !== undefined ? { expires_at } : {}) };
}

export function projectCodexAccountUsage(value: unknown): CodexAccountUsage {
  const payload = usageObject(value);
  const limits = usageObject(payload?.rateLimits);
  const reset_credits = projectResetCredits(payload?.rateLimitResetCredits);
  const windows: CodexUsageWindow[] = [];
  for (const period of ["primary", "secondary"] as const) {
    const raw = usageObject(limits?.[period]);
    if (!raw || typeof raw.usedPercent !== "number" || !Number.isFinite(raw.usedPercent)) continue;
    const minutes = raw.windowDurationMins;
    const resets_at = usageUnixMillis(raw.resetsAt);
    windows.push({
      period, used: Math.max(0, Math.min(100, raw.usedPercent)),
      ...(typeof minutes === "number" && Number.isSafeInteger(minutes) && minutes > 0 ? { minutes } : {}),
      ...(resets_at !== undefined ? { resets_at } : {}),
    });
  }
  // Only protocol plan identifiers are exposed, never account or credential fields.
  const plan = typeof limits?.planType === "string" && /^[a-z][a-z0-9_]{0,31}$/.test(limits.planType)
    ? limits.planType : undefined;
  return windows.length || reset_credits
    ? { state: "ok", plan, windows, ...(reset_credits ? { reset_credits } : {}) }
    : { state: "failed" };
}
