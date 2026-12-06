import React, { useEffect, useRef, useState } from "react";
import { IconButton } from "@hetu/workbench-ui";
import type { CodexAccountResetOutcome, CodexAccountResetResult, CodexAccountUsage, CodexUsageWindow } from "../shared/codex-account-usage.ts";

const notices = {
  offline: "请连接原 Codex 会话。",
  login: "请登录 Codex 后查看账号用量。",
  account_changed: "当前 Codex 登录或渠道与原会话不同。请检查原配置后重试。",
  api_key: "当前提供方未使用 ChatGPT 账号，无法读取账号用量。",
  unsupported: "当前 Codex 版本未提供账号用量。",
  failed: "暂时无法读取 Codex 用量。",
};

const usageDateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });
const resetNotices: Record<CodexAccountResetOutcome, string> = {
  reset: "Codex 用量已重置。",
  alreadyRedeemed: "原重置次数已兑换。",
  nothingToReset: "当前用量无需重置。",
  noCredit: "原重置次数已不可用。",
  unsupported: "当前 Codex 版本无法兑换重置次数。",
};

function windowLabel({ period, minutes }: CodexUsageWindow) {
  if (!minutes) return period === "primary" ? "主要用量" : "附加用量";
  if (minutes % 1440 === 0) return `${minutes / 1440} 天用量`;
  if (minutes % 60 === 0) return `${minutes / 60} 小时用量`;
  return `${minutes} 分钟用量`;
}

export function CodexAccountUsageDialog({ read, redeem, onClose }: {
  read(): Promise<CodexAccountUsage>;
  redeem(token: string): Promise<CodexAccountResetResult>;
  onClose(): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const readCurrent = useRef(read);
  readCurrent.current = read;
  const [revision, retry] = useState(0);
  const [result, setResult] = useState<CodexAccountUsage>();
  const [confirm, setConfirm] = useState(false);
  const [retryToken, setRetryToken] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [busy, setBusy] = useState(false);
  const sending = useRef(false);
  const cancel = useRef<HTMLButtonElement>(null);
  const close = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);
  useEffect(() => {
    let active = true;
    setResult(undefined);
    void readCurrent.current().then(
      value => { if (active) setResult(value); },
      () => { if (active) setResult({ state: "failed" }); },
    );
    return () => { active = false; };
  }, [revision]);
  useEffect(() => {
    if (confirm) cancel.current?.focus();
  }, [confirm]);
  const reset = result?.state === "ok" ? result.reset : undefined;
  const original = retryToken ?? (reset?.pending ? reset.token : undefined);
  const finishReset = async (token: string) => {
    if (sending.current) return;
    sending.current = true;
    setBusy(true);
    setConfirm(false);
    setNotice(undefined);
    close.current?.focus();
    try {
      const value = await redeem(token);
      if (value.state === "settled" || value.state === "changed") {
        setRetryToken(undefined);
        setNotice(value.state === "settled" ? resetNotices[value.outcome] : "原账号或可用次数已变化，正在刷新用量。");
        retry(version => version + 1);
      } else {
        setRetryToken(token);
        setNotice(value.state === "busy" ? "另一处正在处理此账号的额度重置。" : "原额度重置结果待核对。");
      }
    } catch {
      setRetryToken(token);
      setNotice("原额度重置结果待核对。");
    } finally {
      setBusy(false);
      sending.current = false;
    }
  };
  const resetButton = useRef<HTMLButtonElement>(null);
  const cancelReset = () => {
    setConfirm(false);
    requestAnimationFrame(() => resetButton.current?.focus());
  };

  return <dialog ref={dialog} className="agent-context-picker codex-account-usage" aria-label="Codex 用量"
    onCancel={event => { event.preventDefault(); if (confirm) cancelReset(); else onClose(); }}>
    <header><h2 ref={close} tabIndex={-1}>Codex 用量</h2><IconButton icon="close" label="关闭用量" onClick={onClose}/></header>
    <div className="agent-context-picker-body" aria-busy={!result}>
      {!result ? <p role="status">正在读取 Codex 用量…</p> : result.state === "ok" ? <>
        <p>此聊天使用的账号</p>
        <div className="codex-account-usage-windows">
          {result.plan && <strong>Codex {result.plan.replaceAll("_", " ")}</strong>}
          {result.windows.map(window => {
            const label = windowLabel(window);
            return <div key={window.period} className="codex-account-usage-window">
              <div><span>{label}</span><span>{Math.round(window.used)}% 已用</span></div>
              <progress max={100} value={window.used} aria-label={label}/>
              {window.resets_at && <time dateTime={new Date(window.resets_at).toISOString()}>
                {usageDateFormat.format(window.resets_at)} 重置
              </time>}
            </div>;
          })}
          {(result.reset_credits || original || confirm) && <div className="codex-account-reset-credits" role="group" aria-label="额度重置">
            {result.reset_credits && <>
            <p>可用重置次数 {result.reset_credits.available}</p>
            {result.reset_credits.expires_at !== undefined && <time dateTime={new Date(result.reset_credits.expires_at).toISOString()}>
              最近到期 {usageDateFormat.format(result.reset_credits.expires_at)}
            </time>}
            </>}
            {confirm && reset ? <div className="codex-account-reset-confirm">
              <p>使用此聊天账号的 1 次重置额度？</p>
              <div><button ref={cancel} type="button" onClick={cancelReset}>取消重置</button>
                <button className="primary" type="button" onClick={() => void finishReset(reset.token)}>确认重置</button></div>
            </div> : original ?
              <button type="button" disabled={busy} onClick={() => void finishReset(original)}>重试原重置</button> :
              reset && <button ref={resetButton} type="button" disabled={busy} onClick={() => setConfirm(true)}>重置用量</button>}
          </div>}
        </div>
      </> : <div className="codex-account-usage-status">
        <p role={result.state === "failed" ? "alert" : "status"}>{notices[result.state]}</p>
        {result.state === "failed" && <button type="button" onClick={() => retry(value => value + 1)}>重试</button>}
      </div>}
      {busy ? <p className="codex-account-reset-notice" role="status">正在核对额度重置…</p> :
        notice && <p className="codex-account-reset-notice" role="status">{notice}</p>}
    </div>
  </dialog>;
}
