import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  unwrap,
  type PluginBridge,
  type PluginPreferences,
  type ObjectResult,
  type Result,
  sameWork,
} from "@hetu/plugin-sdk";
declare global {
  interface Window {
    hetu: PluginBridge & {
      invoke(action: string, input: unknown): Promise<unknown>;
    };
  }
}
export function mountPlugin(options: {
  title: string;
  kind: string;
  initial: unknown;
  render: (content: any) => React.ReactNode;
  add: (content: any, label: string) => unknown;
  arrange?: boolean;
}) {
  function View() {
    const [objects, setObjects] = useState<any[]>(),
      [record, setRecord] = useState<ObjectResult>(),
      [label, setLabel] = useState(""),
      [message, setMessage] = useState(""),
      [busy, setBusy] = useState(false);
    const [catalogError, setCatalogError] = useState(""),
      [catalogLoading, setCatalogLoading] = useState(true);
    const [recoveryState, setRecoveryState] = useState<"loading" | "ready" | "failed" | "incompatible">("loading");
    type Pending = {
      type: "save" | "invoke";
      input: Record<string, unknown>;
      package_sha256: string;
    };
    const fixed = useRef<{pending: Pending; stored: boolean}>();
    const executing = useRef(false);
    const catalogRead = useRef(0);
    const [recoverable, setRecoverable] = useState(false);
    useEffect(() => {
      let active = true;
      let receivedUpdate = false;
      const applyTheme = (preferences: PluginPreferences) => {
        if (preferences.theme === "light" || preferences.theme === "dark")
          document.documentElement.dataset.effectiveAppearance = preferences.theme;
      };
      const unsubscribe = window.hetu.onPreferences?.(preferences => {
        receivedUpdate = true;
        applyTheme(preferences);
      });
      void window.hetu.host?.("preferences", {}).then(value => {
        if (active && !receivedUpdate) applyTheme(value as PluginPreferences);
      }).catch(() => {
        // 旧宿主未提供外观时使用共享样式的系统主题。
      });
      return () => { active = false; unsubscribe?.(); };
    }, []);
    async function list(preferred = record?.object.object_id, saved?: ObjectResult) {
      const read = ++catalogRead.current;
      setCatalogLoading(true);
      setCatalogError("");
      try {
        const context = await window.hetu.context();
        const result = unwrap<{objects: any[]}>(
          await window.hetu.request("hetu.extensions.objects.list", {
            work_ref: context.work_ref,
            kind: options.kind,
          }),
        );
        const id = preferred ?? result.objects[0]?.object_id;
        const next = saved ?? (id ? unwrap<ObjectResult>(
          await window.hetu.request("hetu.extensions.objects.get", {
            work_ref: context.work_ref, object_id: id,
          }),
        ) : undefined);
        if (read !== catalogRead.current) return;
        setObjects(result.objects);
        setRecord(next);
      } catch (error) {
        if (read === catalogRead.current) setCatalogError((error as Error).message);
      } finally {
        if (read === catalogRead.current) setCatalogLoading(false);
      }
    }
    async function readRecovery(notice = "") {
      setRecoveryState("loading");
      try {
        const context = await window.hetu.context(),
          saved = (await window.hetu.buffer()) as Pending | null;
        fixed.current = undefined;
        setRecoverable(false);
        if (saved) {
          if (
            saved.package_sha256 !== context.package_sha256 ||
            !sameWork(saved.input?.work_ref, context.work_ref)
          ) {
            setRecoveryState("incompatible");
            setMessage(notice + "已保留原操作，请用对应的作品和插件版本恢复。");
            return;
          }
          fixed.current = {pending: saved, stored: true};
          setRecoverable(true);
          setMessage(notice
            ? notice + " 还有待确认的原操作。"
            : "发现尚未确认的原操作，可查询并恢复。");
        } else {
          setMessage(notice);
        }
        setRecoveryState("ready");
      } catch (error) {
        fixed.current = undefined;
        setRecoverable(false);
        setRecoveryState("failed");
        setMessage(notice + (error as Error).message);
      }
    }
    useEffect(() => {
      void readRecovery();
      void list();
    }, []);
    async function execute(prepare?: () => Promise<Pending>) {
      if (executing.current) return;
      executing.current = true;
      setBusy(true);
      try {
        if (prepare && fixed.current) return;
        const attempt = prepare ? {pending: await prepare(), stored: false} : fixed.current;
        if (!attempt) return;
        const {pending, stored} = attempt;
        fixed.current = attempt;
        setRecoverable(true);
        const staged = await window.hetu.buffer(pending, stored ? pending : null);
        if (staged === false && !stored) {
          await readRecovery("另一入口先登记了操作，当前输入已保留。");
          void list();
          return;
        }
        attempt.stored = staged !== false;
        if (prepare && pending.type === "save") setLabel("");
        const receipt = await window.hetu.request<ObjectResult>(
          "hetu.extensions.operations.get",
          {
            work_ref: pending.input.work_ref,
            operation_key: pending.input.operation_key,
          },
        );
        let result: ObjectResult;
        if (receipt.status === "succeeded") result = unwrap(receipt);
        else {
          if (receipt.error?.code !== "not_found")
            throw new Error(receipt.error?.message ?? "原操作暂时无法查询。");
          if (staged === false) {
            await readRecovery("原恢复记录已变化，已重新读取。");
            void list();
            return;
          }
          const written =
            pending.type === "save"
              ? await window.hetu.request<ObjectResult>("hetu.extensions.objects.save", pending.input)
              : await window.hetu.invoke(
                  "arrange",
                  Object.fromEntries(Object.entries(pending.input).filter(([key]) => key !== "work_ref")),
                ) as Result<ObjectResult>;
          if (pending.type === "invoke" && written.error?.code === "revision_conflict") {
            await window.hetu.buffer(null, pending);
            await readRecovery("关系图已更新。请查看当前修订后重新排列。");
            void list(pending.input.object_id as string);
            return;
          }
          result = unwrap(written);
        }
        ++catalogRead.current;
        setCatalogLoading(false);
        setRecord(result);
        await window.hetu.buffer(null, pending);
        await readRecovery(
          pending.type === "save"
            ? "已保存修订 " + result.object.revision
            : "已重新排列并保存。",
        );
        void list(result.object.object_id, result);
      } catch (e) {
        const detail = (e as Error).message;
        setMessage(fixed.current ? detail + " 可查询并恢复原操作。" : detail);
      } finally {
        executing.current = false;
        setBusy(false);
      }
    }
    const canStart = !busy && !catalogLoading && !catalogError && recoveryState === "ready" && !recoverable;
    async function save(content: unknown) {
      if (!canStart || fixed.current) return;
      return execute(async () => {
        const context = await window.hetu.context();
        return {
          type: "save",
          package_sha256: context.package_sha256,
          input: {
            work_ref: context.work_ref,
            ...(record ? { object_id: record.object.object_id } : {}),
            kind: options.kind,
            schema_version: "1",
            title: record?.object.title ?? options.title,
            content,
            expected_revision: record?.object.revision ?? 0,
            expected_sha256: record?.sha256 ?? "",
            operation_key: crypto.randomUUID(),
          },
        };
      });
    }
    return (
      <div
        style={{
          font: "14px/1.6 -apple-system, BlinkMacSystemFont, Segoe UI, sans-serif",
          padding: 28,
          color: "var(--ink)",
          background: "var(--page)",
          minHeight: "100vh",
          boxSizing: "border-box",
        }}
      >
        <style>
          {
            "*{box-sizing:border-box}body{margin:0}h2{font-size:20px}h3{font-size:14px}small{font-size:12px}button,input,select{font:inherit;padding:7px 12px;border:.5px solid var(--line);border-radius:6px;background:transparent;color:inherit}button{cursor:pointer}button:hover{background:var(--hover)}button:disabled{opacity:.5}button:focus-visible,input:focus-visible{outline:2px solid var(--focus);outline-offset:2px}"
          }
        </style>
        <header
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: 16,
          }}
        >
          <div>
            <h2 style={{ margin: 0, fontWeight: 550 }}>{options.title}</h2>
          </div>
          {record && (
            <span style={{ color: "var(--muted)" }}>
              修订 {record.object.revision}
            </span>
          )}
        </header>
        {message && <p role="status">{message}</p>}
        {catalogError && <p role="alert">成果目录暂时无法读取。{catalogError}</p>}
        {recoveryState === "failed" && (
          <button disabled={busy} onClick={() => void readRecovery()}>重试读取原操作</button>
        )}
        {recoverable && (
          <div>
            <button
              disabled={busy}
              onClick={() => void execute()}
            >
              查询并恢复原操作
            </button>
          </div>
        )}

        <div
          style={{
            display: "flex",
            gap: 8,
            margin: "20px 0",
            flexWrap: "wrap",
          }}
        >
          {objects && objects.length > 1 && (
            <select
              aria-label="选择成果"
              value={record?.object.object_id}
              disabled={busy || catalogLoading}
              onChange={(e) => void list(e.currentTarget.value)}
            >
              {objects.map((o) => (
                <option key={o.object_id} value={o.object_id}>
                  {o.title}
                </option>
              ))}
            </select>
          )}
          <input
            aria-label="新增条目"
            disabled={busy}
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder={
              options.kind === "relationships" ? "人物名称" : "事件标题"
            }
          />
          <button
            disabled={!canStart || !label.trim()}
            onClick={() =>
              void save(
                options.add(
                  record?.object.content ?? options.initial,
                  label.trim(),
                ),
              )
            }
          >
            添加并保存
          </button>
          {!record && (
            <button
              disabled={!canStart}
              onClick={() => void save(options.initial)}
            >
              创建空白成果
            </button>
          )}
          {options.arrange && record && (
            <button
              disabled={!canStart}
              onClick={() => void execute(async () => {
                const context = await window.hetu.context();
                return {
                  type: "invoke",
                  package_sha256: context.package_sha256,
                  input: {
                    work_ref: context.work_ref,
                    object_id: record.object.object_id,
                    baseline: {revision: record.object.revision, sha256: record.sha256},
                    operation_key: crypto.randomUUID(),
                  },
                };
              })}
            >
              自动排列
            </button>
          )}
          <button
            disabled={busy || catalogLoading}
            onClick={() => void list()}
          >
            重新读取
          </button>
        </div>
        {record ? (
          options.render(record.object.content)
        ) : objects && !catalogError && !catalogLoading ? (
          <p style={{ padding: "60px 0", color: "var(--muted)" }}>
            还没有成果。可让 AI 准备，或创建空白成果。
          </p>
        ) : null}
      </div>
    );
  }
  createRoot(document.getElementById("root")!).render(<View />);
}
