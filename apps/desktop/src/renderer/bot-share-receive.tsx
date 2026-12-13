import React, { useEffect, useState } from "react";
import type { AgentEngine, AgentModel } from "../agent-session-contract.ts";
import type { BotShareReview } from "../shared/bot-share.ts";
import { AgentLaunchPicker, type AgentPickerValue } from "./agent-launch-picker.tsx";
import { fixedBotExecution } from "./bot-execution-choice.ts";
import { desktop } from "./bridge.ts";

export function BotShareReceive({ engines, onBack, onCreated }: {
  engines: AgentEngine[];
  onBack(): void;
  onCreated(botId: string): Promise<void>;
}) {
  const [link, setLink] = useState("");
  const [review, setReview] = useState<BotShareReview>();
  const [name, setName] = useState("");
  const [choice, setChoice] = useState<AgentPickerValue>({ client: "codex" });
  const [models, setModels] = useState<AgentModel[]>([]);
  const [surface, setSurface] = useState<"gui" | "tui">("gui");
  const [tools, setTools] = useState<string[]>([]);
  const [busy, setBusy] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const available = engines.filter(engine => engine.available && engine.id !== "shell");
  const selected = available.find(engine => engine.id === choice.client);

  async function run(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try {
      await action();
    } catch (fault) {
      setError((fault as Error).message);
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => {
    void run(async () => {
      const status = await desktop.settings("bots", { method: "share_receive_status" });
      setPending(status.pending);
    });
  }, []);
  useEffect(() => {
    if (!review || !selected) return;
    let active = true;
    setModels([]);
    void desktop.settings("runtime_models", { client: selected.id }).then((items: AgentModel[]) => {
      if (active) setModels(items);
    }).catch(() => {});
    return () => { active = false; };
  }, [review, selected?.id]);
  const read = () => run(async () => {
    const value: BotShareReview = await desktop.settings("bots", { method: "share_receive_review", link: link.trim() });
    const preferred = available.find(engine => engine.id === value.payload.identity[2]) ?? available[0];
    setChoice({ client: preferred?.id ?? "codex" });
    setSurface(preferred?.chat === false ? "tui" : "gui");
    setName(value.payload.identity[0]);
    setTools([]);
    setReview(value);
  });
  const settle = async (value: { pending: boolean; result?: { bot_ref: { bot_id: string }; operation_key: string } }) => {
    setPending(value.pending);
    if (value.result) {
      await desktop.settings("bots", { method: "share_receive_acknowledge", operation_key: value.result.operation_key });
      setPending(false);
      await onCreated(value.result.bot_ref.bot_id);
    }
  };
  const create = () => run(async () => {
    try {
      await settle(await desktop.settings("bots", {
        method: "share_receive_create", link: link.trim(), source: review!.source, name: name.trim(),
        execution: fixedBotExecution(choice, surface), tools
      }));
    } catch (fault) {
      const status = await desktop.settings("bots", { method: "share_receive_status" }).catch(() => null);
      if (status) setPending(status.pending);
      throw fault;
    }
  });
  const recover = (continueOriginal: boolean) => run(async () => {
    const value = await desktop.settings("bots", { method: "share_receive_recover", continue_original: continueOriginal });
    await settle(value);
  });
  return <section className="bot-share-preview" aria-label="接收 Bot 分享" aria-busy={busy}>
    <header><button type="button" disabled={busy} onClick={onBack}>返回 Bots</button><h4>从链接创建 Bot</h4></header>
    {error && <p role="alert">{error}</p>}
    {pending ? <div>
      <p>上一次接收操作待核对。</p>
      <button type="button" disabled={busy} onClick={() => void recover(false)}>查询原接收</button>
      <button type="button" disabled={busy} onClick={() => void recover(true)}>继续原接收</button>
    </div> : !review ? <form className="bot-field-editor" onSubmit={event => { event.preventDefault(); void read(); }}>
      <label>Bot 分享链接<input type="url" value={link} onChange={event => setLink(event.target.value)} autoFocus required/></label>
      <footer><button className="primary" type="submit" disabled={busy || !link.trim()}>查看分享</button></footer>
    </form> : <>
      <p>{review.payload.identity[1]}</p>
      {review.payload.parts.filter(part => part.kind !== "identity" && part.documents.some(file => file.content)).map((part, index) =>
        <details key={index}>
          <summary>{part.title}</summary>
          {part.documents.map(file => <article key={file.path}><strong>{file.path}</strong><pre>{file.content}</pre></article>)}
          {part.kind === "tools" && part.documents.map(file => <label key={file.path}>
            <input type="checkbox" checked={tools.includes(file.path)} disabled={busy || choice.client !== "codex"}
              onChange={event => setTools(current => event.target.checked ? [...current, file.path] : current.filter(item => item !== file.path))}/>
            接入 {file.path}
          </label>)}
        </details>)}
      <form className="bot-field-editor" onSubmit={event => { event.preventDefault(); if (selected && choice.model && name.trim()) void create(); }}>
        <label>Bot 名称<input value={name} onChange={event => setName(event.target.value)} maxLength={100} required/></label>
        <AgentLaunchPicker value={choice} engines={available} models={models} showEngine label="智能体" allowDefault={false} disabled={busy}
          onChange={value => {
            const engine = available.find(row => row.id === value.client);
            if (value.client !== "codex") setTools([]);
            setChoice(value);
            if (engine?.chat === false) setSurface("tui");
            else if (engine?.terminal === false) setSurface("gui");
          }}/>
        <label>运行方式<select value={surface} onChange={event => setSurface(event.target.value === "gui" ? "gui" : "tui")} disabled={busy || !selected?.chat}>
          <option value="gui" disabled={!selected?.chat}>聊天</option><option value="tui" disabled={selected?.terminal===false}>终端</option>
        </select></label>
        <p>导入的自动化初始停用。接入工具后，请在本机完成登录。</p>
        <footer>
          <button type="button" disabled={busy} onClick={() => setReview(undefined)}>更换链接</button>
          <button type="submit" className="primary" disabled={busy || !name.trim() || !choice.model || !selected}>创建 Bot</button>
        </footer>
      </form>
    </>}
  </section>;
}
