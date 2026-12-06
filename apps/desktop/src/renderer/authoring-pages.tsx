import React from "react";
import {desktop} from "./bridge.ts";
import {Icon} from "./workbench.tsx";
import {PluginMigrations} from "./plugin-migrations.tsx";
import {pluginStateLabels} from "./plugin-state.ts";

/** 插件管理复用领域操作；页面导航由各宿主决定。 */
export function AuthoringPlugins({state, busy, run, setState, navigate}: {
  state: any;
  busy: boolean;
  run(action: () => Promise<unknown>): Promise<void>;
  setState(value: any): void;
  navigate(page: string): Promise<void>;
}) {
  return <div className="content plugin-content">
              {state.plugin_state_error && <p role="alert">{state.plugin_state_error} 请保留原文件后修复。基础创作仍可使用。</p>}
              {!state.plugins.length && !state.plugin_state_error && <div className="empty"><Icon name="plugin" size={28}/><p>还没有安装插件</p></div>}
              {state.plugins.map((plugin: any) => (
                <React.Fragment key={plugin.id}>
                <div className="row">
                  <div>
                    <strong>{plugin.display["zh-CN"]}</strong>
                    <p className="muted">{plugin.description["zh-CN"]}</p>
                    <span className="pill">
                      {plugin.reason ?? pluginStateLabels[plugin.state]}{" "}
                      {plugin.version}
                    </span>
                    <span className="muted"> {plugin.work_kinds?.map((kind: string) => ({ novel: "小说", drama: "剧本", video: "视频" })[kind as "novel"]).join("、") ?? "全部作品"}</span>
                  </div>
                  <div className="actions">
                    {plugin.installed && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            void run(async () =>
                              setState(
                                await desktop.toggle(
                                  plugin.id,
                                  plugin.state !== "active",
                                ),
                              ),
                            )
                          }
                        >
                          {plugin.state === "active" ? "停用" : "启用"}
                        </button>
                    )}
                    {(plugin.installed || plugin.state === "unavailable") && (
                        <button
                          disabled={busy}
                          onClick={() =>
                            void run(async () =>
                              setState(await desktop.uninstall(plugin.id)),
                            )
                          }
                        >
                          卸载
                        </button>
                    )}
                    {state.work && (
                      <button
                        onClick={() =>
                          void run(() => navigate("fallback:" + plugin.id))
                        }
                      >
                        读取成果
                      </button>
                    )}
                  </div>
                </div>
                {state.work && <PluginMigrations key={JSON.stringify(state.work) + plugin.version} plugin={plugin} />}
                </React.Fragment>
              ))}
            </div>;
}
