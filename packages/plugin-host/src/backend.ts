import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import path from "node:path";
import { realpathSync } from "node:fs";
import Ajv from "ajv";
import { createHash } from "node:crypto";
import {
  dataActions,
  dataWriteActions,
  dataCacheActions,
  sameWork,
  type PluginBridge,
  type WorkRef,
} from "@hetu/plugin-sdk";
import type { PluginPackage } from "./package.ts";
import { PluginInvocationRejected } from "./rejection.ts";

// 与 Core 的 RFC 8785 摘要一致，普通 JS 对象会将数字键按数值重新排序。
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(canonicalJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return "{" + Object.keys(object).sort().map(key =>
      JSON.stringify(key) + ":" + canonicalJson(object[key])).join(",") + "}";
  }
  return JSON.stringify(value);
}

export class BackendSupervisor {
  #effect: "read" | "managed_write" | undefined;
  #operationKey: string | undefined;
  #invocationSha: string | undefined;
  #candidateInvocation: {action: string; arguments_sha256: string} | undefined;
  #prepareWorkChange = false;
  #candidateSave = false;
  #assetRevisions = new Map<string, number>();
  #callbacks = 0;
  #child: ChildProcessWithoutNullStreams;
  #buffer = "";
  #next = 0;
  #closed = false;
  #exited: Promise<void>;
  #disposal?: Promise<void>;
  #pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  readonly #pkg: PluginPackage;
  readonly #work: WorkRef;
  readonly #coreActions: Map<string, string>;
  readonly #request: PluginBridge["request"];
  constructor(options: {
    node: string;
    bootstrap: string;
    snapshot: string;
    pkg: PluginPackage;
    work_ref: WorkRef;
    request: PluginBridge["request"];
    electron?: boolean;
    core_actions?: {name:string;effect:string}[];
  }) {
    this.#coreActions = new Map(options.core_actions?.map(a => [a.name, a.effect]));
    this.#pkg = options.pkg;
    this.#work = options.work_ref;
    this.#request = options.request;
    if (!options.pkg.manifest.runtime) throw new Error("此插件没有Node后端。");
    const snapshotInput = path.resolve(options.snapshot),
      bootstrapInput = path.resolve(options.bootstrap),
      snapshot = realpathSync(snapshotInput),
      bootstrap = realpathSync(bootstrapInput),
      readScopes = [...new Set([snapshotInput, bootstrapInput, snapshot, bootstrap])];
    const permissionFlag = options.electron ? undefined : nodePermissionFlag(options.node);
    const sandboxArgs = options.electron ? [] : [
      ...(permissionFlag ? [permissionFlag] : []),
      "--max-old-space-size=128",
      "--no-addons",
      "--disable-proto=throw",
      "--preserve-symlinks",
      ...readScopes.map(scope => "--allow-fs-read=" + scope),
    ];
    this.#child = spawn(
      options.node,
      [
        ...sandboxArgs,
        bootstrapInput,
        path.join(snapshotInput, options.pkg.manifest.runtime.entry),
      ],
      {
        stdio: "pipe",
        windowsHide: true,
        shell: false,
        env: {
          PATH: process.env.PATH,
          ...(options.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
        },
      },
    );
    this.#exited = new Promise(resolve => this.#child.once("close", () => resolve()));
    this.#child.stdout.setEncoding("utf8");
    this.#child.stdout.on("data", (text: string) => {
      this.#buffer += text;
      let index;
      while ((index = this.#buffer.indexOf("\n")) >= 0) {
        const line = this.#buffer.slice(0, index);
        this.#buffer = this.#buffer.slice(index + 1);
        if (Buffer.byteLength(line) > 1024 * 1024) {
          this.close();
          return;
        }
        try {
          void this.message(JSON.parse(line)).catch(() => this.close());
        } catch {
          this.close();
          return;
        }
      }
      if (Buffer.byteLength(this.#buffer) > 1024 * 1024) this.close();
    });
    this.#child.stderr.on("data", () => {});
    this.#child.on("error", () => this.close());
    // close在stdout/stderr排空后发生，exit可能早于最后一份响应。
    this.#child.on("close", () => this.close());
    this.#child.stdin.on("error", () => this.close());
  }
  async message(message: any) {
    if (message.jsonrpc !== "2.0") throw new Error("插件协议无效。");
    if (message.method === "core/request") {
      const params = message.params;
      if (
        typeof message.id !== "string" ||
        typeof params?.action !== "string" || !params.action.startsWith("hetu.")
      )
        throw new Error("插件核心请求格式无效。");
      if (
        params.input?.work_ref &&
        !sameWork(params.input.work_ref, this.#work)
      )
        throw new Error("插件请求了其他作品。");
      if (++this.#callbacks > 256) throw new Error("插件调用超过单次预算。");
      const coreEffect = this.#coreActions.get(params.action);
      if (!dataActions.includes(params.action) && coreEffect === undefined) throw new Error("当前核心没有此动作，请重新发现。");
      if (coreEffect && coreEffect !== "read" && (this.#effect !== "managed_write" || params.input?.operation_key !== this.#operationKey))
        throw new Error("核心写入需要写动作及固定原操作键。");
      if (dataCacheActions.includes(params.action) && this.#effect !== "managed_write")
        throw new Error("只读插件动作不能重建派生缓存。");
      if (
        dataWriteActions.includes(params.action) &&
        (this.#effect !== "managed_write" ||
          params.input?.operation_key !== this.#operationKey)
      )
        throw new Error("插件动作不能扩大写入权限或更换原操作键。");
      const saveCandidate = this.#prepareWorkChange && params.action === "hetu.extensions.objects.save";
      if (this.#prepareWorkChange && !saveCandidate
        && ((coreEffect !== undefined && coreEffect !== "read")
          || dataWriteActions.includes(params.action) || dataCacheActions.includes(params.action)))
        throw new Error("候选准备只允许读取和保存一个专业对象候选。");
      if (saveCandidate && this.#candidateSave)
        throw new Error("一次专业动作只能保存一个候选。");
      const action = saveCandidate ? "hetu.extensions.work_change_candidates.save" : params.action;
      if (saveCandidate) this.#candidateSave = true;
      const result = await this.#request(action, {
        ...params.input,
        ...(params.action.startsWith("hetu.extensions.") ? {work_ref:this.#work} : {}),
        ...(saveCandidate ? {
          observed_asset_revisions: Object.fromEntries(this.#assetRevisions),
          candidate_invocation: this.#candidateInvocation,
        } : {}),
        ...((params.action === "hetu.extensions.objects.save" ||
          params.action === "hetu.extensions.operations.get" && params.input?.operation_key === this.#operationKey) && this.#invocationSha
          ? { invocation_sha256: this.#invocationSha } : {}),
      });
      if (this.#prepareWorkChange && params.action === "hetu.extensions.sources.inspect") {
        const reply = result as any;
        const source = reply?.data?.source_ref;
        const revision = reply?.data?.resource?.current_revision;
        if (reply?.status === "succeeded" && source?.kind === "asset" && Number.isSafeInteger(revision)) {
          const observed = this.#assetRevisions.get(source.asset_id);
          // 素材修订单调推进，后续读取及回包顺序都不能覆盖较早的校验依据。
          if (observed === undefined || revision < observed) {
            this.#assetRevisions.set(source.asset_id, revision);
          }
        }
      }
      this.send({ jsonrpc: "2.0", id: message.id, result });
      return;
    }
    if (typeof message.id !== "number") throw new Error("插件响应无效。");
    const pending = this.#pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.#pending.delete(message.id);
    message.error
      ? pending.reject(
          new Error(
            message.error.message +
              " " +
              (message.error.data?.runtime_code ?? ""),
          ),
        )
      : pending.resolve(message.result);
  }
  send(message: unknown) {
    const line = JSON.stringify(message) + "\n";
    if (Buffer.byteLength(line) > 1024 * 1024)
      throw new Error("插件消息超过预算。");
    this.#child.stdin.write(line);
  }
  rpc(method: string, params: unknown) {
    if (this.#closed)
      return Promise.reject(new Error("插件已停止；写入请沿原键查询。"));
    return new Promise((resolve, reject) => {
      const id = ++this.#next;
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error("插件超时；写入结果须沿原键查询。"));
        this.close();
      }, 30000);
      this.#pending.set(id, { resolve, reject, timer });
      try {
        this.send({ jsonrpc: "2.0", id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(error);
      }
    });
  }
  initialize() {
    return this.rpc("initialize", {
      work_ref: this.#work,
      plugin_id: this.#pkg.manifest.id,
      package_sha256: this.#pkg.sha256,
      host_api: "1",
    });
  }
  invoke(action: string, input: unknown, prepareWorkChange = false) {
    const declaration = this.#pkg.manifest.contributions.actions.find(
      (a) => a.id === action,
    );
    if (!declaration) throw new PluginInvocationRejected("插件动作未声明。");
    const validate = new Ajv({ strict: false }).compile(
      declaration.input_schema,
    );
    if (!validate(input)) {
      const issue = validate.errors?.[0];
      let detail = "";
      if (issue?.keyword === "required") {
        const missing = issue.params.missingProperty;
        if (typeof missing === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(missing)) {
          const location = `${issue.instancePath}/${missing}`;
          const field = issue.instancePath && location.length <= 160 && /^\/[a-zA-Z0-9_/-]*$/.test(location)
            ? location : missing;
          detail = `缺少必填字段 ${field}。`;
        }
      } else if (issue?.keyword === "type") {
        const expected = issue.params.type;
        const location = issue.instancePath || "/";
        if (typeof expected === "string" && /^(object|array|string|number|integer|boolean|null)$/.test(expected)
            && location.length <= 160 && /^\/[a-zA-Z0-9_/-]*$/.test(location))
          detail = `输入位置 ${location} 应为 ${expected}。`;
      }
      throw new PluginInvocationRejected(`插件动作参数不符合Schema。${detail}`);
    }
    if (this.#effect) throw new PluginInvocationRejected("插件正在执行其他动作。");
    if (
      declaration.effect === "managed_write" &&
      (!input ||
        typeof input !== "object" ||
        typeof (input as any).operation_key !== "string")
    )
      throw new PluginInvocationRejected("插件写动作需要固定原操作键。");
    this.#effect = declaration.effect;
    this.#prepareWorkChange = prepareWorkChange;
    this.#operationKey = (input as any)?.operation_key;
    if (prepareWorkChange) {
      const argumentsWithoutKey = {...(input as Record<string, unknown>)};
      delete argumentsWithoutKey.operation_key;
      this.#candidateInvocation = {action, arguments_sha256: createHash("sha256")
        .update(canonicalJson(argumentsWithoutKey)).digest("hex")};
    }
    // 原始专业输入与最终save各自绑定，不能用同一成果掩盖不同请求。
    const normalize = (value: any): any => Array.isArray(value) ? value.map(normalize)
      : value && typeof value === "object" ? Object.fromEntries(Object.keys(value).sort().map(key => [key, normalize(value[key])])) : value;
    this.#invocationSha = declaration.effect === "managed_write"
      ? createHash("sha256").update(JSON.stringify(normalize({ action, input,
          ...(prepareWorkChange ? {prepare_work_change:true} : {}) }))).digest("hex") : undefined;
    this.#callbacks = 0;
    return this.rpc("invoke", { action, input }).finally(() => {
      this.#effect = undefined;
      this.#invocationSha = undefined;
      this.#candidateInvocation = undefined;
      this.#operationKey = undefined;
      this.#prepareWorkChange = false;
      this.#candidateSave = false;
      this.#assetRevisions.clear();
    });
  }
  dispose(): Promise<void> {
    if (!this.#disposal) this.#disposal = this.#dispose();
    return this.#disposal;
  }
  async #dispose() {
    if (this.#closed) { await this.#waitForExit(); return; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.rpc("dispose", {}),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("插件清理超时。")), 1000);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      this.close();
      await this.#waitForExit();
    }
  }
  async #waitForExit() {
    const wait = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([this.#exited.then(() => true), new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(false), 1000);
        })]);
      } finally { if (timer) clearTimeout(timer); }
    };
    if (await wait()) return;
    this.#child.kill("SIGKILL");
    if (!await wait()) throw new Error("插件进程未能关闭；保留原操作回读。");
  }
  close() {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error("插件进程已退出；保留原操作查询。"));
    }
    this.#pending.clear();
    this.#child.kill();
    // 后端禁止创建后代；外层受管manager另拥有进程族清理。
    const force = setTimeout(() => this.#child.kill("SIGKILL"), 1000);
    force.unref();
    void this.#exited.finally(() => clearTimeout(force));
  }
}
/** Node 24+ renamed the experimental flag; detect the actual runtime instead of
 * assuming the host's Node version also applies to a bundled or selected runtime. */
function nodePermissionFlag(node: string): "--permission" | "--experimental-permission" | undefined {
  try {
    const result = spawnSync(node, ["--help"], {
      encoding: "utf8",
      timeout: 2_000,
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
    });
    const help = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    if (/--permission(?:[\s,]|$)/m.test(help)) return "--permission";
    if (/--experimental-permission(?:[\s,]|$)/m.test(help)) return "--experimental-permission";
  } catch {
    // The worker will return unsupported_node_runtime with a precise reason.
  }
  return undefined;
}
