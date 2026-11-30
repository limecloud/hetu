# 实现索引与失效模式

以下路径从仓库根目录定位。开始修改前读取实际版本，不复制一套新会话栈。

按问题读取：[职责索引](#按职责找代码)、[PTY恢复](#pty与恢复已遇到的问题)、[GUI协议](#协议与消息)、[固定来源](#上下文与来源选择)、[界面刷新](#交互与局部刷新)、[成果回读](#成果与执行回执)、[包体](#包体与跨平台)。具体字段、产品进度及历史问题继续查原领域文档和测试，不在本Skill维护第二份清单。

Bot专属工具由Core单独目录CAS管理，公开读只给名称／传输／掩码，作者设置才回读URL或命令。Codex按线程config加载，普通resume不更新已加载工具。轮次边界需让宿主及TUI观察连接全部`thread/unsubscribe`，恢复确切原线程并重订阅；保持原PTY与未发送输入。桥接内部请求回包独立于下游入站队列，避免等待自己所在turn回调而死锁；失败保留原线程、工具修订与unknown围栏，不自动重发原turn。

## 按职责找代码

| 职责 | 现有入口 |
| --- | --- |
| 引擎、模型与会话契约 | `apps/desktop/src/agent-session-contract.ts` |
| 可执行文件探测、模型目录、创建参数 | `apps/desktop/src/main/agent/engines.ts` |
| 提供方唯一目录与已接通协议 | `contracts/external-ai/providers.json`、`apps/desktop/src/main/agent/external-conversation-registry.ts` |
| 安装目录与失效启动器探测 | `apps/desktop/src/main/agent/command-resolution.ts` |
| 多会话管理与选择 | `apps/desktop/src/main/agent/session-manager.ts` |
| 普通原生CLI及PTY | `apps/desktop/src/main/agent/process-session.ts` |
| Codex受管引擎、投递、状态与双表面 | `apps/desktop/src/main/agent/codex-session.ts` |
| 其他结构化会话与GUI投影 | `external-agent-session.ts`、`structured-external-session.ts`及ACP／Claude／Pi驱动 |
| 原生认证状态、渠道与账号摘要核对 | `apps/desktop/src/main/agent/codex-identity.ts`；生命周期与登录仍由`CodexSession`接续 |
| JSON-RPC传输、超时和断连 | `apps/desktop/src/main/agent/codex-rpc.ts` |
| 原生终端协议桥与输入边界 | `apps/desktop/src/main/agent/codex-terminal-bridge.ts` |
| Codex回复分叉与原键恢复 | `main/agent/codex-fork.ts`核对前缀和操作，`CodexSession.fork/forkOperation`持有协议与固定准备投影；独立临时App Server复用守护进程与SessionLease，unsubscribe成功仍须核验进程组退出后发布目标。关闭失败保留原执行端占用，查询先恢复原关闭，不再fork。桌面`renderer/agent-fork.tsx`与公开`sessions.request(method=fork)`共用实现。Bot未接入前不显示此能力 |
| PTY、原生终端启动及退出 | `apps/desktop/src/main/agent/codex-terminal.ts` |
| 进程及线程占用、私有记录和持久化引擎校验 | `apps/desktop/src/main/agent/session-lease.ts`、`session-storage.ts` |
| 引擎私有沙箱与MCP配置 | `apps/desktop/src/main/agent/external-ai-launch.ts`、`acp-launch-preparation.ts`及Codex的`context.ts`；宿主Owner位置沿`machine-environment.ts`窄投影 |
| 其他引擎MCP回执 | `apps/desktop/src/main/agent/mcp-relay.mjs` |
| 作品成果的固定回读 | `apps/desktop/src/main/agent/session-results.ts`；原集中计划成功步骤由`execution-results.ts`核对 |
| 作品选择及类型化业务交接 | `apps/desktop/src/renderer/agent-business.tsx`、`apps/desktop/src/creative-request.ts` |
| 就近发现专业动作与静态方法 | `apps/desktop/src/main/professional-tools.ts`、`apps/desktop/src/professional-contract.ts`及`apps/desktop/src/renderer/professional-tools.tsx`；共享作品用例读取原插件Owner能力，不执行专业动作或创建占位任务 |
| 会话与正式目录/预览 | `apps/desktop/src/renderer/agent-session.tsx`、`agent-content.tsx`、`agent-preview-tabs.tsx` |
| GUI时间线、Markdown与历史窗口 | `apps/desktop/src/renderer/agent-chat.tsx`、`apps/desktop/src/session-transcript.ts` |
| GUI输入选区、撤销与显示层恢复 | `renderer/agent-prompt-owner.tsx`由独立桌面窗口持有Editor；`agent-prompt-editor.tsx`只挂载当前显示层并投影原草稿。设置窗口和MCP App不创建Owner |
| 实际可见性、返回焦点与迟到粘贴 | `execution-pane-workspace.tsx`区分visible与active，`agent-content.tsx`传递预览状态；普通/Bot沿同一布局与工作区可见性装配。`agent-composer-focus.ts`共用GUI／TUI显示恢复，`codex-terminal.tsx`保留PTY并核对本地显示代次 |
| Codex技能目录、草稿与结构化输入 | `main/agent/codex-skills.ts`读取当前App Server；`shared/agent-skills.ts`固定引用和前缀；`renderer/agent-skills.ts`与共享composer按菜单需求读取，Bot复用公开`session_commands`和`skill_refs` |
| Codex原生MCP面板及操作 | `main/agent/codex-mcp.ts`提取原生状态与用户配置归属，`CodexSession`持有原协议、临时登录和同一命令账本；`renderer/agent-mcp-tray.tsx`按可见性读取。Bot经`session_mcp/session_mcp_action/session_mcp_login`接通，MCP App不装配 |
| 可移除固定上下文及发送前核对 | `apps/desktop/src/main/agent/fixed-context.ts`、`apps/desktop/src/renderer/agent-context-list.tsx`、`apps/desktop/src/agent-context.ts` |
| 参考稿、公开意见及专业来源 | `apps/desktop/src/main/agent/source-context.ts`、`apps/desktop/src/renderer/agent-context-picker.tsx`；专业固定读取复用Core `hetu.plugin_results.get` |
| 原稿场次、视频分集及媒体来源 | `agent-structured-context-picker.tsx`复用Core场次／视频目录；`sceneSourceContext`、`videoSourceContext`核对旧修订、摘要与完整范围，发送前由原固定上下文用例再次验证 |
| 原任务历史意见接续 | `apps/desktop/src/main/task-review.ts`的`continuation`、`packages/workbench-ui/src/task-reference.ts`和宿主`promptDelivery`；先核对公开固定引用，再投递草稿 |
| 正式大纲及单个人物／设定 | `apps/desktop/src/renderer/agent-domain-context-picker.tsx`、`agent-context-dialog.tsx`；Core的`application/authoring.rs`、`application/handoffs.rs`与`creative_tasks/context.rs`拥有固定历史及读取范围 |
| xterm渲染、输出游标和快捷键 | `apps/desktop/src/renderer/codex-terminal.tsx`、`terminal-stream.ts`、`terminal-keys.ts` |
| 窗口与左右布局 | `apps/desktop/src/renderer/agent-workspace.tsx`、`apps/desktop/src/main/window-chrome.ts` |
| 偏好默认值及解析 | `contracts/agent-session-defaults.json`、`packages/workbench-ui/src/agent-preferences.ts` |
| 执行策略及原操作恢复 | `core/src/execution.rs`及既有领域应用动作 |
| 无窗口会话与稳定CLI/MCP | `core/src/external_execution/sessions.rs`、`apps/desktop/src/main/agent/agent-machine-service.ts` |
| Bot配置、生命周期及固定派发 | `core/src/domain/bots.rs`、`core/src/external_execution/bots.rs` |
| Bot主聊天、稳定标题、旁支选择及替换恢复 | `core/src/external_execution/bot_chats.rs`复用原Bot索引、会话描述和操作事务；不按目录或列表下标认定主聊天 |
| Bot共享设置及只读目录 | `bot-settings-content.tsx`／`bot-resource-settings.tsx`、`core/src/external_execution/bot_resources.rs`；原客户端主聊天、连接代次和技能目录修订分别固定 |
| Bot聊天分屏及唯一窗格输入 | `bot-chat-pane.tsx`、`bot-session-view.ts`复用共同窗格、标签和`SessionViews`，读写仍走公开Bot动作 |
| 固定角色说明与宿主校验 | `apps/desktop/src/main/agent/bot-context.ts`；Core把原配置交给宿主，不将内部校验字段透传给提供方协议 |
| 原生电脑、固定观察与动作围栏 | `core/src/external_execution/computer*.rs`、`apps/desktop/native/computer*.swift` |
| 外部工作面与本机恢复 | `apps/desktop/src/renderer/external-runtime-panel.tsx`、`apps/desktop/src/main/external-execution.ts` |
| Bot真实终端与原序列回读 | `external-bot-terminal.tsx`经公开Bot请求复用`codex-terminal.tsx`，缺段沿原会话读取；`external-terminal-write-queue.ts`合并未派发输入、等待原回执并冻结未知结果 |

## 外部执行、Bot与电脑

三套公开动作共用 `contracts/schemas/external-execution.schema.json`。会话和Bot未知回执查询所属动作的 `operation`，不能转到作品账本；Bot会话回执中 `state`属于操作，`result`才是会话。旧Bot配置保留，读取返回原bot_ref；旧聊天按原快照继续核验当前生命周期、范围及修订连续性，新建仍核对当前配置和策略锁。模型和PTY原生参数缺失时拒绝，不回退默认模型。

Bot设置的`resources(kind:tools|skills)`只读原主聊天，不启动缺失的Node宿主、恢复线程或复制配置。后续技能页固定`expected_session_id/expected_generation/catalog_revision`；工具只输出注册身份、来源、状态和数量。原生工具查询可以使用不加载线程的配置连接；TUI技能读取要求原宿主声明`skills_tui`，旧宿主不强制升级。慢资源读取独立于设置写入队列，切Bot与配置修订后拒绝迟到结果。长目录路径保持可见，返回恢复根页滚动与焦点；目录读取不代表工具增删或技能安装已经支持。

技能目录只从当前受管Codex的`skills/list(cwds)`读取，不扫描或代读任意技能文件。`commands`／`session_commands`按`catalog_revision`分页；草稿`gui_skill_refs`与消息`skill_refs`保留确切名称和路径，发送前重新核对已加载目录。前置拒绝查询会返回外层`blocked`及详情`state=rejected`，不能当成未知投递；`operation`只传原键，不附加会话或作品字段。原子技能节点和窗口内Editor状态分别验证；切换仅unmount，Tiptap的`isDestroyed`不能单独判定永久销毁。选区／撤销留在窗口内，不增加Core事实；隐藏覆盖层、系统IME和跨进程恢复仍按38各自验收。

主聊天使用Core返回的`home_session_id/is_home`；分页固定`chat_catalog_revision`，标题改名使用`expected_chat_revision`。替换主聊天固定旧引用并先核实确切旧会话停止，停止和创建回执未知分别查询原阶段；明确未送达或明确拒绝结束原操作，不能伪装为无限等待。旁支可固定自己的`execution`，启动和成果回读按该会话的引擎核对，原Bot角色、默认配置和WorkRef保持。旧记录只读不迁移，首个获权写入在同一事务补齐元数据，不推测创建时间。

Bot的`execution`保留模型、明确`reasoning_effort`及`service_tier`，不能在选择器删除efforts或只把模型写入Core。缺省不序列化，明确标准速度保留null，避免改变旧引用摘要；普通会话launch和旁支走同一原生核验。Codex在原连接的thread/start前读取模型目录，ACP先选模型再应用捕获的固定强度，无对应适配的PTY或速度明确拒绝。模型目录先于引擎能力返回时保留原表面，保存仍等实际能力；CAS失败后恢复弹层焦点，不能让Escape关闭整个设置窗口。

Bot终端曾逐字符调用公开入口并重复发送相同尺寸，连续输入在回执队列积压。只合并未派发、同会话及同代次的相邻字节；原请求进入派发后不改键或内容，未知结果冻结后续写入。关闭和切换前等待原队列，清理失败与原业务失败分别保存；不能增加等待或忽略字符断言来宣布输入正常。表单Escape先在内层消费，取消恢复原触发焦点，外层工作面保持。

明确未派发的尺寸拒绝不属于未知输入，不冻结离开或原旁支重开；保留拒绝回执，不自动重发。输入失败和未知尺寸仍保持队列围栏。测试固定注入与停止争用锁的拒绝，不能依靠重跑等待竞态消失。

完整Bot工作面不是Escape可关闭的弹层。TUI的Escape由xterm发送给原PTY，GUI输入框只在原轮次运行且没有待答时调用结构化中断；空闲草稿、IME和权限卡保持。查找及菜单先消费取消，不能因外层异步保存稍后完成而离开当前Bot。回归同时核对实际ESC字节次数、原线程／代次与输入焦点。

生命周期写入与状态回读保持同一忙碌区间，先等原终端队列，避免停用后旧尺寸进入派发并阻断配置刷新。宿主按WorkRef及领域共享写入队列，不能只依赖每个renderer实例的队列；未知回执继续沿原键核对，不靠串行等待改变结果。

普通PTY持久保存选定存储目录、模型与Hermes profile。重开标签可启动新进程，但没有原生线程身份的 `restore`必须拒绝；GUI按原提供方身份接续。迁入不同产品的适配代码时检查客户端ID映射：河图使用 `claude-code`，协议及上下文分类中的 `claude`仍保留其原义。

计算机控制设置负责权限和技能，不另开桌面窗口操控页；Agent沿公开CLI/MCP接续原session_id与目标，再获取新观察。观察携带真实输入控制状态，其他客户端接管时不可恢复；恢复前后均拒绝旧快照。操作账本只保存摘要与回执，不保存输入原文或截图像素；本机UI恢复记录不能授予窗口或作品权限。

`snapshot.accessibility_status`区分真实窗口树和仅截图。AX窗口身份缺失时，截图仍固定原CG窗口并核对观察前后身份；不生成元素、猜测窗口或用OCR充当可写字段。需要AX的动作保持拒绝。原生读取异常保留AX角色、窗口身份与失败证据，不通过扩大等待或修改系统权限掩盖。

## PTY与恢复：已遇到的问题

- **安装探测成功，启动却报ENOENT**：执行位并不能证明脚本的shebang解释器仍存在。读取有限头部核对绝对解释器，跳过失效旧入口继续寻找有效安装；显式指定的无效入口直接报错，不静默换引擎。不修改系统Node或作者全局PATH来掩盖问题。
- **终端能找到Codex，Finder启动却找不到**：核对共享`command-resolution.ts`和`shell-environment.ts`。按登录Shell顺序发现已安装入口，共享有界探测并支持刷新，保留Bun等已知目录及随包Node兜底；PATH与mise状态一起进入引擎子进程，不输出完整Shell环境。使用最小继承PATH核对真实CLI、App Server、TUI及原线程恢复，不能只验Shell PTY。Orca与t3code的固定源码依据归研究14第16节。

- **回放重复或乱序**：快照带有有序游标，实时输出与回放使用同一代次，消重接续；缺段回读原宿主。xterm回放期间的终端查询响应不能反向写入运行中的CLI。重连不重发模型请求。
- **PTY活着但引擎已断开**：`terminal_connected` 不能只看PTY句柄。受管引擎断连后停止输入，保留屏幕；原引擎可恢复则连接原线程。原生服务可能先删socket、启动器稍后退出，须等实际退出再重建。
- **并发恢复产生多个执行端**：合并进行中的start；会话记录和确切线程分别持有lease。释放旧终端/协议桥/线程占用后才恢复；输入代次更新，迟到输出和审批答复拒绝。
- **桌面重启后旧草稿或审批答复又被接受**：实例内计数从头开始，可能与崩溃前相同。复用`session-storage.ts`记录的`input_generation`及`request_generation`，新执行端启动前先推进并原子落盘；不按线程重置，也不随草稿清空而重置。旧格式缺字段沿现有读取分支恢复原线程与草稿，非法或耗尽的安全整数保留原记录并拒绝启动。分别验证旧草稿、输入、尺寸和待答请求，不能只断言新代次变大。
- **单次创建出现两个“新对话”**：读取范围的默认占位不进入会话目录与标签，未使用占位停止只撤销内存输入，不借关闭清理落盘。主进程仍按已知实例核验原窗格绑定；明确创建、草稿、改名、启动及已有空记录继续保留。不要按标题或空消息批量删除作者历史。
- **桌面主进程退出后留下旧引擎**：沿`engine-guard.mjs`和`codex-rpc.ts`核对受管执行端的生命周期。故障验收仅终止隔离测试应用，确认原引擎组退出、会话及线程占用可释放后才重开原线程；不按进程名称批量结束用户的其他引擎。不发模型请求的空闲生命周期与Core已提交但回执未返回的在途故障分别验收。
- **新线程污染旧消息或草稿**：原生new/resume只允许当前作品范围，并把线程投影分别保存。GUI和TUI草稿独立；已受理消息仅清理同一草稿版本，保留期间新输入。
- **原生新线程仍接受上一线程输入**：同一PTY内`/new`或`/resume`也会改变输入目标，不能只在PTY重建和GUI切换时推进代次。线程接管沿既有transition冻结输入及草稿，先持久推进输入／待答代次，再核对线程与占用并保存投影。失败保留原线程及草稿，已失效代次不回退；同线程只读恢复不制造新输入身份。`codex-thread-ownership-live.spec.ts`固定真实原生负例，挂起及拒绝边界由`codex-session.test.ts`覆盖。
- **切换失败后显示另一端草稿**：回退不能只恢复surface，还须恢复该表面的当前draft并保存两端独立草稿；输入代次保持失效，不能为了恢复界面复活旧输入。`agent-surface-recovery.spec.ts`通过真实Electron、PTY及本地协议夹具覆盖双向失败、恢复和关闭重开，不发送模型轮次。
- **已明确拒绝仍等待30秒**：原生恢复错误、线程归属失败、断连和主动关闭须结束原`bridge.ready()`等待，保留对应原因。启动失败清理本次新建客户端与协议桥，受管引擎和原线程继续保留；就绪后的观察连接断开不撤销已经确认的恢复。
- **恢复卡在升级菜单**：Codex可用单次启动配置关闭更新检查，现有实现使用 `check_for_update_on_startup=false`。这是Codex适配细节，不写用户全局配置，也不套给其他CLI。
- **菜单关闭后键盘仍丢失**：搜索、弹窗、菜单和预览关闭后，将焦点还给可见的原入口或终端。hover聚焦仅在显式偏好开启、当前在线持权且无其他输入控件时使用。
- **停止回读关闭了刚打开的菜单**：`CodexTerminal`的连接／代次变化会重建渲染器，无条件`instance.focus()`会触发共享popover的失焦关闭。首次打开或原终端持焦时恢复输入，被动重建则保留菜单、查找或另一窗格的焦点；暂扣真实停止回读、菜单持焦后再释放，不能只等待停止结束或重开菜单来避开竞态。

Bot终端按会话和输入代次设key，父会话收到停止后的新代次还会重新挂载组件；只用组件内mounted标记不足以辨别用户新开与被动替换。首次挂载也须尊重已有菜单、搜索或输入Owner。回归分别释放终端文本回读和父会话conversation回读，第二阶段再核对原连接入口、最终代次及菜单焦点；一次释放全部回包可能遗漏较晚的重挂载。
- **中文输入、Shift+Enter误提交**：组合输入由原生输入链处理；GUI检测composition并阻止重复提交；终端使用CLI实际支持的换行编码，不能把换行退化成Enter提交。
- **最后一行或最右列裁切**：xterm承担单份内边距，fit读取实际可用尺寸，等待字体及布局稳定，正常/最大化/全屏/缩放分别核对字符画布。GPU回退只换渲染器，不重启任务。
- **顶栏无重叠但标签只剩一个字**：按会话容器宽度收敛元信息，不只按窗口宽度；正常连接状态和会话切换可用带名称提示的紧凑入口，错误及待核对保留文字。标签拥有可读宽度和自己的横向滚动，选中或改变窗口后显露当前项及关闭按钮，不滚动正文或自动收起左栏。用实际文字宽度、工具可见和键盘切换验证，单纯无重叠断言不充分。
- **宿主已恢复但最初几个输入没有进入终端**：宿主ready与renderer完成确切代次重放是不同边界。新终端先停用stdin，重放与游标核对成功后启用；失败保持停用，旧实例回调不能启用新实例，onData同时核对原renderer代次。原生`/resume`不保证重复相同OSC idle标记，等待原线程及当前输入就绪后用未提交文字核验，不靠重复按键或发模型轮次掩盖输入丢失。

## 业务与GUI适配

### 共享输入与原生命令

普通GUI与Bot通过`agent-composer.tsx`复用命令目录、原消息历史及编辑行为；`composer-history.ts`只投影当前消息，不另存历史，`agent-composer-focus.ts`按可见聊天和控件归属路由文字、粘贴与编辑键。菜单、查找、待答及多可见聊天保留自己的键盘Owner。

补全和历史回忆同步设置原textarea及selection后再更新受控草稿；迟到的动画帧不能重置已经继续输入的光标。Bot读取捕获本地草稿身份和版本，自动保存完成也不让旧读取覆盖较新文字；跨聊天切换期间原稿变化则保留原聊天。

普通GUI命令经`sessions.command`复用既有投递账本，Bot经公开`session_command`核对固定角色、客户端、WorkRef和执行配置。原生命令不追加角色前缀；丢回执锁定原操作，查询前先保存新草稿。只有后端核验不存在原投递时才返回`not_sent`，不能由界面把异常推定为未发送或换键重发。

Codex的clear／compact是适配器宿主命令：`shared/codex-conversation.ts`拥有已接通目录，`main/agent/codex-conversation-commands.ts`持有原操作与上下文边界，`CodexSession`仍拥有协议和进程。clear先确认旧执行端退出，原子保存旧投影、线程集合及原键；不删除提供方记录，不立即建新线程。compact的空回执仅表示受理，开始、`contextCompaction`与完成分别处理。未知只查原线程，不能再调用压缩。模型读取不启动会话；clear后目录按显式打开读取，已有GUI重开不隐式恢复新上下文。Bot沿原公开动作核对同一角色与配置，命令目录随`session_read`回读。

原生goal复用同一账本与线程投影，`codex-goal-protocol.ts`只核验原生目标读取和模型设置回读。选择或提交裸命令进入共享输入模式，普通问候不建立目标；目标条提供展开、暂停、恢复与清除。激活／恢复先核验模型、强度及速度，当前连接原线程已确认相同完整设置时不重复写入，原生幂等更新不保证再次通知；设置变化、新连接或其他线程仍重新核验。运行中暂停不等于轮次停止，停止前后都核对暂停。替换目标的清除结果未知时只能回读，不能自动补发新目标；重开前先暂停原active目标，不通过resume隐式继续。机器可执行目录与GUI的模型弹层动作分开，旧目录修订只恢复确切原操作，新操作使用当前目录。

空创作库先读Bots会建立外部执行子目录，但不代表作品管理事务已初始化。`collaboration.created_works`先检查当前客户端管理目录，再取得实际管理记录的事务读锁；缺管理目录返回空结果，真实管理结构损坏仍拒绝。Agent普通问答／压缩完成后的自动刷新须经过这一场景，不以有作品夹具覆盖代替空库验收，也不通过吞掉所有not_found错误隐藏损坏。

MCP面板仅在打开时读取，普通消息和收起的工作面不轮询。原生列表固定线程和注册环境；用户CAS启停、原生整体重连与OAuth登录复用原命令记录，回执未知只查询原键。登录URL按原操作临时读取，不进入普通回执；Bot回执将宿主键映射回Core原键，重开仍沿同一记录。MCP启动／OAuth通知只刷新状态，带请求ID的elicitation继续走原生待答流程。未创建的默认占位不能移除记录，明确草稿与已有空历史继续保持。

### 协议与消息

认证沿引擎公开状态接口和原生登录流程处理。Codex以初始化返回的`codexHome`及`account/read`、`config/read`核对归属；先完成初始化再绑定，读取中收到账号变化须重新核对。`requiresOpenaiAuth=false`的独立渠道不强制ChatGPT登录。私有会话只保留逐会话随机盐与必要身份／渠道投影的摘要，完整配置、账号原文和登录URL不落盘或回传renderer。API Key协议没有稳定账号标识时保留核对局限，不能把渠道相同称作账号相同。

原生浏览器登录合并进行中的启动，页面重开沿原登录；只接续匹配本次login ID的完成通知。认证失败或账号／渠道变化冻结发送、终端输入和待答答复，保留历史与草稿；异步核对返回后重验表面及代次，旧轮次完成不能解除失败。线程读取和恢复回包在更新历史／ready前也核对原身份，不能只在发出请求前检查。线程占用沿初始化确认的配置归属。恢复原配置后由明确重连继续原线程，不静默换号或新建替代线程。验证用隔离协议夹具和本机现有只读认证状态，不能为覆盖测试修改作者真实账号。

机器连接留在本机会话私有配置中，向模型表达公开作品引用及必要上下文；不把 `management_ref`、凭据或任意文件读取能力夹进聊天正文。新引擎有自己的配置格式，沿 `prepareBusinessContext` 扩展，只写会话沙箱，避免修改作者全局设置。

不要假设引擎会把宿主环境原样传给MCP。真实Codex模型曾在桌面已安装两包的情况下读到另一份空插件目录；原MCP只显式传了协作／设置目录，插件Owner回退到了协作目录旁。现由`machine-environment.ts`窄投影河图本机Owner与运行时位置，Codex使用`mcp_servers.hetu.env`，其他引擎沿各自MCP的env／environment字段；不复制API Key、其他环境或全局设置。核对模型实际`plugins.inspect`中的目录、包摘要及启停状态，不能在错误空目录重新安装来掩盖分叉。复用现有会话和线程，修复配置后只对明确未执行的业务继续；保留先前阻塞回执。

先核对协议是否支持工具开始/结束、增量、原始用户项及历史分页。稳定身份优先使用原生item/turn ID；补充本机序号仅组织投影。工具失败、被取消和断连未知不可统一显示成功；恢复快照不能把未完成工具标为已完成。协议没有提供的推理和耗时留空。

真实崩溃要固定故障发生的边界。隔离转发器可以先让原Core完成固定单步计划，暂扣真实成功回执，再只终止该测试桌面拥有的受管引擎进程组。重连后原工具保持待核对，模型查询原计划及对象，沿Core成功步骤恢复成果导航；不把新线程、重发execute或替换回执当作进程崩溃恢复。整个桌面被终止、空闲引擎退出及正常关窗是不同证据。故障前的未发送草稿及当前代次要单独固定，重连后旧输入仍拒绝。

恢复入口和发送入口应分开。已遇到GUI显示连接中断但发送按钮仍可用，宿主send又先start而隐式重连的情况。断开、失败、关闭及待核对时保留草稿编辑，按钮和发送快捷键不投递；宿主在start之前同样拒绝新发送。明确重新连接／核对原线程进入ready后恢复发送，不用界面禁用替代后端校验，也不以重连成功推断旧工具已经执行成功。

Markdown采用现有安全渲染组件及受控网页链接入口，不启用原始HTML或任意本机链接。长输出默认折叠，错误与待答保持可见；对外发上下文提供可移除标签和实际内容预览。附件能力须来自实际受管来源，不由路径文本推导权限。

#### GUI会话历史与MCP通知

`renderer/agent-session-history.tsx`由稳定窗格持有，`AgentChat`消费宿主`/resume`；普通GUI沿`AgentSessions.list`，Bot沿原Core目录分页和`pane.select`。已登记目录导航与原生全局历史发现、分叉分别验收，不能把前者通过写成全部恢复支持。目标绑定或启动失败须恢复原选择，搜索、来源及草稿保持；目的打开成功后才关闭，不让聊天实例重挂载提前销毁弹窗。

Codex原生来源使用`main/agent/codex-native-history.ts`的公开`thread/list`分页、账号／渠道绑定和内存固定引用；`AgentSessions.nativeImport`登记确切线程，桌面与`sessions.request(native_history/native_import)`共用实现。原cwd只供显示，恢复执行使用河图沙箱；已有其他WorkRef／Bot登记、活动线程／目标、旧引用和账号变化拒绝。`native_origin`随原线程、clear旧边界和重开核验，不复制全局聊天索引或为补历史发送模型请求。Codex 0.172.0不会列只有标题且没有轮次的线程；真实验收可复用已知QA原生文件，不能扫描作者历史当夹具。Core ready与renderer输入就绪分别等待，目录／模型读取不无意义更新会话时间。

Bot无窗口宿主不推送桌面通知；MCP面板可见时有界读取会话投影，以修订变化触发原面板状态读取。关闭、隐藏后释放观察，不能让普通问候持续发现MCP。退出专项沿验证辅助的`HETU_TEST_NATIVE_CLOSE=1`释放测试端调试连接并正常退出，不用强杀当作通过。采样中最近的导出符号可能不是真实函数；本机已通过反汇编确认一段被标成Inspector的等待实际调用`waitpid`／`usleep`，不能据符号名直接归因。

桌面关窗先等待全部窗格草稿回执，再完成恢复稿。首次`will-quit`关闭工作台及插件新请求入口，等待在途请求后再清理执行端、媒体、插件和Core；第二次只正常退出。`AppServer.close()`即使连接已失败，也须等原来的子进程`close`，超时明确失败而不提前返回。源码正确、最终`quit`无受管子进程、实际退出码0和同包安装矩阵分别核对；单项正常退出不能代替连续旅程。

## 上下文与来源选择

固定上下文复用Core页面交接返回的引用，附加时保存准确修订与摘要，发送前再次回读；不要把“当前资料”在发送时静默换成新版。明确章节可继续读取原历史，不因作品改名失效；整个作品覆盖变化则提示重新附加。引用附加/移除只修改该会话草稿，发送受理只清除同一草稿版本，迟到回包不能删除新输入。私有字段校验按结构检查，正文提及password等普通词语不等于凭据字段。

先分清引用核验与正文阅读。任务来源核对使用`creative_tasks.get detail:review`的精确`submission_ref`，工作修订用`working_copies.get detail:summary`；不要传输全部候选来证明身份。MCP将大结果转成摘要时，界面不能按完整任务解构；共享`readTaskReview`沿原任务字段投影读取元数据，正文仍用`creative_tasks.read_candidate`按需翻页。页内选区要加原页UTF-8起点，新增批次不得混入旧候选；失败保留当前页、意见与原失败范围。

异步核对后保存草稿，须从收到输入时就固定顺序，不能等核对返回才进入文件队列。视频意见曾因此让旧输入覆盖新输入，甚至复活已清除的草稿；现复用原用例队列串行核对与保存。检查聊天／TUI草稿时同样核对这个边界，并用暂挂较早核对、继续输入／清除后回读验证。实现和原键恢复反例见`apps/desktop/src/main/video-review.ts`及`apps/desktop/tests/video-review.test.ts`，无需为每类草稿再引入一套存储。

选择器固定打开时的WorkRef、session_id及输入代次，读取中可关闭，迟到目录不能进入下一次选择。目录只取有界摘要；正式大纲固定条目及整份记录摘要，单个人物固定原Schema主键和设定修订。同名内容显示短摘要供区分，不以名称代替身份，也不把一个人物扩成整份设定。发送前沿原Owner核对历史；分页游标须包含实际修订和摘要，不能因为目录短摘要未变就拼接新旧版本。

外部宿主的内容提及复用`apps/mcp/src/mentions.rs`及原领域读取；`openai/mentions`的只读App工具、固定资源链接和实际输入框支持分别核对，不能借此注册任意文件编辑器。千章实测曾因逐篇重开作品读摘要和目录重复分页达到5秒预算；现有`documents.list`提供按标题的`query`及按返回页核验的`include_revision_ref`，先取所需目录，选中后再读固定正文。需要类似GUI来源搜索时优先复用该Owner投影，不用加大超时或另建内容／授权索引掩盖调用放大；其他来源仍按各自真实Schema传参，大纲读取不接受多余的WorkRef字段。

剧本场次使用`documents.scene_index`和原稿修订／完整字节范围，分集／场次序号只帮助区分同名项，不生成持久身份；旧稿范围不能套到新稿。专业目录优先用`plugin_results.list/get`读取Core保留记录，插件停用不妨碍历史查看；视频分集与媒体固定记录不混入后来变化的作者决定。`mentions/structured.rs`负责领域目录投影，`mentions/sources.rs`负责固定URI与回读，不把两者再次复制到新GUI适配器。无匹配与检索未完成分别显示，不能将损坏、超预算或来源不可用当成空结果。

GUI选择器也沿这些Owner核验，长场次只附加固定范围，不把全文放进64KiB会话引用预算。宿主新增引用类型须核对既有语义：原稿范围使用`document_scene`，不复用已经表示骨架场次的`scene`。关闭时同步推进读取代次；视频项目回包后先检查代次，再发媒体目录请求，避免关闭后继续读取。长列表分页后搜索行保持可见；真实窗口同时核对旧引用在改稿／改分集名后可发送、坏摘要不发送且草稿保持，以及同名项的集序与场序。协议夹具验证这些边界，不冒充真实模型理解或原生外部宿主支持。

任务与专业来源选择器区分只读加载和明确附加：前者允许关闭，工作稿分页中允许返回目录；后者暂时锁定本次选择。旧回包按视图代次隔离，不能清掉新读取的忙碌状态。插件目录、成果搜索、任务详情和工作稿分页沿各自失败步骤重试，分页失败保留已读行及原游标。曾出现把目录失败重试成空Owner搜索、将读取失败误作空集合的情况。长列表使用固定标题及关闭区、独立内容滚动，不能只在初次打开时验证退出入口可见。插件状态文案复用宿主目录，停用或卸载不等于保留成果不可读，也不意味着专业动作仍可执行。

页面交接、任务输入和插件SDK的文稿引用字段不同，沿实际Schema转换，保留原修订，不能将整个`fixed_refs`原样当作`input_refs`。合同拒绝后先核对具体字段，修正未执行的读取或准备输入；已经保存的作品、任务和原操作继续使用，不为修正引用形状重建业务。

公开`plugin_results.get`输入固定Owner、对象、修订及作品，摘要由回读结果比较，不往严格输入Schema里额外传sha256；桌面通用read桥并不接收全部机器动作，保留专业读取沿原用例或公开CLI/MCP执行，不为测试放开作者通道。真实局部改稿若以整稿content被Core拒绝，沿原请求改用许可范围内的patches；核对专业`verify_refinement`的verified、unchanged_outside及实际候选摘要，不把外层succeeded或非空结果当作字节核验通过。

任务来源使用既有任务、批次、工作修订和公开意见，机器端按locator打开原任务并核对请求摘要，不从UI标题猜身份。专业成果可读与插件可执行分别检查：用`hetu.plugin_results.get`读取保留对象的确切Owner、作品和修订，不为读取启用代码；继续专业处理时再发现活动插件能力。不能让界面成功附加一条Agent实际读不到的引用，缺少共享机器读取时先补原存储Owner的只读用例，不在会话中建立第二份成果库。

从成果页接续时，先由原应用用例核对确切来源，再调用宿主草稿桥接；不要把任务／反馈字段直接塞进只接受文稿字段的通用handoff，或从“最新意见”拼接旧反馈。`TaskReview.continuation`复用`taskSourceContext`，长意见核对沿`task_feedback.list`的`feedback_ref`与JSON字段投影，只传必要引用。重新打开仍选择原意见；投递状态按该意见身份保留，切换再返回不恢复未知请求的发送按钮。原生草稿成功后打开当前会话，外部MCP按实际宿主草稿或复制能力交接，不要求另开桌面。

“该意见已有返稿”也不能证明这次投递成功。开始投递时固定当前批次，原批次的历史引用不覆盖这次草稿／拒绝／未知；之后出现新批次再展示新成果。用已有返稿的意见注入本次投递未知，并切换历史再返回，可复现这一状态混淆。

保留成果还需要可到达的目录入口。桌面与MCP工作台通过`pluginSummaries`共用活动、停用、卸载和包不可用的安装投影；卸载移除贡献及执行入口，读取和导出仍经Core。MCP工作台在后续请求检测外部安装变化并通知原面板，不能只在重开连接时重读。文件元数据可减少展示投影的解析，不能用于业务授权。只列当前可加载包，会让仍存在的成果从另一工作面消失。会话预览主标签使用当前引擎的展示名，不把其他CLI标为Codex。

### 交互与局部刷新

通过Proxy实现共享宿主时，可选能力不能统一变成函数，否则调用方的`?.`仍会发送不支持的RPC。MCP桥未提供原生`maximize/fullscreen/windowLayout`时保持`undefined`，App显示模式另沿实际宿主能力。真实`workbench-reflow.spec.ts`同时核对方法缺失与零失败调用，不用成功的空操作掩盖差异。

极窄工作面须测控件边界，根容器隐藏溢出仍可能裁切新建／保存／更多。嵌套原生dialog的cancel可经React冒泡；外层只处理自身事件，Escape关闭本层后恢复原入口，不能连外层设置一起关闭。横排设置Tab的ARIA方向与实际布局同步。隔离模态使背景inert，测量当前表面时不将背景当作可操作内容；保存与取消仍分别验证。

分组后的视觉顺序与键盘顺序须取同一排列。设置分类曾按分组渲染，却按原数组响应方向键，首两个标签检查通过仍会跳过第三项；验证全部标签双向循环、Home／End及当前面板关联，并在真实界面放大后复验。展开项必须确认实际打开，不能在定位未命中时跳过再声称已覆盖。

目录／资料的分页读取也受页面代次约束。曾在作品首页跳入正文时，旧侧栏只忽略最终结果，却继续扫完千章目录，与正文新读取争用同一App Server；会话切换或刷新同样可能遗留扫描。复用`readWorkContent`的`active`回调，在每次请求前后检查，不只在最终`setState`前检查；Agent资料循环用自身token停后续页。验证暂扣真实第一页、切页面再释放，旧链不得继续下一页，新页面完整目录、原稿与Core首尾修订核对保持。仅需要书名／作者时用`includeDocuments:false`，不要为封面选用扫描全目录。

长篇首稿不等待全目录：可从已核验的作品结构定位小说当前／首章，阅读位置恢复后沿原正文用例读取，目录继续完整分页。目录与正文代次独立；曾在目录重试时作废仍在途首稿并重复读取，同一延迟夹具在源码与优化包表现不同，须断言实际读取一次。当前Agent预览同理，刷新目录不等于刷新固定正文。此模式不跳过Core归属、摘要、恢复稿、批注或历史，也不把部分目录发布成完整列表。

界面已读完目录但首次打开末章仍慢时，检查宿主是否为归属核验再次分页。`Authoring.read`将Core按当前WorkRef返回的成功目录页记入原`#owned`集合，后续读取复用；不能从renderer自报的对象填充集合，失败页和切换后的迟到回包不生效。未知文稿沿原核验，写入仍由Core检查固定目标与版本。用`authoring-read.test.ts`核对后端扫描次数，再以同一优化包和固定资料比较实际切换，避免只测IPC表面的一次调用而漏掉内部十页读取。

页面目录读取和会话交接按实际依赖分别管理状态。已遇到后台资料列表刷新把交接按钮禁用、鼠标按下和抬起均无click的故障；既定目标不依赖该列表响应时，读取不应阻止准备固定请求。回归可暂挂后台列表响应，核对交接仍真实到达宿主；同时保留目录刷新、过期响应隔离及各自错误，不能为修点击而停掉数据更新。

相同任务投影也可能打断点击。任务审阅在保留未保存意见时已忽略相同修订的通知，但外层仍全量替换DOM；通知若落在pointerdown与pointerup之间，按钮被换掉，click及保存请求都不会发生。`task-review.ts`由`receive`返回是否需要重绘，被忽略的通知保持控件；不同修订仍标记过期并阻止保存。回归见`apps/task-view/tests/app.spec.ts`的方案偏好及位置意见两条真实指针旅程，不在pointerdown提前写入，也不重复点击补救。它证明该通知竞态已修正，不能据此把缺少事件记录的历史失败全部归为同一原因。

关闭可展开的异步阅读区时，不要只在延后的`toggle`通知中作废读取：关闭点击后、通知执行前释放的回包仍可能发出下一字段请求。在实际关闭动作中同步取消当前读取，再让通知处理显示状态；保留读取代次与卸载清理。验证时挂起真实回包，关闭后释放，核对后续读取次数不增长，加载态不复活。重新读取第一页失败与后续分页失败还须各自保留失败请求的起点，重试不能从旧的下一页继续。

已知作品的本机变更使用携带原WorkRef的`hetu:work-changed`通知。创作库沿`CreativeLibrary.refresh`仅重读原登记位置，同根多作品一起更新，其他位置保留原核验状态；显式全量刷新和目标未知的新建发现继续走完整路径。MCP工作台串行处理请求，复制后的全库扫描曾阻塞后续目录读取；仅延长断言不能修复该延迟。同一会话中的局部回包保留当前WorkRef对象，避免页面已按原提交更新后，又因新的引用对象触发第二次正文加载。异步回包同时核对结果自身和当前页面的会话epoch及作品，不能将旧作品状态放回新页面，或把另一作品的结果与当前引用混合；本机展示投影不参与业务授权。

清空选择再恢复同一引用，不能作为刷新详情的唯一触发条件。优化包的快速列表回包可能被React合批，临时空选择没有渲染，而详情已被清空，依赖仅含固定引用的effect不再读取，结果是选中仍在但播放器消失。沿既有刷新代次重新读取原详情，并验证连续刷新后的实际内容和播放；源码慢回包或一次成功不能覆盖优化安装包的该竞态。诊断从已保留的原元素或页面取状态，元素消失后再次用同一locator等30秒只会掩盖首因。

### 成果与执行回执

“已保存工作稿”与“已提交候选”是两类真实状态。只显示提交批次会把Agent已经保存的稿件误报为空；复用任务的工作稿目录、固定修订与原反馈模型，让两类内容都可阅读，不为修界面提前提交或采纳。正文按固定引用分页，元数据的小结果直接读取，超过预算后才沿Owner字段投影展开；对普通小结果也逐字段展开会把一次读取放大成数十次宿主往返。目录重读后保留正在审阅的旧修订及可见名称，不能让分页之外的选中项变成空白。关闭或更换任务同步作废旧读取，迟到成功与错误都不能刷新新面板。

成果按原工具回执提供的固定引用回读既有Core动作，核对WorkRef、修订和摘要。多次保存同一固定成果可去重，不按标题合并不同对象；旧版成果允许打开确切历史并提示当前已有更新。UI点击直接复用 `hetu:session-result` 及现有领域导航，不另存成果正文。

Bot成果通过原`hetu.bots.request session_read`读取，先核对Core的原`bot_ref`、客户端、WorkRef和代次，不把Bot身份传给普通会话管理器。`conversation.receipts`来自原会话MCP中继，协议工具保留`server/name`；完整回执按条省略并标记预算，不能截断或从聊天正文补造。GUI和TUI共用成果按钮及现有Core核验，停用不妨碍原成果读取，返回保留原Bot与草稿。

统一执行和专业插件会给真实回执增加层级。`execution.invoke`沿成功的`data.result`，集中执行沿各成功步骤，`plugins.invoke`沿实际`invocation.effect`及成功的`result`展开；只认已知写入动作或原Owner保存的专业对象，不递归搜索任意正文。部分、pending、unknown或摘要省略不能伪装完整保存。同一工具可交付多个成果，列表键使用工具身份与固定引用，避免React按同一tool ID覆盖；同一固定成果再次回执则去重。

成功写入后丢失执行回执时，模型可能只查询`execution.get_plan`。成果投影应从查询提供的固定`plan_ref`再次读取原计划，核对工作区、计划摘要、固定命令与成功步骤顺序，再沿既有领域动作回读成果；不信任查询工具输出里附带的步骤或正文。已准备／已确认且尚未执行的计划不产生保存成果，部分完成只展示已成功前缀，unknown继续查询原计划，不换键执行。全局执行计划读取不接收领域`management_ref`，作品成果读取仍保留精确业务范围；具体调用形状以实际Schema为准。

原`operations.get`也有执行命名空间。统一执行产生的Agent操作，沿同一工作区的`execution.invoke`读取完整原回执，再与`execution.get_plan`的成功步骤比较；旧management／task入口不会自动获得这些操作记录。真实模型曾已读到计划和资料，却在旧精确管理入口查询原操作被拒绝；这时纠正只读路由即可，不修改Core归属、放宽授权或重新execute。保留首次拒绝，新的只读核验轮次不能被记成首轮全部通过。

成果回读夹具须先与真实Core返回形状对照。文稿的作品归属由Core依据小说或分集关系派生，不能在测试中虚构`document.work_ref`，再据此实现校验。公开投影缺少必要身份时，修正原Owner的只读输出并补真实归属测试；不能跳过归属检查、靠标题推断，或把派生字段写进文稿记录。成果链接还须验证打开的修订与核验的固定引用一致，不能只证明对象ID正确。

文稿成果固定阅读复用`saved-document.tsx`及共同正文排版，历史修订、重试、刷新和当前稿比较都保留原DocumentRef；明确打开当前稿才回到现有编辑器，不将历史内容写入恢复稿。复用渲染组件时也要保留其原容器：只搬`ManuscriptText`到flex纸面会让正文收缩成内容宽度，缺少`manuscript-scroll`即使行为断言通过也会破坏阅读排版。顶栏按实际状态称保存修订，不借用参考稿／定稿标签。

成果可回读还要验证导航准确：视频带分集及`media_ref`，专业对象带Owner、对象、修订和摘要。目标不在第一页时按固定引用补读，不扩大扫描或选择当前最新；刷新继续保留明确选择。专业历史沿Core导出，不为打开启用插件。实际验证见`session-media-results.spec.ts`：原生PTY和原会话MCP真实保存、第二集且不在首页的视频、已有新版且停用的专业记录、返回后原会话和草稿保持；该确定性旅程不发送模型轮次，也不证明模型质量。

目录按钮刷新与Agent完成通知分别验证。曾出现手工刷新保持历史视频，`results/verified`重读创作库生成同义WorkRef对象后却丢失选择；首读后清除固定目标，会使下一次列表默认项覆盖原成果。选择意图须保持到作者明确切换，手动改选更新目标、换分集清除旧目标；不能全局停止外部刷新来掩盖。回归通过正式通知等待实际目录及媒体重读，再核对确切版本、后续手动选择和分集不被旧目标复活。

能力目录可见还要验证实际调用路由。已遇到新作品连接能准备任务、已有精确作品连接却返回`forbidden`的差异；应修正共享路由的动作分类，保持客户端、WorkRef、来源及`auto/confirm`核验，不靠扩大授权或让模型换入口绕过。回归同时覆盖已有作品准备任务、任务连接接续、换客户端、撤权及隔离的confirm拒绝写入。

空创作库旅程还要分开核对“业务已保存”“作品已登记”“任务可接续”。真实模型曾经通过`execution.initialize`在指定目录创建小说，并以`execution.invoke`准备任务和保存候选，但桌面发现目录仍为空，稳定`collaboration.open`也因缺少任务映射拒绝。初始化是合法的新建路径，验收不能只接受`creation_projects.create_novel`这一种回执；旧筹备路径只允许其预留目录，不把指定路径强塞给它。修复应复用原客户端新建登记和独立TaskGrant，按真实Core身份核验；原初始化／准备请求可按原参数和键修复缺失映射，不重建作品、任务或候选，撤销记录不因重放复活。`execution`的协作目录必须是本次稳定连接的实际目录，不能回退到另一份默认目录。完整旅程同时验证讨论零写入、创建后目录可到达及重开原线程，不用预建作品夹具代替。

明确当前工作区的插件调用也应沿统一执行路由，不把旧`management_ref`变成auto的额外前置。宿主私有连接固定客户端、WorkRef、工作区及目录身份，保留Agent；专业对象的修改者仍是插件Owner。执行连接与旧精确管理连接互斥，错误连接不能降为作者。confirm按已发现的实际动作effect分类，并核对能力摘要；插件分派成功后仍需检查内层Core回执，版本冲突不得计入计划已完成步骤。集中计划固定专业动作内的原operation_key，未知只沿原调用恢复。

MCP大结果可能只返回摘要，`core_actions`或`data_actions`省略不等于未提供能力。沿`response.read`和原结果摘要按需展开，保留分页与覆盖；恢复说明中的`hetu.collaboration.invoke`映射到`hetu_call_action`时，直接使用其input，不再包一层通用调用。明确当前工作区的基本写入按实际Schema使用`hetu.execution.invoke`，不从旧直写入口的拒绝推断auto不可用。

长Skill资源同样可能返回摘要，不能直接解引用省略的result。核对`response.read.action`：若是`hetu.collaboration.invoke`，将其input直接交给`hetu_call_action`；若是`hetu.plugins.invoke`，则使用`{action: read.action, input: read.input}`，view仍放在该插件调用input内。两种形状不可按同一层级展开，否则会把专业动作名误作Core动作而被拒绝。沿确切result_path、UTF-8字节游标与expected_result_sha256读全，再核对content_sha256；不放大宿主预算或通过重发写入取得全文。原视听插件的`tests/support/machine.ts`及双插件字幕机器旅程提供真实大脚本回归，不能将协议摘要当业务结果丢失。

作者点击确认后，操作可能仍在异步执行。界面测试先等待确定的完成状态，再回读固定成果；观察超时先查原操作及领域历史，不再次点击确认。已遇到即时读取拿到旧正文、随后原采纳成功的情况；测试接续须核对原候选、实际采纳记录与修订，不能把测试缓存当作领域状态，也不能重复采纳来让断言通过。

导航调整后，从作者实际可见的项目入口进入工作面，不能在作品异步打开时误点创作库的同名类型筛选。专业插件入口在作品资料页，插件管理页负责生命周期。默认创建会话的模态框需要明确关闭或完成后才能操作后方导航；更新测试前置时保留原业务、性能及权限断言。

项目侧栏与当前文稿侧栏是两个层级。返回创作库前先沿可见入口切到项目导航，或打开正式作品切换器；当前文稿层没有常驻返回按钮，不将隐藏控件或等待Core已选中当作界面导航完成。重复验收须沿`navigation.ts`的实际层级进入，不能因第一遍默认展开而假定重开仍相同。成功保存journal继续保留原操作依据，但已知`succeeded`不再显示待恢复警告；pending与blocked仍沿各自状态提示，不为界面清爽删掉恢复记录。

## 包体与跨平台

开发环境的Node、native addon与Electron运行时不能混为一谈。核对实际ABI、平台及架构，使用正式构建和打包脚本带齐 `node-pty` 原生模块与所需helper。helper路径以安装产物为准，不为不存在的目标盲目chmod。打包后验证实际二进制能启动PTY，再验证IPC、线程恢复和Core回读。

运行时依赖从桌面workspace实际解析位置复制，再核对声明与包内加载版本。根级hoist可能属于其他工具：本轮根ws为8.21.0、桌面锁定8.22.0，直接复制根目录会形成错误包体。macOS装配可复用已核验的锁定Electron归档，保留源码／完整制品摘要与签名检查。

先核对锁定版本的原生构建及调用分支，再决定哪些平台需要helper。当前`node-pty`的`binding.gyp`只在macOS构建`spawn-helper`，`src/unix/pty.cc`的Apple分支才使用它；Linux走`forkpty`，Windows沿自己的后端。源码编译与预构建路径都存在，不代表每个平台都有同一文件；只用临时目录造出Linux helper会让夹具通过，却无法证明真实依赖布局正确。现有`pty-helper.test.mjs`分别验证macOS所需文件与Linux／Windows无此要求，实际目标平台的PTY仍单独验收。

开发验证也核对测试进程的`process.execPath`及版本。部分插件夹具直接以该进程作为受管Node；只为包体指定新运行时、却让Playwright由旧全局Node启动，仍会触发`unsupported_node_runtime`。使用已安装且满足当前宿主合同的Node执行测试CLI，无需修改作者的全局Node或系统设置。

共享工作区在装配期间发生变化时，保留一致性检查的拒绝结果，不跳过源码摘要核验。可以固定隔离的构建输入，再在该输入中重新生成资源、编译和装配；不要把不同快照的桌面、MCP页面与Rust消费者拼成一个包。覆盖本机前对照当前已安装包包含的其他功能，避免用较早快照覆盖另一进程刚交付的修复；证据写明实际快照范围，原工作区后续改动继续保留。

安装已更新而常驻MCP仍旧时，其`version_differs`可能只是相对旧运行时的比较。用同安装包CLI核对连接与套件登记，再核对当前工具回执；不让旧MCP的修复流程将新登记降级。新启动的自有测试宿主只能证明新进程加载成功，不能当成当前对话已刷新。

外部GUI的名称、官网和图标不能只看`plugin list`：本机0.172.0的列表不含interface。沿实际运行时生成的Schema使用`plugin/read`核对规范化输出和包内图片路径，再在真实宿主复看；兼容清单`websiteURL`在该API输出为`websiteUrl`，不能误改已正确的清单。连接所用绝对stdio命令继续沿既有兼容布局，品牌图标来自随包原字节并纳入同一摘要；添加根可移植清单可能改变解析器。隔离Codex配置目录先建立，原生CLI不会为显式不存在的CODEX_HOME兜底；原方案已执行时只回读，不为修正QA断言重新安装。

完整隔离构建还须核对workspace依赖的实际解析位置。仅把`node_modules`链接回原仓会让`@hetu/*`继续读取活动源码；克隆依赖时保留相对链接，检查其目标仍在固定输入内。macOS的`/var`与`/private/var`指向同一路径，比较归属前先规范化，不能将路径别名误判为依赖逃逸。装配的源码变化诊断保留变化文件及前后摘要，不输出文件内容或跳过检查。

Windows本机回环连接需要独立认证，Unix域socket与Windows端点走现有薄适配器；不把真实Token或socket路径写入证据。命令通过argv传递，不拼Shell命令；启动失败保留所选引擎和会话，不静默回退其他引擎。
