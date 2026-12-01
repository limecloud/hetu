# 应用 API 详细设计

## 外部执行应用入口

Bot资料复用`hetu.bots.request`和可信作者设置的`home_list/home_get/home_write/home_archive/home_history/memory_facts/memory_edit/memory_forget/memory_undo`。读取核验原Bot与WorkRef；`home_get`接受固定`file_ref`及`offset/limit`，不传引用时读取当前文件。写入固定`expected_ref`、`expected_file_ref`和`operation_key`，`home_write`另提供`content`；主题归档不删除历史。memory_facts按固定MEMORY.md引用及事实偏移分页，返回有界正文、原fact_ref、来源、行数和省略状态；home_history可用path筛选，并以expected_home_revision核对后续页。事实编辑使用原`fact_ref:{line,sha256}`及确切原文件，添加省略fact_ref，忘记须指定；撤销固定`history_id`和当前MEMORY.md引用。内容冲突保留输入，不换键重发。所有写入仅更新Bot资料，不派发模型、不修改作品。

`memory_apply`固定`expected_ref/expected_home_revision/changes/operation_key`，`changes`的每项包含确切`expected_file_ref`与结果`content`；必须含MEMORY.md，禁止SOUL或任意文件，最多16份、每份64KiB、总正文512KiB。先核对全部CAS、事实保全、已有非事实结构及预算，再一次提交正文、版本、分组历史与原回执；返回MEMORY的`file_ref`及整组`file_refs`。无变化不新增历史。`home_history`沿原MEMORY锚点及`documents`投影各文稿变更，按主题筛选也可定位原组；`memory_undo`仍传当前MEMORY引用和原`history_id`，全部文稿可核对才整组撤销，原键可重放。此操作不创建聊天、不取得作者决定或费用权限。

Core交付后台会话时携带固定`background_run`身份，普通`sessions.create`与Bot聊天创建Schema不开放该字段。私密宿主核验原Bot上下文及运行身份，首个后台适配只接受Codex GUI的单轮仅回复，恢复保留原失败及输入代次；不能通过普通会话、模型、命令或TUI入口解除限制。

记忆计划通过`memory_upkeep_read`读取原状态，`memory_upkeep_prepare`固定当前Bot、当前客户端的新聊天、资料目录和本地夜间时段，随后沿`memory_run_advance/read/stop`执行。准备与时段占用同一事务；无新作者输入只记录已检查时段，零执行端和模型请求。显式`manual:true`由立即整理入口发起；自动运行只接受已启用的`memory_upkeep`，起点由Core保存。设置宿主只读取状态、请求立即整理或停止；具体运行仍使用原generic客户端及作品范围，不赋予作者通用派发身份。

记忆运行以`memory_run_prepare`固定Bot、`expected_home_revision`及明确的已登记聊天；Core从原宿主读取完整、空闲的原聊天，不接受调用者提供聊天正文、任意Prompt或后台权限。准备只保存固定资料、单轮输入、`run_ref`、原会话身份及各阶段操作键，不启动模型。`memory_run_advance`核验原`run_ref`，依次沿原会话宿主创建、启动和投递一次固定输入；派发前保存原请求，丢回执只查原键。`memory_run_read`仅读原运行与已有执行端，不能因查询重新创建、启动或发送；`memory_run_stop`沿原会话停止，保留输入、输出与原失败。运行上限两分钟，原聊天忙碌、执行限制、终态模型错误、工具、第二轮或不完整输出均阻断资料应用。引擎明确仍在同一轮重试临时服务错误时保留原运行，仅读原结果；用量与速率限制继续停止，不重发输入或延长截止时间。当前公开方法以实际Schema为准。

仅回复结果采用`{"changes":[{"path":"MEMORY.md","content":"完整正文"}]}`，至少包含MEMORY.md；Core将路径映射回准备时的固定原引用，并复用`memory_apply`的原子保全、CAS、分组历史和撤销。应用操作键随运行固定，应用完成后丢回执仍回读同一资料操作；运行查询与模型完成不等同于资料保存。公开回包不包含冻结Prompt或未请求的聊天正文。运行的手动接入和自动时段分别验收；没有完整调度适配时，不显示可启用的计划开关。

Bot专属工具复用`hetu.bots.request`的`tools_list/tools_get/tools_put/tools_remove`，以及可信作者`local_settings/host`的同形设置方法。读取核验确切Bot和原WorkRef；写入固定`expected_ref`、`expected_tools_ref`、工具名及`operation_key`。`tools_put`编辑已有项时提供`previous_name`，可将`name`改为未占用名称；原项缺失、目标占用及目录过期分别失败，不拆成移除和新增，也不静默覆盖另一工具。`tools_put.server`分别声明HTTP(S) URL或stdio命令／精确参数数组，环境与请求头逐项提供`value`或`keep:true`；keep只读取原项同名私密值，单独重命名可保留，变更URL、命令或参数时须重新提供。名称与宿主工具冲突、越界、超预算和旧修订拒绝。公开读取仅返回名称、传输与已配置私密字段的掩码；URL、命令及参数只由可信作者设置回读用于编辑，避免地址或参数中的私密内容进入Agent目录。工具修改不授予作品、系统或费用权限。

Bot专属技能复用`hetu.bots.request`的`skills_list/skills_put/skills_remove`。写入固定`expected_ref,expected_skills_ref,source_id,operation_key`；安装包另固定`label,package_sha256,files:[{path,sha256,base64}]`，最多64个文件、单文件512KB、总解码2MB，至少一个UTF-8 SKILL.md。目录CAS、包摘要、路径预算及原键重放在Core核验，未知结果只查询或继续原输入。可信作者设置另提供`skills_project_put`，由主进程将已登记项目标识解析为固定来源，不允许页面或公共动作任意指定路径；选择技能来源不取得该项目的作品读写权限。来源目录、实际扫描和引擎已加载通过各自回执核对。

下列稳定动作由独立应用服务装配，精确Schema位于 `contracts/schemas/external-execution.schema.json`，提供方目录位于 `contracts/external-ai/providers.json`。它们不进入作品聚合，不使用作者句柄；作品绑定通过原Core资格核验。此处定义接入合同，源码与运行证据分别归38与20。

| 动作 | 发现与读取 | 固定写入与恢复 |
| --- | --- | --- |
| `hetu.sessions.request` | capabilities、providers、list、read、models、interaction、history、native_history、commands及原operation | create/start/restore、native_import、fork、draft/send、PTY input/paste/resize、原请求答复、interrupt/stop；固定session_id、generation、operation_key |
| `hetu.bots.request` | capabilities、providers、templates、list/get、sessions及原operation | create/update、pause/resume/archive/restore、session_create/start/send/read/stop；配置固定bot_ref，会话固定原配置与WorkRef |
| `hetu.computer.request` | capabilities、permissions、apps/windows、snapshot/query/wait及原operation | act/launch、takeover/resume；固定客户端、电脑会话、原快照摘要、窗口身份与operation_key |

会话输入原键绑定完整请求摘要，派发前落盘，结果未知只查询原账本和提供方身份；停止不证明原输入没有执行。读取超时返回 `session_read_timeout`，可重试原读取；写入回执超时、破损或超预算仍返回 `hetu.outcome_unknown` 并查询原键，不把读取失败包装成空操作键恢复。私密宿主仅监听本机，连接Secret不进入Prompt、日志或renderer。CLI/MCP退出保留仍运行的PTY，显式停止仅控制已核验的原执行端。读结果有界分页，不复制提供方凭据。

`hetu.sessions.request`的`model`用例固定`model_id`、可选`effort_id`及`service_tier`，继续核验原`session_id`、`generation`与`operation_key`。速度仅接受原生模型目录声明的档位，标准请求使用`null`，原生恢复回包可返回规范值`default`并按原值保留；未接入速度的执行端拒绝该参数。配置在空闲GUI会话保存，下一轮才提交，读取及原操作回执返回原线程的`service_tier`，切换线程与重开不复用其他线程的选择。

`fork`固定源`session_id`、`generation`、`through_message_id`及`operation_key`，仅接受原Codex普通GUI的已完成回复；复用源WorkRef与原生模型配置，回执分别为accepted／rejected／unknown。accepted的`session_id`是已登记的新会话，尚未发送模型轮次；机器用原`read`、`start`、`restore`及`operation`继续。未知结果不换键分叉；Bot通过普通会话入口调用仍拒绝，不以分叉绕过固定Bot目录或作品授权。

`native_history`固定普通Codex来源`session_id`与`generation`，按`query`和`cursor`读取当前账号／渠道可见的原生目录，返回有界`entries`、`native_ref`和`next_cursor`；不创建线程、读取任意路径或取得其他作品权限。`native_import`固定来源、`native_ref`及`operation_key`，重新核验原目录引用与空闲线程，将其登记在来源会话明确的WorkRef／筹备范围；回执给出可沿`read/start/restore`继续的`session_id`。同线程已属其他范围、账号变更、附属线程、活动目标或运行中线程均拒绝，不换线程补建；机器原键恢复复用既有操作账本。Bot与MCP App不开放此宿主历史工作面。

会话快照的临时`service_notice`只包含当前执行端观察到的`http_status`、可选`retry_after_seconds`和宿主生成的`message`，不携带诊断原文；它表示连接事实，不是轮次终态、投递回执或作品成功。终态和模型输出清除该字段，持久记录不恢复旧连接提示。

`hetu.collaboration.created_works`在仅有Bots／会话／电脑目录而尚无当前客户端管理目录时返回空作品和空游标，不为目录读取初始化作品事务。实际管理目录存在后继续核验原事务读锁、恢复状态及固定客户端，不把损坏连接或未完成事务返回为空库；普通问答及会话压缩完成后的目录刷新遵守同一读取用例。

Bot配置固定名称、角色、WorkRef与 `execution:{provider_id,surface,model_id,reasoning_effort?,service_tier?}`，可选`permission_mode:ask|accept-edits|auto|full-access`只选择原生引擎已有的审批与沙箱合同，不接受任意argv、环境、权限对象或提供方凭据。强度仅接受有界原生标识，速度为原生档位或明确标准`null`；缺省字段不写入旧配置，保持原序列化和引用摘要。权限`null`清除固定选择并沿新聊天启动合同。更新使用完整 `bot_ref:{bot_id,revision,sha256}`，原键、配置与目录同事务保存。归档恢复到paused，明确resume才启用。创建会话固定原Bot修订及本次执行选择，不自动启动或发送，不使用提供方默认模型或强度替代明确选择。

既有聊天的恢复、发送、命令及原请求答复使用会话中保存的原Bot快照和`bot_ref`。派发前核验快照摘要、原客户端、原WorkRef资格与发布状态；当前Bot须为同一身份、同一WorkRef、active且修订不早于原快照。当前默认配置不同不阻断原聊天，也不替换其原生模型、角色或权限；停用、归档、撤权及回退配置失败关闭。`session_get/session_read`返回原快照生成的`bot_context:{bot_ref,name,purpose,permission_mode?,home_snapshot?}`，工作面据此显示该聊天身份及实际模型，不把当前默认配置显示为旧聊天配置。新聊天创建及尚未派发的新建阶段仍要求当前确切配置修订，设置更新仍执行原CAS；未知操作仍沿原键，不因配置或生命周期变化重发。

权限支持及原生参数归`contracts/agent-permissions.json`，Core与TS读取同一目录。不支持的引擎或模式在新派发前拒绝，不静默降级。Codex的ask固定`on-request/read-only/user`，auto固定`on-request/workspace-write/auto_review`，full-access固定`never/danger-full-access/user`；线程创建与恢复核对原生有效策略，后续轮次和TUI桥接保留同一实际沙箱及审批者。Claude沿原生`--permission-mode`启动；普通执行策略、作品授权、系统权限、费用及作者决定分别核验。固定权限进入原`bot_context`并按原Bot修订逐次比对，旧聊天不随配置更新扩权，停止、读取与原键恢复保持。

Bot主聊天和旁支启动沿原宿主传递固定`reasoning_effort/service_tier`；宿主在原生线程创建前核对实际模型目录，结构化外部引擎按其协议核对强度，缺少对应适配的PTY或速度字段明确拒绝。未知创建与启动继续查询原操作，不因配置更新更换选项或操作键。普通会话的`launch`接受同一可选速度字段，标准值与省略保持不同语义。

`hetu.bots.request`的`resources`读取当前客户端原主聊天的工具或技能目录，参数为`bot_id,kind:tools|skills,work_ref?`及有界`offset/limit/catalog_revision/expected_session_id/expected_generation`。后续技能页须固定原session、连接代次与原生目录修订；工具一次返回最多256个注册，不接受后续页。没有主聊天、执行端未连接及引擎不支持分别返回`no-chat/not-connected/unsupported`，可用目录返回`ready`。不启动缺失的宿主，不创建、恢复、发送、改配置或登记作品授权；工具配置查询可沿原适配器建立只读原生配置连接，该连接不加载线程或激活目标。原Bot快照、WorkRef、客户端及发布状态继续核验。工具仅返回注册身份、来源、状态和工具数量，不回传连接命令、环境、凭据或Schema正文；技能返回原生目录的有界名称、说明与原引用，不让Core代读任意文件。整体回包限制64KB。

独立桌面`local_settings/host`的Bot作者设置提供同形只读`resources`，仅读取当前桌面客户端的既有主聊天；配置管理与执行仍分开。默认配置及目录来源分别显示，设置不获得通用会话派发能力。专属配置使用本节独立工具动作；原生已加载目录不代替专属配置或技能安装。TUI技能目录按现有宿主声明的能力发现，旧宿主没有该声明时准确返回不支持，保留原聊天与执行端。

GUI宿主的`/model`、`/effort`仅打开当前模型选择器，不属于提供方`commands`目录，也不生成`command`派发记录。实际模型选择继续调用已有会话`model`用例，Bot配置继续调用原`update`用例；不另增模型状态或绕过固定Bot配置核验。

Bot会话写入返回原操作的 `state` 与 `result`，`result`包含实际会话身份和代次；`session_read`返回会话本身的状态及原 `bot_ref`。两种状态不能混用。所有Bot派发，包括停止和原请求答复，均能通过 `operation`查询原键；配置变化不使旧回执失效。只有PTY启动合同提供固定模型参数的引擎才能创建TUI Bot。

`session_create`使用`chat_kind:side|home`区分旁支和新的主聊天；未指定时创建旁支，首个聊天自动成为主聊天。替换主聊天须提供确切`expected_home_session_id`，旁支可固定本次`execution`，不修改Bot默认配置。Core在原Bot目录保存客户端所属的主聊天引用、聊天序号、标题和标题修订；`sessions`返回`home_session_id`、`chat_catalog_revision`及各会话真实`is_home/title/chat_revision`，分页可固定`expected_chat_catalog_revision`。`session_rename`用`expected_chat_revision`执行CAS；主聊天固定名称，旁支的原标题不随列表位置改变。标题元数据不获得作品权限或原生输入权。

主聊天替换保存确切旧引用、停止／创建阶段与各自固定宿主操作键；旧停止核验成功后才派发新建，创建受理后才发布新引用。`operation`沿原阶段核对回执并继续尚未派发的后续步骤，不重发未知阶段；配置、生命周期、执行策略及作品范围变化时保留原回执并阻止新建。既有记录的展示序号在原事务中补齐，不推测创建时间、不改变线程或原角色快照。

`sessions.read`与 `bots.session_read`的 `format`默认为 `text`，按原输出分页；`conversation`返回有界消息与工具投影，保留原身份、角色、状态和显示文字，并回读原草稿。`complete`、总消息/工具数与原文本读取入口明确省略范围。BotGUI复用普通聊天组件，只通过Bot动作发送及答复；投影不复制原生存储、授权或作品事实。

`conversation.tools`保留原协议的`server/name`；`conversation.receipts`读取同一会话MCP中继保存的完整回执，`total_receipts/receipts_complete`标记预算省略，不从任意协议文本生成回执。Bot读取与派发均由宿主核对Core交付的原角色及WorkRef。桌面的Bot成果适配只读取原`session_id/bot_ref/generation`，再复用普通会话的Core成果核验与领域导航；它不是新的作品存储或公开写入口。

Bot的 `session_draft`沿原会话、代次和operation_key保存草稿，停用或配置变化仍允许本客户端保留草稿，原工作区范围及执行策略继续核验。草稿保存不发送、不启动引擎，关闭及切换会话先核对本次保存；读取原草稿不变成新投递。

Codex的`commands`／`session_commands`读取当前连接的技能目录，GUI与受管TUI共用原App Server适配，首项刷新、后续页固定`catalog_revision`，每页最多64项并受返回字节预算约束；不支持、空目录与读取失败分别表达。`draft`／`session_draft`及`send`／`session_send`可携带`skill_refs`固定原名称和路径，保存不读取文件或启动模型；发送前由原Codex连接重新核对已加载技能并生成结构化`skill`输入。非Codex或TUI请求携带技能选择时拒绝，错误路径与已移除技能在投递前拒绝；拒绝不制造结果未知，已写入引擎但回执未知仍沿原键查询。

`bots.session_command`固定`command_name`、`command_arguments`、`command_revision`及原`session_id/generation/operation_key`，复用Bot派发账本、固定角色配置和执行策略锁。宿主验证原生协议实际报告的目录及修订，命令不经普通请求角色前缀拼接；普通`sessions.command`仍拒绝写入Bot会话。GUI历史回忆只投影当前原消息，文字键入及候选补全只更新原草稿，不创建领域动作或新线程。

Codex的`command`／`session_command`对clear与compact核验适配器宿主目录，继续使用相同原会话和操作字段；不是外部引擎的slash文字透传。`read`／`session_read`的`command_catalog`给出宿主目录修订及实际可用命令，技能分页目录仍独立固定。clear固定原上下文并提交边界，compact的受理回执不等于完成，参数和附加来源在派发前核验。桌面`command_operation`查询同一会话的原记录，CLI／MCP及Bot通过既有`operation`核对原派发；恢复不得再次调用压缩。普通发送、草稿、模型选择、表面切换及Bot固定配置分别遵守现有围栏，clear不取得新的作品权限。

已握手支持目标时，同一命令入口接收`goal`的明确目标或`pause|resume|clear`参数，分别映射原生目标设置与清除；裸命令只由GUI进入输入模式，不执行空目标。机器`command_catalog`仅发布可调用动作，GUI的model／effort弹层动作不混入机器执行目录。goal的暂停与清除可在原轮次运行时执行，激活／恢复／替换仍核对原输入、待答、设置和原Bot配置；查询原操作不重发任何未知目标阶段。目标状态随原`read`／`session_read`返回，不将目标完成标成作品保存或作者采纳。

MCP会话管理通过只读`mcp`／`session_mcp`、写入`mcp_action`／`session_mcp_action`与确切登录读取`mcp_login`／`session_mcp_login`接通。读写均固定原会话、代次及Bot角色，列表按`name/environment_id`区分注册，只返回状态、工具数、来源及实际可操作能力。写入固定原操作键，启停另固定`expected_config_version`；未知通过既有`operation`或桌面`command_operation`查询，不重发。登录URL仅由明确登录的原键临时读取，不进入普通列表、会话投影或持久回执；停用／配置变化的Bot仍可读取原状态，不能派发新的MCP变更。普通会话入口继续拒绝借用Bot身份。

较长草稿通过 `draft_read`／`session_draft_read`按原版本和代次分页读取，默认每页4000个UTF-16单位，最多16000；跨页版本变化拒绝拼接。`conversation`的 `draft_read`入口标明完整读取方法，不把截断或省略的文字当完整恢复。

电脑观察固定PID、进程启动身份和系统window_id；树与OCR有界，安全输入不回读值，截图通过MCP image块返回。快照引用固定客户端、session_id、摘要和TTL，冻结查询不能证明当前窗口。动作前重新读取目标，变化时拒绝。派发前记录意图，原生接受、输入事件投递和观察匹配分开；未知目标围栏跨客户端生效，接管只冻结新动作，不把未知改为成功。恢复重新观察并保留原操作，不能自动重放。

`permissions`同时返回`session_locked`，读取不申请系统权限。原生适配器在窗口读取、截图及启动／动作前检查当前Mac会话；锁屏返回`screen_locked`和解锁说明，尚未派发时`dispatch_started:false`，已有副作用时继续保留未知结果及原键。锁屏不阻断权限状态、应用目录、原操作或冻结快照的读取；解锁后的动作须沿原规则重新观察，不自动重发。

三个外部执行动作的`capabilities`均为只读能力发现，复用共享只读排队和结果投影。MCP完整Schema超过返回预算时先返回能力摘要与固定摘要的后续读取，按原JSON pointer读取所需字段；总动作的写入声明不妨碍该只读分支。此例外只覆盖确切`capabilities`方法，配置、启动、派发和其他方法不能借结果投影重做写入。

本机auto/confirm复用设置Owner的策略锁；引擎审批、系统权限、费用和作者决定保持独立。准确动作及参数以当前安装版发现为准，未接通的能力明确失败关闭。MCP工具为 `hetu_sessions`、`hetu_bots`、`hetu_computer`；CLI的session/bot/computer request只是同一动作的简写。

当前外部执行的confirm写入缺少可信决定交付通道，因此拒绝新配置、启动、发送和电脑动作；读取、查询原操作、停止与交给作者接管仍可执行。不能通过自报批准或切换执行模式代替所需决定。电脑动作适配当前为macOS，其他平台按实际能力返回不可用。

## API组合的停止条件

只读目标在得到所需内容和覆盖后停止；管理、创作及交付按实际需要组合，不自动串成全生命周期。保存与原操作回读构成完成证据，模型末句、返回HTTP成功或新建对象本身不代表任务完成。

产品定位与任务分流见[01](01-产品需求PRD.md#1-产品定义)。

统一执行入口由 Core 拥有，外部宿主只传递明确工作区和 Agent 客户端。`hetu.execution.get_mode` 读取当前策略；`hetu.execution.invoke` 在 auto 直接执行单个动作；`hetu.execution.prepare`、`hetu.execution.record_confirmation` 和 `hetu.execution.execute` 组成 confirm 的集中计划；`hetu.execution.get_plan` 回读状态。计划固定工作区、策略修订、动作顺序、输入和操作键，重复请求返回原回执，未知结果只沿原计划和原键恢复。CLI、MCP、Skills 与桌面适配器共用这些动作，不自行实现第二套审批。

## 默认基础能力与视频审阅入口

`hetu.baseline.inspect`在无作品环境核对随包基础动作合同，不启动插件、不授予作品权限；CLI通过稳定call使用，MCP复用通用动作入口。基础清单由 `contracts/baseline.json` 唯一维护。

| 动作 | 用途与边界 |
| --- | --- |
| `hetu.video.media.save` | 固定当前作品分集的已导入媒体、流时基、用途及前版；原键保存，不表示选用 |
| `hetu.video.media.get` | 读取确切固定媒体及asset元数据 |
| `hetu.video.media.list` | 在当前分集分页列出固定成果；集合变化拒绝旧游标 |
| `hetu.video.feedback.save` | 保存确切媒体上的公开意见与可选半开区间，不代作者认可 |
| `hetu.video.feedback.list` | 分页读取该固定媒体的意见，新版本不继承旧坐标 |
| `hetu.video.decisions.preview` | 固定视频用途、确认／撤回、作者原话与前一决定，返回可核对预览，不写入 |
| `hetu.video.decisions.save` | 再核对原预览及CAS，记录确切认可或撤回；原操作恢复，不重写视频或文稿 |
| `hetu.video.decisions.get` | 读取确切作品／分集／用途的当前或指定历史决定，缺省明确为未记录 |
| `hetu.video.decisions.history` | 有界分页读取该槽位历史；头变化拒绝旧游标，不混合其他分集与用途 |
| `hetu.video.delivery.preview` | 核对明确选择的固定媒体，返回基础文件清单与读取依据，不宣称专业工程完整 |

写动作经现有管理方案准备、真实会话决定、原Agent执行；作者基础工作面使用独立可信窄通道。当前WorkRef、分集和素材须同属一个视频作品，错误摘要及前版跨集拒绝。固定字节读取通过 `hetu.assets.read_blob`；签名核验、技术解码、实际观看和作者认可分开表达。输入Schema为执行时唯一字段合同。

`hetu.handoffs.get`的媒体对象交接在精确作品范围内核对`media_ref`归属及固定摘要；`workflow.author_decision`指向`hetu.agent_operations.record_decision`，与准备、执行及原操作恢复共用已有合同，不以返回桌面审核作为机器执行前置。

GUI场次附加通过宿主`sceneSourceContext`调用原`documents.scene_index`，核对精确WorkRef、原文稿修订／摘要及完整场次范围，只将引用加入原会话。视频附加通过`videoSourceContext`复用`handoffs.get(view_kind="video")`核验固定分集或媒体，不混入当前作品资料及后来作者决定。两者发送前沿同一用例重验，客户端身份、会话代次、草稿保护及未知投递仍由原会话宿主管理，不新增Core动作或来源存储。

可信工作台的文稿归属集合复用原`documents.list`成功页：输入先固定当前WorkRef，返回后再次核对当前工作面，再将本页文稿记入既有集合。读过完整目录后打开任意一章不重新扫描目录；未读取或新建文稿仍沿原归属核验，失败和迟到回包不增加可操作对象。集合仅为本次工作面的读取优化，不替代Core写入的对象、版本、CAS及操作核验。

MediaDecision使用同一`auto|confirm`、固定管理方案及原操作恢复。确认／撤回的输入必须来自真实作者意图，保留`author_statement`；Agent代为执行仍以实际Agent记录，不将通用执行授权当作创作认可。预览核对确切媒体用途与分集、当前头和固定摘要，保存拒绝伪预览、旧基线、跨用途及跨媒体撤回。新媒体仅关联前版，不转移认可；返回`author_decision`投影独立于文件完整性、解码、实际观看和当前交付权利。桌面及MCP基础工作面共用可信窄用例呈现同一状态、历史与恢复，不在专业插件保存第二套认可头。

桌面文件导出复用既有私有媒体通道：打开时核对固定素材及完整摘要，分块沿同一只读句柄读取并检查文件变化，落盘后再次核对完整摘要和当前交付权利，成功才替换目标文件。公共 `hetu.assets.read_blob` 为独立有界读取，每次核验固定文件；私有句柄不进入renderer或插件。


独立小说、剧本、视频及全生命周期制作的新增合同见[第26节](#26-独立创作对象与视频用例合同)。已发布动作以实际能力目录及`contracts/`为准，设计用例名称不自动成为可调用工具。

API为共享应用用例合同，供Electron GUI、独立CLI、MCP、插件和局部页面适配；现有原生GUI／Swift CLI作为迁移对照。V1不引入必装HTTP后端，桌面使用JSON-RPC 2.0私有stdio，传输与信任边界见[39](39-Electron与插件优先重构架构.md)。Node.js 页面通过受限本机 IPC 消费白名单用例，不能绕过 Core 直接写文件。领域见[28](28-领域设计与边界上下文.md)，字段语义见[29](29-数据字典与Schema设计.md)。

本章定义产品设计面；调用方仅使用当前构建能力发现实际发布的动作。专项设计或 Schema 文件的存在不表示动作已经实装。

创作任务的 `target_ref` 是固定目标文档引用（`document_id`、`revision_id`、`sha256`），与上下文读取及可改选区分开。准备时校验文档类型、修订及摘要；提交仍产生独立参考稿。`drama.episodes.get` 返回 `manuscript` 阅读投影：作者稿固定引用、是否有正文、写作／定稿状态、关联任务及其最新提交和未提交参考稿的精确引用。投影不复制内容、不改变历史；调用方沿返回的 draft 或 working 引用读正文。读取失败必须作为错误显示，不能退化成“暂无内容”。

## 1. 入口、权限与版本

| 入口 | 可调用范围 | 身份来源 |
| --- | --- | --- |
| macOS／Windows GUI | 用户授权的完整人工任务 | 本机可信窗口、系统访问与作者会话 |
| 独立CLI人工交互 | 同一核心任务，支持交互确认 | 控制终端与本机作者会话 |
| MCP Agent | 获权查询、协作候选维护、资料草稿、派生结构、报告、受限交付 | 已批准的 Server 上下文，非 clientInfo 自报 |
| MCP Apps | 当前任务查询、候选选择、批注和采纳意图 | 宿主桥接及范围授权；不授予定稿、正式封面选用或设定写权限 |
| 本地 Node.js 页面 | 配对会话中的单任务查询、选择与意见 | 原生作者配对的短期会话；浏览器点击不充当作者批准 |

业务请求不能指定用户角色、作者批准、任意根目录或系统凭据。上下文在入口组装时取得能力，Core 每次操作重新验证；同 OS 用户恶意程序绕过受管入口的限制按18如实说明。

API 动作使用 `hetu.<domain>.<verb>`，每个动作有独立 `contract_revision`。AXI 封装版本、领域 Schema、MCP 协议和 ABI 版本独立声明。能力发现返回当前构建实际支持的动作、输入输出、effect、限额与不可用原因。

## 2. 调用封装

以下是共享应用层用例调用格式（C ABI直接承载，桌面RPC的params承载），不是新增的 AXI 交换文档类型；CLI／MCP 的公开结果为 AXI result。

```json
{
  "action": "hetu.drafts.submit",
  "contract_revision": "1",
  "input": {
    "package": "novel",
    "source_format": "markdown",
    "title": "第一章草稿",
    "content": "林舟推开门。",
    "blueprint_revision": 7,
    "operation_key": "draft-submit-001"
  }
}
```

每个输入 Schema 默认 `additionalProperties=false`，拒绝拼错字段、非法枚举、过大内容和未知合同修订。缺必填上下文返回明确错误；不能默认选最近项目、最新设定集或第一个同名人物后写入。

## 3. 读写与公共前置

- 所有写入具有 operation_key；规范化固定输入排除操作键，不排除版本和业务参数，按27／14的规则计算摘要。
- 重授权 → 持久原键查询 → 同输入重放／异输入冲突 → 仅首次请求做 CAS／业务校验 → 可恢复事务 → 回执。
- 修改已有对象必须提供 expected_revision 与 expected_sha256，或对应不可变 base_revision_id；正式 Schema 明确每个动作采用哪种。
- 本次批准绑定动作、对象、固定输入摘要与有效期；数据变化不得沿用原批准。
- 读取同样核验范围；操作键和资源 ID 不是 bearer 授权。
- `save_result=false` 等预览路径无业务写入；保存结果的 effect 与幂等条件单独声明，不使用“只读”标签掩盖落盘。

## 4. 工作区与设定集动作

| 动作 | 输入 | 结果 | 限制与失败 |
| --- | --- | --- | --- |
| `hetu.workspaces.create` | 作者选定路径、title、packages、operation_key | workspace_id、创建文件摘要 | 人工入口；非空目标不覆盖；创建不自动 Git init |
| `hetu.workspaces.open` | 作者选定路径、requested_mode | 格式、权限、恢复状态、上下文句柄 | 路径本机可信入口输入，不经 MCP 暴露任意打开 |
| `hetu.workspaces.get` | 空对象 | 工作区配置、`properties={schema_version,workspace_id,created_at,updated_at}`、包、覆盖与 `access.write_available` | 时间未知为 null，读取不更新时间；使用入口已授权 scope；写入者存在时仍可查询，是否可写仅为即时状态，保存仍检查锁与修订 |
| `hetu.workspaces.list` | 空对象 | 当前授权工作区、同一 properties 与包配置 | 对应 MCP list_workspace；不扫描其他作品，正文目录独立查询 |
| `hetu.blueprints.get` | work_ref?、revision?、sha256? | initialized、binding、完整设定集及摘要 | 对象模式读取自身设定；尚未建立返回 initialized=false；sha256 必须同时给 revision，固定读取时核对两者；有 work_ref 时摘要不得跨对象；无 work_ref 且无 sha256 的旧根模式保留原义 |
| `hetu.blueprints.initialize` | work_ref、operation_key | 独立空设定、归属及固定摘要 | 仅缺自身设定的旧剧本／视频；可信作者或获批固定方案执行，不复制原著 |
| `hetu.blueprints.preview_change` | work_ref?、expected、typed_changes[] | 引用影响、差异、阻断与警告 | 无写入；不接收任意脚本／路径 patch |
| `hetu.blueprints.save` | work_ref?、expected、typed_changes[]、operation_key | 新 revision、摘要、影响引用 | 可信作者或获批固定方案，必须未锁定；拒绝借 changes 改锁／身份 |
| `hetu.blueprints.lock` | expected、reason?、operation_key | 新修订、锁状态 | 作者确认；检查当前内容完整性 |
| `hetu.blueprints.unlock` | expected、reason、operation_key | 新修订、解锁审计 | 作者明确操作；不改变 Agent 能力 |
| `hetu.blueprints.apply_suggestion` | suggestion_ref、expected、author_changes、operation_key | 采纳记录、新设定集修订 | 仅作者；源证据过期／歧义先处理 |

typed_changes 是受限的实体新增、字段更新、归档、引用迁移和删除联合类型。删除有被引用项时阻止，迁移先预览。建议草稿不是待执行命令，作者选取后才形成合法变更。

对象模式 `expected` 同时携带 `blueprint_id,revision,sha256`，锁定和解锁也携带相同 `work_ref`。任务设定来源使用 `kind=blueprint,work_ref,blueprint_id,revision`，可固定 sha256；由 Core 核验并保存完整摘要。图片实体引用同时固定 `work_ref,blueprint_id,blueprint_revision,entity_ref`，必须属于候选声明的输入来源。文档、参考稿和任务列表接受可选 `work_ref` 筛选，旧任务按明确目标或固定小说资料识别归属，不按题名猜测。筛选字段不是授权；精确对象管理范围仍由 Core 独立校验。

实体操作为 `upsert_character|upsert_faction|upsert_location|upsert_event|upsert_world|upsert_rule`，携带完整 `entity`；移除为 `remove_entity`，携带 `entity_ref`。归档使用有 archived 字段的实体 upsert；引用迁移与其他实体变更一并提交。批次内同一实体只允许一次操作，允许引用同批新建实体，整批完成结构、引用、来源、时间和事实校验后再写入。预览返回 impact.changes 与候选设定修订，无业务落盘。

## 5. 正文、草稿与导入

### 小说作品与卷章

以下动作为运行目录中的作品管理入口，输入以 [Novel Schema](../contracts/schemas/novel.schema.json) 为准。书库登记属于本机客户端，不通过 MCP 向 Agent 提供所有作品的位置。

| 动作 | 输入 | 返回与约束 |
| --- | --- | --- |
| `hetu.novels.get` | 空对象 | `initialized, novel, revision, sha256`；未初始化返回空资料，不自动迁移 |
| `hetu.novels.initialize` | metadata、operation_key | 作者显式初始化，只收录既有小说章节，保留正文修订 |
| `hetu.novels.update` | expected、metadata、operation_key | 作者保存资料；expected 同时核对 revision 与 sha256 |
| `hetu.novels.save_structure` | expected、volumes、chapters、operation_key | 作者保存目录；稳定章节身份与正文绑定不可改变；章节完整且分组连续 |

`metadata` 包含 `title, author_name, synopsis, genre, language_tag, status`；状态为 `planning|writing|completed|archived`。目录数组定义顺序，分卷包含 `volume_id, title`，章节包含 `chapter_id, document_id, volume_id`，未分卷使用 `null`。作者创建 `novel_chapter` 或采纳候选建立新章时原子追加目录，参考稿接收或通过审核不自动创建章节，原操作重放不重复创建；大纲与剧本不进入小说章节目录。

### 正文与草稿动作

| 动作 | 输入 | 结果 | 限制与失败 |
| --- | --- | --- | --- |
| `hetu.documents.create` | kind、title、source_format、content、language_tag?、operation_key | 新文档与首个不可变修订 | 仅作者；普通新稿不自动批准 |
| `hetu.documents.list` | work_ref?、kind?、query?、include_revision_ref?、limit?、cursor? | 文档摘要与修订指针、next_cursor；按需包含current_revision_ref | 精确作品授权必须指定获权 work_ref，默认50条、最多200条；query只按标题忽略大小写匹配，空值不过滤。include_revision_ref仅为返回页核验当前正文并给出修订／摘要／字节数，不返回正文。显式分页绑定授权、对象、过滤条件与目录快照。既有作者入口未传分页参数时保留完整目录 |
| `hetu.documents.get` | document_id、revision_id? | document、revision、content、顶层派生work_ref | 默认当前修订必须在结果明确，固定引用优先；work_ref沿Core已有小说／分集归属解析，无归属为null，不改持久记录或历史摘要 |
| `hetu.documents.save` | document_id、base_revision_id、source_format、content、operation_key | 新 revision_id、sha256、当前指针 | 作者编辑入口；不自动批准；基线冲突不覆盖 |
| `hetu.documents.preview_import` | inline_source 或作者选择的 file_path、format、profile | 固定文件摘要、转换预览与损失报告 | 机器提交文件字节，作品授权不能读取任意本机路径；不执行宏 |
| `hetu.documents.import` | preview、kind、title、language_tag、volume_id?、acknowledgement、operation_key | ImportRecord、文档及修订 | 作者确认或获批固定管理方案；核验原字节，保留非定稿状态与原键恢复 |
| `hetu.documents.import_batch` | expected、items[1..32]、acknowledgement、operation_key | documents、novel、revision、sha256 | 每项含 source、title、language_tag、volume_id；同批原子导入全部原稿和目录，一项失败不公开部分章节 |
| `hetu.documents.preview_export` | revision_refs、profile、format | 固定正文修订、格式转换预览与损失报告 | 仅作者；不创建最终文件 |
| `hetu.documents.export` | preview、acknowledgement、operation_key | 新文件、摘要、转换报告 | 仅作者确认固定预览；受限导出根；原键恢复 |
| `hetu.drafts.submit` | package、source_format、content、blueprint_revision、operation_key、目标或新稿信息 | draft_id、operation、diagnostic_state=not_requested | 新稿需title；修改需target_document_id＋base_revision_id |
| `hetu.drafts.get` | draft_id | 正文引用、状态、来源、审核与诊断引用 | 不返回隐藏内部批注 |
| `hetu.drafts.list` | state?、package? | 获权草稿摘要 | 不宣称列表为空就是没有未授权草稿；分页待审查询使用 reviews.list |
| `hetu.annotations.add` | source_ref、body、visibility、operation_key | annotation_id | 绑定确切修订；外发范围显式 |

创作任务默认通过 drafts.submit 或 working_copies 交付参考稿。作者明确要求保存指定正文时，由管理固定方案持有完整差异、基线与真实会话决定后执行 documents.save；普通任务不能直接覆盖正文。草稿提交与诊断是独立动作；需要检查时调用 reviews.validate，不能把接收成功解释为诊断通过或已定稿。

## 6. 抽取、骨架、对比与校验

| 动作 | 输入 | 结果 | 限制与失败 |
| --- | --- | --- | --- |
| `hetu.plot.extract` | document_revisions[]、blueprint_revision、options、save_result、operation_key? | 节点候选、来源、覆盖、可选保存 ID | 保存需原键；预算耗尽返回 partial |
| `hetu.plot.list` | document_id?、limit?、cursor? | 剧情修订摘要与 next_cursor | 游标绑定工作区、筛选与索引快照；变化后重新查询 |
| `hetu.plot.get` | plot_revision_id | 节点与边的固定修订、stale、stale_reasons | 不能混入后来人工校正；partial 修订仍返回 partial |
| `hetu.plot.correct` | plot_revision_id、corrections[]、operation_key | 新 plot_revision_id、父修订与当前性 | 仅作者；确认实体／时序或补标节点、编辑连线 |
| `hetu.drama.build_skeleton` | plot_revision_id、blueprint_revision、episode_options、operation_key | skeleton_id、revision、缺项、来源 | 新候选，不覆盖现有人工稿 |
| `hetu.drama.get_skeleton` | skeleton_id、revision? | skeleton、sha256、is_head、stale、stale_reasons | 省略 revision 读 head；指定时核验历史原始证据 |
| `hetu.drama.list_skeletons` | plot_revision_id?、limit?、cursor? | skeletons、next_cursor | 列出独立候选及其固定修订；快照游标 |
| `hetu.drama.edit_skeleton` | skeleton_id、expected、typed_changes[]、operation_key | 新修订及影响 | 作者结构编辑；保留稳定场景 ID |
| `hetu.drama.compare` | source_revisions、skeleton_ref、save_result、operation_key? | comparison、saved、stale、stale_reasons | 结构映射对比，不判断对白语义或自动回写原著 |
| `hetu.drama.get_comparison` | comparison_id | 固定 comparison、saved、stale、stale_reasons | 核验来源、骨架、摘要及差异结果 |
| `hetu.drama.list_comparisons` | skeleton_id、limit?、cursor? | comparisons、next_cursor | 同一骨架的固定报告；快照游标 |
| `hetu.drama.create_script` | skeleton_ref、title、language_tag、operation_key | document、revision、mapping、stale、stale_reasons | 仅作者；独立 Fountain 结构正文和固定映射，同事务保存；不定稿 |
| `hetu.drama.get_script_mapping` | document_id | mapping、current_revision_id、stale、stale_reasons | 读取初稿映射；核验固定正文、骨架、摘要和标题范围，不迁移到新正文 |
| `hetu.validation.run` | plot_revision_id、rule_set_version、options、save_report、operation_key? | report、saved、stale、stale_reasons、dispositions | 固定剧情所引用的正文与设定修订；保存需原键 |
| `hetu.documents.validate` | document_ref、plot_options、validation_options、operation_key | document_ref、document、report、reference、saved、stale、dispositions | 仅作者；直接检查当前已保存正文，同事务保存剧情与报告，不创建 Draft；保留 partial 覆盖 |
| `hetu.reports.list` | plot_revision_id?、limit?、cursor? | reports、next_cursor | 默认 50、最多 200；游标绑定查询快照 |
| `hetu.reports.get` | report_id | 原报告、reference、计算出的 stale 原因与处置历史 | 内核返回固定报告及当前处置摘要；部分报告返回 partial |
| `hetu.findings.disposition` | report_id、finding_id、expected_inputs、expected_disposition_revision、disposition、reason、operation_key | disposition_record | 仅作者；CAS、原键恢复，完整性错误不可豁免 |

`episode_options` 只接受 `episode_start_node_ids`，默认为空数组。锚点需属于未排除的固定输入节点，按原著顺序排列且不重复；不接受自然语言指令或隐式片长推断。`blueprint_revision` 必须等于输入剧情绑定的设定集修订，摘要由内核核验。

骨架创建与编辑响应均为 `skeleton, sha256, stale, stale_reasons`。[创建输入](../contracts/schemas/drama-build-input.schema.json)、[编辑输入](../contracts/schemas/drama-edit-input.schema.json)与[骨架资源](../contracts/schemas/drama-skeleton.schema.json)是确切机器合同。`expected={revision, sha256}` 只接受客户端已经读取的 head；原键重放先于 CAS，不会因后续修订增加而丢失原回执。

作者结构变更为闭合操作：`update_scene, move_scene, split_scene, merge_scene, set_scene_nodes, remove_scene, add_scene, split_episode, merge_episode, move_episode, update_episode, add_episode`。位置 `index` 为操作执行时目标数组的零基位置；移动场次先移出再插入，跨集同样适用。拆分锚点必须在本集／本场且不能是首项；合并只向后合并相邻集／场。一个请求中的操作依次执行，最终统一校验和事务保存，失败不发布部分修订。空集在整个操作序列完成后移除。

[对比输入](../contracts/schemas/drama-compare-input.schema.json) 的 `skeleton_ref` 包含 ID、确切修订与摘要；`source_revisions` 每项包含 `document_id, revision_id, sha256, source_format, size_bytes`，需按骨架的输入文档顺序提供同一组文档。与基线不同的修订明确产生 `stale_source`，不会让旧节点悄悄关联新文本。`save_result=false` 禁止操作键且不落盘；`true` 必须提供原键。[报告](../contracts/schemas/drama-comparison.schema.json)与当前性分开，输入部分覆盖仍返回 `partial`。列表默认 50、最多 200，游标绑定工作区、筛选和索引快照。

[建立剧本输入](../contracts/schemas/drama-script-input.schema.json) 必须明确骨架修订与摘要；标题由 Agent 按作者目标准备，允许手动调整，`language_tag` 只接受 `zh-CN|en`。结构渲染保留未知字段，不能直接表示的标题／地点返回 `hetu.format_unrepresentable`，输出预算超限返回 `hetu.budget_exceeded`；写入受原键重放与明确执行授权保护。来源为部分剧情时，创建与映射读取继续返回 `partial`。历史基线允许建立独立文档并明确返回 stale；不更新或覆盖现有剧本。

剧本映射当前性先继承固定骨架的来源原因，再检查 `skeleton_changed` 与 `script_changed`；后者携带当前正文修订。报告中的范围、quote 和 scene ID 始终属于固定初稿。界面切换语言不改变 `language_tag`、正文或映射；新文档的模板语言由作者明确选择。

剧情输入的确切字段由[提取 Schema](../contracts/schemas/plot-extract-input.schema.json)与[校正 Schema](../contracts/schemas/plot-correct-input.schema.json)定义。`document_revisions` 每篇文档只接受一个固定修订，核验 `document_id, revision_id, sha256`；`options={}` 使用机器合同默认预算。`save_result=false` 禁止传操作键且不落盘；`true` 必须传原键。响应 data 为 `plot, saved, stale, stale_reasons`。

`update_node` 改变分类、确认关联、日夜、核对状态及可选结构 `annotation`，不能改原始来源；`add_node` 必须提供固定输入原文的精确 SourceRef；`add_edge` 需给出端点、关系与原文证据；`remove_edge` 指定稳定边 ID。校正不切换输入设定或原文修订，过期结果可保留分支校正；重新提取创建独立结果。`partial` 可能已经持久化，自动化入口必须先读取覆盖与原操作回执。

诊断机器输入见[执行 Schema](../contracts/schemas/validation-run-input.schema.json)；`save_report=false` 禁止操作键且不保存报告、索引或回执。`save_report=true` 必须提供原键，部分报告也保留同键回执；重复请求不重新分配报告。规则集版本、语境、证据前提和预算见[引擎规范](08-剧情抽取与一致性引擎.md)。处置的 `expected_inputs` 必须等于报告 `input_snapshot`，首次处置修订为 0；更新时使用最近返回的修订。报告读取不静默合并新校正或新设定。

## 7. 审核与素材

| 动作 | 输入 | 结果 | 限制与失败 |
| --- | --- | --- | --- |
| `hetu.drafts.submit_current` | document_id、base_revision_id、blueprint_revision、skeleton_ref?、operation_key | 独立待审草稿 | 仅作者；当前已保存修订 CAS；结构剧本必须引用骨架 |
| `hetu.reviews.begin` | draft_id、expected_draft_revision、operation_key | draft | 仅作者；既有无锚点草稿在此绑定固定证据 |
| `hetu.reviews.list` | state?、cursor?、limit? | reviews[]、next_cursor | 固定列表快照游标，列表变化后重新查询 |
| `hetu.reviews.get` | review_id或draft_id、report_limit?、report_cursor? | draft、content、input_snapshot、stale、stale_reasons、decisions、reports、reports_next_cursor、baseline、evidence_ready | ID 二选一；报告默认20条，最多50条；Agent投影移除私密批注 |
| `hetu.reviews.validate` | draft_id、expected_draft_revision、plot_options、validation_options、operation_key | report、saved、stale、stale_reasons、dispositions | 固定草稿与设定；同事务保存剧情与报告；partial原键可查 |
| `hetu.reviews.decide`，合同修订2 | draft_id、expected_draft_revision、input_snapshot、report_refs[]、decision、comments、private_comments?、coverage_acknowledgement?、operation_key | review、draft | 仅作者；只记录参考稿决定及审计，不设置正文定稿，不接受调用方例外列表 |
| `hetu.drafts.preview_adoption` | draft_ref、target_ref、new_document、selected_ranges[] | preview、content、baseline | 仅作者；固定候选／提交基线／当前稿；不写正文，不自动合并过期 patch |
| `hetu.drafts.adopt` | preview、operation_key | document、revision、adoption | 仅作者；重算完整预览，同事务保存来源和写作稿，定稿不变 |
| `hetu.documents.preview_finalization` | document_ref、expected_finalization_ref、report_refs[]、comments、coverage_acknowledgement | preview、content | 仅作者；返回固定快照、eligible 与 blocker，对象是已保存正文，可无 Draft |
| `hetu.documents.finalize` | preview、operation_key | document、finalization | 仅作者；重算完整预览，对固定修订独立确认，不创建不同正文或 Git 副作用 |
| `hetu.documents.withdraw_finalization` | document_id、expected_finalization_ref、reason、operation_key | document、finalization | 仅作者；只能撤回当前持有者，历史与当前稿保留 |
| `hetu.documents.lifecycle` | document_id | document、adoptions[]、finalizations[] | 仅作者；核验归属、摘要链与正文历史后返回，不能把缺失记录当空历史 |
| `hetu.cues.list` | work_ref?、kind?、document_id?、include_archived?、cursor?、limit? | cues摘要、next_cursor | 精确作品连接必传同一work_ref；默认排除归档，游标绑定作品、身份、筛选与快照 |
| `hetu.cues.save` | work_ref?、cue_id?、expected?、kind、title、description、narrative_refs[]、asset_refs[]、archived、operation_key | cue、sha256、stale_sources、assets | 作者或已批准的固定管理方案；已有cue需CAS，作品归属与类别不变，全部引用核验同作品 |
| `hetu.cues.get` | cue_id、revision? | cue、sha256、is_head、current_revision、stale_sources、assets | 固定正文与素材修订；过期状态单独返回 |
| `hetu.assets.inspect` | work_ref?、file_path或inline_source | original_filename、sha256、size_bytes、kind、media_type、extension、validation | 精确作品连接必传同一work_ref且只能inline_source；作者选定文件可走路径；只识别签名，不落盘 |
| `hetu.assets.import` | work_ref?、file_path或inline_source、expected_file、title、source、rights_status、redistribution_allowed、rights_statement、operation_key | asset、sha256、delivery_eligible、media_verified | 作者或已批准的固定管理方案；精确连接必须固定work_ref及inline_source；流式复制并核对摘要，无URL下载 |
| `hetu.assets.update` | work_ref?、asset_id、expected、title、source、rights_status、redistribution_allowed、rights_statement、operation_key | asset新修订、sha256、delivery_eligible、media_verified | 作者或已批准的固定管理方案；CAS，work_ref如提供须与不可变owner一致；媒体原字节不变 |
| `hetu.assets.get` | asset_id、revision? | asset、sha256、current_revision、current_rights_status、is_head、delivery_eligible、media_verified | 流式核对媒体；历史许可不能绕过当前撤回 |
| `hetu.assets.list` | work_ref?、kind?、rights_status?、cursor?、limit? | assets摘要、next_cursor | 精确作品连接必传同一work_ref；列表不加载媒体，media_verified=false |

参考稿 `decision=approved` 与正文定稿分开。采纳预览固定作者选区、目标及实际差异，adopt 在锁内重验；候选 Apps／网页只能保存选择和意图，正式采纳在可信客户端作者入口确认。定稿接口存在不意味着模型可调用，不能用模型传入的批准布尔值或候选页面点击绕过作者权限。

采纳、正文检查和独立定稿的精确输入统一见[文档生命周期 Schema](../contracts/schemas/document-lifecycle.schema.json) 的 `$defs`。`document_ref={document_id,revision_id,sha256}`；`draft_ref={draft_id,revision,sha256}` 中的 revision 固定参考稿状态修订，sha256 固定其内容。修改已有文档使用非空 target_ref 且 new_document=null；新建文档使用 target_ref=null，new_document 包含作者确认的 `title,volume_id,novel_expected`。新小说章节的 novel_expected 固定目录修订及摘要，volume_id=null 明确表示未分卷，不使用 drama_project_ref。剧本的 volume_id 和 novel_expected 均为 null；具有明确作品归属的剧本参考稿必须提供同作品的 `drama_project_ref={project_id,revision,sha256}`，以项目 CAS 原子创建正文、分集和目录。未归属历史剧本保留省略该字段的旧合同；客户端新旅程必须明确项目，不按标题猜归属。已有或新建目标均核验参考稿已知的 WorkRef，跨作品采纳失败关闭。

每个选区为 `{source,target,replacement?}`，source 与 target 各自是固定文本上的 UTF-8 半开范围及 quote。来源不得为空或重叠，目标不得重叠或重复使用同一插入点；空目标允许插入。未提供 replacement 时使用来源切片，提供时保存作者改写后的确切字符串。限制为1～100个选区；整稿采纳同样明确源范围和目标范围，不以空数组表示全选。被驳回、要求修改或已接替的参考稿不能直接采纳，应先回到相应审核／返工流程。

预览是服务端产生的完整 envelope。采纳 preview 包含 `request,snapshot,result_sha256,sha256`；定稿 preview 包含 `request,snapshot,eligible,blocker,sha256`。preview.sha256 对去掉自身 sha256 字段的 envelope 按 JCS 规范化后计算；它区别于持久文件原始字节摘要，也不是作者授权凭据。调用方原样保存并提交 preview，不自行拼 snapshot、只传摘要或修改选区；改变任何选项先重新预览。写操作在重授权及原键查询后重算并比较完整预览，过期或不一致则整次拒绝。

独立定稿的 `report_refs` 每项含 `report_id, sha256, dispositions_sha256`，报告必须覆盖所确认正文确切修订及固定设定，不能沿用采纳前候选的报告冒充当前检查。部分覆盖或未知前提要求非空 `coverage_acknowledgement`；`certain/error` 仅允许规则准许且已记录的具体 `accepted_exception`。私密批注只在作者投影返回，例外由已核实处置提取。

已保存报告的查询与检查结果由内核返回 `reference={report_id,sha256,dispositions_sha256}`；预览中未保存的报告 reference 为 null。调用方使用读取时返回的完整引用，不对重新编码的 JSON 自算摘要。问题处置更新后重新读取报告引用，并重新预览定稿。

定稿预览必须显式传入 comments 和 coverage_acknowledgement，不需要覆盖说明时后者可为空；确认定稿时 comments 不能仅含空白。首次定稿的 expected_finalization_ref=null，后续使用 `{finalization_id,sha256}` 固定当前持有者。report_refs 为1～50项，确认时重验报告和处置摘要。采纳及定稿写入的通用 operation 位于结果封装中；adoption／finalization 各返回 `{record,reference}`，reference 固定新记录 ID 和原始字节摘要。历史与指针字段见[29第5.1节](29-数据字典与Schema设计.md#51-采纳与独立定稿记录)。

参考稿审核的 withdrawn 只撤回该次候选决定，不清除正文定稿。撤回定稿使用独立 withdraw_finalization，仅修改仍由该记录持有的指针。并发采纳及定稿各自检查目标 CAS。返工保留包、格式、目标和父稿，新候选不覆盖原内容。音乐／视觉候选不能通过文本采纳建立正式章节。

参考稿决定采用 `contract_revision=2`，其记录采用 schema_version=2.0.0；生命周期动作的合同修订与记录版本分别声明。新请求使用能力目录公布的修订，不得通过指定旧修订请求已经废止的副作用。历史决定和原操作仍按自身版本读取；同键跨合同修订不转换为一次新执行。

素材与线索输入由 [Media Schema](../contracts/schemas/media.schema.json) 对应 `$defs` 定义，能力发现返回完整可独立解析的输入合同。`expected_file={sha256,size_bytes}`，`expected={revision,sha256}`；所有媒体写动作保留原键，成功后重放不依赖外部原文件仍存在。单文件上限 2 GiB，禁止可执行文件、符号／硬链接、设备与空文件。来源 URL 不含凭据、查询或片段，界面不自动移除参数后冒充原地址。列表默认50项、最多100项，单次枚举最多10000条；历史链单次核验最多1000条。

### 7.1 小说封面与外部 Skill

封面动作 `hetu.covers.get`、`hetu.covers.inspect_file`、`hetu.covers.preview_prompt`、`hetu.covers.create_request`、`hetu.covers.list_requests`、`hetu.covers.list_candidates`、`hetu.covers.import_preparation`、`hetu.covers.list_preparations`、`hetu.covers.select` 的输入、输出、权限和恢复以[34](34-小说封面与Agent协作.md)为专项合同，机器输入见 [BookCover Schema](../contracts/schemas/book-cover.schema.json)。预览和文件检查无导入副作用；请求创建保留原键；候选只核验本请求最多4张图片；请求和筹备导入列表独立分页；筹备转入与正式选用分开；选用为作者 CAS 事务。

外部 `hetu-cover` Skill 读取请求并写入固定 inbox，不需要增加图像生成工具。核心不代理图像 API；候选回执不具有作者身份，也不能调用选用操作。

## 8. Git、Bundle 与恢复

| 动作 | 输入 | 结果 | 限制与失败 |
| --- | --- | --- | --- |
| `hetu.git.status` | 空对象 | initialized、head、changes、state、repository_instance | 仅当前工作区，不发现父仓库；HEAD→工作树，保留原 index |
| `hetu.git.diff` | path | head、before／after、摘要、mode、大小、binary／truncated | 受管相对路径；私密审核原记录仅作者可读 |
| `hetu.git.log` | limit?、cursor? | commits、head、next_cursor | 默认30，最多100；游标绑定HEAD |
| `hetu.git.init` | branch、operation_key | 当前仓库状态 | 仅作者；不自动提交或联网 |
| `hetu.git.snapshot` | phase、operation_key；prepare: expected_head、message、author、selected_paths?；execute: snapshot_id | 固定 snapshot／pending，或 commit_id 与排除项 | prepare 与 execute 分别幂等；执行需本机批准 |
| `hetu.git.approve_snapshot` | snapshot_id、snapshot_sha256、operation_key | approval_state、expires_at | 仅作者；固定摘要、仓库实例、所选字节与HEAD |
| `hetu.git.get_snapshot` | snapshot_id | 固定快照与摘要、当前性、批准状态及可空 execution | 核验快照与当前仓库实例；不接受分页字段 |
| `hetu.git.list_snapshots` | limit?、cursor? | 分页快照摘要与 next_cursor | 默认50，最多100；固定列表游标 |
| `hetu.git.snapshot_diff` | snapshot_id、path | 固定差异、snapshot_sha256 | 路径须属于该快照；HEAD或文件变化拒绝 |
| `hetu.git.branch_create`／`switch` | 分支名、起点／目标、expected_head、operation_key | 实际分支／HEAD | 作者确认；保护脏工作树 |
| `hetu.git.merge` | phase、source_ref、expected_head、resolution_ref?、operation_key | 冲突预览／已验证合并结果 | 三方人工解决，JSON引用再校验 |
| `hetu.git.fetch`／`pull`／`push` | remote_ref、branch_ref、expected_refs、operation_key | 实际远端／本地证据或unknown | 明确单次授权，禁止强推；秘密不入参数 |
| `hetu.bundles.preview` | selection、profile、reading_formats? | 固定修订、文件清单、缺口、排除与摘要 | 仅作者；不创建最终包 |
| `hetu.bundles.export` | preview、acknowledgement、operation_key | bundle_id、路径、ZIP摘要、manifest | 仅作者确认固定预览；发布前重验定稿与许可；原键恢复 |
| `hetu.bundles.verify` | bundle_id | 文件与引用核验结果 | 已获当前作品访问权限的连接可只读核验本书受管导出包；有大小、条目和解压预算，不执行内容，不接受任意本机路径 |
| `hetu.operations.get` | operation_id或原key＋action | 原回执、当前状态与恢复缺口 | 重新授权，不因找不到记录就重执行 |
| `hetu.tasks.get`／`cancel` | task_id、operation_key? | 当前任务／取消范围 | cancel若改变持久状态需幂等记录 |

Git 的外部观察、确认范围与未知核对按16执行；没有手工批准的自动化请求不取得 push／pull 等能力。Bundle不自动上传、不向他人发消息。

## 9. MCP 适配

`contracts/tools/catalog.json` 映射已开放工具与内核动作；MCP tools/call 外层工具名与内层 AXI action 名分开。inputSchema 复用内核展开后的机器合同，outputSchema 为绑定准确 action 的 `contracts/schemas/result.schema.json`。文档、审核、报告和 operations 以白名单资源读取适配查询用例，分页和恢复见[14](14-MCP与Agent接入.md)。CLI 命令、GUI ViewModel 与 MCP 不重新实现审核、CAS 或 Git 策略。

MCP 的标准工具描述必须静态且如实反映其写入可能性；实际权限依请求上下文重验。长任务先返回持久原操作，再通过可用资源／窄查询继续。核心报告有错误发现时工具可以执行成功，不能将JSON-RPC成功误读为草稿定稿。

稳定MCP连接中的并行只读发现与读取按原输入排队，取消时停止等待，不返回正常并发导致的`workspace_busy`；写入仍保留忙碌拒绝与原操作恢复规则，不在排队后自动重发未知写入。

## 10. 错误、分页与任务

AXI 标准错误使用 invalid_input、missing_context、forbidden、not_found、revision_conflict、idempotency_conflict、unsupported_version、cursor_invalid、unavailable、deadline_exceeded、result_unknown 等；内核特有错误使用 `hetu.blueprint_locked`、`hetu.stale_evidence` 等命名空间。每个错误给出 correction／read／recover／request_decision 方向，不添加泛用“重试即可”。

分页 `limit` 默认50、最大200，游标为不透明值，绑定身份、范围、筛选与快照。字段选择不允许隐藏操作、版本、覆盖或错误所需元数据。

任务排队／执行／终态与 AXI status 是不同层次；异步执行的 pending 包含 data.task_id 和 operation；Git 待审 pending 包含固定 snapshot 与 operation，不虚构运行中的任务。取消通知仅停止当前RPC观察时不得改业务状态为cancelled，必须读真实任务状态。

## 11. C ABI 签名

```c
#include <stdint.h>

typedef struct HetuContext HetuContext;
typedef struct HetuTask HetuTask;
typedef struct {
    uint8_t *data;
    uint64_t size;
} HetuBuffer;

uint32_t hetu_abi_version(void);
int32_t hetu_context_open(const uint8_t *config, uint64_t size,
                          HetuContext **out_context, HetuBuffer *out_result);
int32_t hetu_request(HetuContext *context, const uint8_t *request,
                    uint64_t size, HetuBuffer *out_result);
int32_t hetu_model_service_request(const uint8_t *request, uint64_t size,
                                  HetuBuffer *out_result);
int32_t hetu_task_start(HetuContext *context, const uint8_t *request,
                       uint64_t size, HetuTask **out_task, HetuBuffer *out_result);
int32_t hetu_task_poll(HetuTask *task, HetuBuffer *out_result);
int32_t hetu_task_cancel(HetuTask *task, HetuBuffer *out_result);
void hetu_task_release(HetuTask *task);
void hetu_context_close(HetuContext *context);
void hetu_buffer_free(HetuBuffer *buffer);
```

正式头文件增加平台导出宏和显式调用约定；上例省略宏以说明所有权。返回整数只表示 ABI 交换是否成功，业务状态看 out_result；输出缓冲由 Core 分配、同一 Core 释放并清空。空句柄、重复释放、长度溢出和内存不足的行为必须在正式头文件明确，跨边界不抛异常。

## 12. 兼容与完成判据

不兼容输入／输出语义修改动作 contract_revision，持久化修改 schema_version，ABI 二进制不兼容修改 ABI 主版本。只发布通过目标入口与平台验证的能力；尚未实现的动作发现为 unavailable，不能通过空成功结果占位。

实现完成需输入正负例、权限、原键重放、异参数冲突、过期版本、取消、断线恢复、并发与跨端结果一致；字段名和命令帮助从正式合同生成，避免三份手工 API 表长期漂移。

## 13. 草稿提交输入合同

新稿与修改稿使用互斥分支；新稿必须给出 title，修改稿必须给出目标文档及基线。剧本为 Fountain，其余文本草稿为 Markdown。Agent 不得设置 actor、审核状态、路径或批准记录。

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "HetuSubmitDraftInput",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "package",
    "source_format",
    "content",
    "blueprint_revision",
    "operation_key"
  ],
  "properties": {
    "package": {
      "enum": [
        "novel",
        "drama",
        "music-cue",
        "visual-prompt"
      ]
    },
    "source_format": {
      "enum": [
        "markdown",
        "fountain"
      ]
    },
    "content": {
      "type": "string",
      "minLength": 1
    },
    "blueprint_revision": {
      "type": "integer",
      "minimum": 1
    },
    "operation_key": {
      "type": "string",
      "minLength": 1,
      "maxLength": 128
    },
    "title": {
      "type": "string",
      "minLength": 1,
      "maxLength": 200
    },
    "target_document_id": {
      "type": "string",
      "pattern": "^doc_[0-9a-f-]{36}$"
    },
    "base_revision_id": {
      "type": "string",
      "pattern": "^rev_[0-9a-f-]{36}$"
    },
    "parent_draft_id": {
      "type": "string",
      "pattern": "^draft_[0-9a-f-]{36}$"
    },
    "skeleton_ref": {
      "type": "object",
      "additionalProperties": false,
      "properties": {
        "skeleton_id": {
          "type": "string",
          "pattern": "^skeleton_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"
        },
        "revision": {
          "type": "integer",
          "minimum": 1
        },
        "sha256": {
          "type": "string",
          "pattern": "^[0-9a-f]{64}$"
        }
      },
      "required": [
        "skeleton_id",
        "revision",
        "sha256"
      ]
    },
    "language_tag": {
      "enum": [
        "zh-CN",
        "en"
      ]
    }
  },
  "oneOf": [
    {
      "required": [
        "title"
      ],
      "not": {
        "anyOf": [
          {
            "required": [
              "target_document_id"
            ]
          },
          {
            "required": [
              "base_revision_id"
            ]
          }
        ]
      }
    },
    {
      "required": [
        "target_document_id",
        "base_revision_id"
      ]
    }
  ],
  "allOf": [
    {
      "if": {
        "properties": {
          "package": {
            "const": "drama"
          }
        }
      },
      "then": {
        "properties": {
          "source_format": {
            "const": "fountain"
          }
        }
      },
      "else": {
        "properties": {
          "source_format": {
            "const": "markdown"
          }
        }
      }
    }
  ]
}
```

正文内联上限为 UTF-8 1 MiB，标题上限200个 Unicode 字符，操作键为不超过128字符的不透明字符串。Schema 的字符长度与字节预算分别检查；超过预算通过明确的导入入口处理，不静默截断。源 ID、修订归属、设定集范围和权限由领域及应用层校验。

## 14. 草稿成功回执

本例对应第2节请求。提交已完成，因此顶层为 succeeded；`diagnostic_state=not_requested` 表示只保存参考稿，未执行诊断。调用方须另行发起检查，不能将保存成功显示为校验通过或定稿。

```json
{
  "spec_version": "0.2.1",
  "kind": "result",
  "action": "hetu.drafts.submit",
  "contract_revision": "1",
  "status": "succeeded",
  "context": {
    "scope_id": "workspace_33333333-3333-4333-8333-333333333333"
  },
  "operation": {
    "id": "op_44444444-4444-4444-8444-444444444444",
    "key": "draft-submit-001",
    "input_digest": "sha256:3ff85351520551601fc959b6b96ae64fb29b72769c1e661c9a89b8a9ccc9503a",
    "recover_action": "hetu.operations.get"
  },
  "data": {
    "draft_id": "draft_55555555-5555-4555-8555-555555555555",
    "draft_revision": 1,
    "state": "submitted",
    "diagnostic_state": "not_requested"
  }
}
```

原操作摘要使用去掉 operation_key 的固定业务输入；正式规范化采用 RFC 8785 JCS，并发布中文、换行、数字和 Unicode 的跨语言向量。本例仅含整数与字符串，其规范化字节可直接复算。content 不做换行或 Unicode 清洗；把不同正文归一为同一输入会破坏幂等语义。

## 15. 快照阶段合同

| phase | 必填输入 | 持久效果与返回 |
| --- | --- | --- |
| prepare | expected_head、message、author、operation_key；selected_paths 可省略 | 冻结精确文件、HEAD、身份与时间，保存快照；返回 pending、snapshot、snapshot_sha256、operation、approval_state |
| execute | snapshot_id、operation_key | 读取固定快照及本机作者批准，复核后提交；不接受新文件集合、备注或批准布尔值 |

机器输入见 [Git Snapshot Input](../contracts/schemas/git-snapshot-input.schema.json)，固定数据见 [Git Snapshot](../contracts/schemas/git-snapshot.schema.json)。prepare 与 execute 各有独立幂等键；prepare 原键重放保留原 pending 回执，快照当前性由 get_snapshot 单独查询。重复 execute 回读原 commit；所选工作树文件、HEAD 或批准范围变化时阻断，调用方需审阅新快照。批准和执行是独立授权步骤，不允许 Agent 通过 prepare 自行取得提交权。

## 16. 查询、分页与错误约定

查询返回确切读取修订，范围性查询返回 AXI page 或结果 data 中的正式页结构，并提供 next_cursor。结果为空、无权和不存在按既定策略区分，不能通过错误响应泄漏未授权作品。

| 场景 | AXI status／code | 下一步 |
| --- | --- | --- |
| 新稿仅保存成功，尚未请求诊断 | succeeded，data.diagnostic_state 为 not_requested | 按独立诊断动作检查原草稿 |
| Git 快照待作者批准 | pending，含 operation、snapshot 与 approval_state | 在本机审阅固定快照 |
| 异步存储任务已受理，业务未完成 | pending，含 operation 与 task_id | 查询原操作 |
| 基线或正文摘要变化 | blocked／revision_conflict | 读取当前修订并比较 |
| 同键不同固定输入 | blocked／idempotency_conflict | 保留原键，纠正错误关联 |
| 校验完成且发现问题 | succeeded，data.report 含 findings | 作者处理问题，不当作RPC失败 |
| 仅扫描部分范围 | partial，coverage 明确缺口 | 缩小范围或调整明确预算 |
| 外部副作用无法确认 | unknown／result_unknown | recover 原操作，禁止自动重发 |

C ABI 整数码、MCP 协议错误、AXI 执行结果、诊断 findings 和作品审核状态分别表达各自层次，入口不得用一个布尔 success 合并这些状态。

## 17. 建书筹备与外部创作任务

以下为产品设计动作，不因本章存在而自动加入运行目录。动作发布时提供独立 inputSchema／outputSchema、权限及合同修订；客户端和 Skill 只调用实际发现的能力。通用幂等、CAS、事务与错误约定沿用第3节，scope 支持单一 creation_project 或 workspace，不开放整库扫描。表中“仅作者”说明当前底层入口的身份要求；默认 Agent 建书通过第25节的操作提案和限定执行合同衔接，由 Core 验证确切决定及授予范围，不向 Agent 开放通用作者身份。入口覆盖由20第7节追踪。

| 动作 | 输入 | 输出 | 入口与边界 |
| --- | --- | --- | --- |
| `hetu.creation_projects.create` | 稳定入口 `{brief,locale,operation_key}`；可信作者另可使用打开参数 `creation_project_path` 与 `create_project` | 独立 project、修订摘要、管理引用及预留目标 | 稳定入口仅分配全新受管目录，不接管已有范围；书名可未定，不创建正式作品 |
| `hetu.creation_projects.get` | project_id、revision? | 已获权筹备及来源投影 | 不返回其他筹备或全部作品位置 |
| `hetu.creation_projects.save` | project_id、expected、brief、selected_fields、work_profile?、operation_key | 新筹备修订 | 仅作者；选中字段记录候选引用或手工来源；work_profile 保存作品类型、改编方式和正文语言，缺省保留原选择 |
| `hetu.creation_projects.create_novel` | project_id、expected、metadata、target_path、operation_key；稳定入口另带 management_ref | workspace、novel、创建回执、来源及新管理引用 | 作者或确切有限新建授权；来源从已保存 selected_fields 核验，新作品身份固定，未知结果查原目标与原键，跨卷恢复按07 |
| `hetu.creation_projects.create_drama` | project_id、expected、profile={title,description,mode,language_tag}、target_path、operation_key；稳定入口另带 management_ref | 剧本作品、首个短剧项目、创建回执、来源及新管理引用 | 作者或确切有限新建授权；不创建空小说；mode 为 original 或 adaptation；跨目录创建先保存意图，恢复不重复建项目 |
| `hetu.creative_tasks.preview_prompt` | scope_ref、task_kind、brief、input_refs、client_adapter、language_tag、candidate_limit?、edit_scope? | 外发资料、完整可编辑 Prompt、prepare_input、输出合同 | 仅作者；本地模板，无模型、无落盘；Skill 由任务类型确定 |
| `hetu.creative_tasks.prepare` | 固定预览输入、作者编辑后的 Prompt、expected_scope、operation_key | 不可变 task_ref、请求摘要、可复制调用说明 | 仅作者；不启动客户端、不发送消息、不调用生成服务 |
| `hetu.creative_tasks.get` | task_ref、submission_id?；作品管理入口另带 management_ref | 固定请求、当前请求引用、成果摘要、反馈游标及观察状态 | 精确任务连接读取本任务；精确作品管理连接及插件读取真实归属本作品的任务，不因同目录扩大范围；不授予提交、采纳或定稿权 |
| `hetu.creative_tasks.list` | 当前 scope、state?、cursor?、limit? | 任务摘要与 next_cursor | 游标绑定 scope／身份／筛选，默认20、最多100；不跨作品 |
| `hetu.creative_tasks.submit_result` | task_ref、request_sha256、candidates、complete、missing_items、provenance、operation_key | submission_ref、submission、expected、approval_state | Agent 可在精确任务提交；候选内容／固定 inbox 文件／改稿 patches 三选一；禁止任意路径和作者决定字段，不自动采纳 |
| `hetu.creative_tasks.inspect_inbox` | task_ref、file_name、manifest_sha256、operation_key | 核验后的提交回执或具体错误 | 只检查该任务 inbox 内的指定清单；摘要不符或半写入不登记，原键不重复导入 |
| `hetu.creative_tasks.close` | task_ref、expected、reason、operation_key | 本机跟踪关闭记录 | 仅作者；不取消外部 Agent、不声称退款或删除文件 |
| `hetu.creative_tasks.mark_copied` | task_ref、request_sha256、operation_key | copied_at、观察状态及 expected | 仅作者；记录实际复制，不显示 Agent 已启动 |

文本候选复用 Markdown／Fountain 与 UTF-8 1 MiB 单稿预算；图片复用34的类型、尺寸及单图32 MiB预算。数量与请求合同取交集；新任务默认候选不超过4项，扩展上限由明确动作 Schema 发布。内联文本和文件来源互斥，不能将 HTTP URL 解释为自动下载指令。

submit_result 先检查原键；请求摘要不符、跨 scope、目录逃逸、超出预算或格式不符分别返回明确阻断。合法但不足请求数量可返回 partial 并列明缺项，不能隐式产生更多生成请求。provenance 为来源声明，不承担版权认证或宿主身份认证。

建书前的封面探索使用 creation_project scope 的 cover 任务；正式作品的 CoverRequest 保持34定义的 workspace 合同。作者创建作品后显式导入选定筹备候选，不给旧筹备会话增授作品权限。

### 17.1 受限改稿合同

任务输入及持久记录以[creative-task.schema.json](../contracts/schemas/creative-task.schema.json)为准。`task_kind=revision` 必须提供 `edit_scope={document_id,revision_id,ranges}`，该文档及修订也必须列入 `input_refs`；准备时必须仍是当前作者文档。`input_refs` 允许额外固定章节和设定供参考，不赋予这些对象的修改权。新请求记录1.1.0固定最多100个明确资料引用，单篇文本及候选各不超过 UTF-8 1 MiB；get 只返回目录元数据，原文通过第23节分段读取。序列化目录、作品上下文和资料任务快照总预算2 MiB，不把整书正文计入这份内联预算。1.0.0历史记录按原合同读取，字节及摘要不重写。

`ranges` 是1～16个不重叠的 UTF-8 半开范围，每项包含 `byte_start,byte_end,quote`，空范围为作者指定的插入点。整章必须显式传完整范围；传入空数组、缺省范围或其他任务类型的 edit_scope 均不解释为全部授权。同一改稿目标的范围或基线变更由作者按第23节发布新的请求修订；其他文档的独立改稿另建关联任务。Agent 不能修改固定请求。

改稿候选使用 `patches`，每项包含 `byte_start,byte_end,quote,replacement`，最多64处。原文、字符边界和范围包含关系须全都匹配；同点重复插入、重叠、NUL、越界或整章 `content` 替换均拒绝。合法补丁由 Core 在固定原文上合成为独立候选及参考稿，范围外字节不变。插入允许授权范围的两端；需要更窄限制时作者选择精确插入点。

候选提交不要求当前写作稿仍等于基线：作者等待期间可继续写作，迟到结果仍保存旧来源。正式采纳必须按第7节重新固定当前稿和比较预览；不能把提交成功当作正文保存、检查通过或定稿。任一候选非法时整批不登记，不能仅裁掉越界部分后返回完成。

任务范围只开放能力发现、原操作查询、获权任务读取与成果维护、局部投影及选择；每次请求重新核验显式 task_ref、授权版本及关闭状态。稳定入口与持续协作按第23节投影，不因工具名存在而扩大到其他任务或正文。相同动作及操作键在不同任务中隔离，知道其他任务的 ID、请求摘要或 operation ID 不授予访问权。

## 18. 局部选择与页面会话

| 动作 | 输入 | 输出 | 权限与效果 |
| --- | --- | --- | --- |
| `hetu.interactions.get` | task_ref | 单任务投影、image_previews、允许的局部动作 | 固定请求、当前批次候选与最后偏好；图片为本机核验后的等比 JPEG 缩略图，不含其他作品 |
| `hetu.interactions.save_selection` | task_ref、candidate_refs、expected、comment、operation_key | 固定 InteractionDecision 和新修订 | 受限交互会话；选择偏好不等于采纳、定稿或正式封面选用 |

同一内容视图有两种适配：MCP Apps 使用宿主工具桥接与 ui 资源；本地网页使用已配对的回环会话和 Node.js 白名单代理。普通网页不调用假定存在的 `window.openai`，MCP App 也不通过任意 fetch 绕过宿主权限。

`get` 与 `save_selection` 的实际输入由 [creative-task.schema.json](../contracts/schemas/creative-task.schema.json) 定义。`image_previews[]` 每项包含 `candidate_id,media_type,base64,width,height`，媒体类型固定 `image/jpeg`，最长边不超过512像素，不放大源图，单图不超过256 KiB；只为已核验归属的当前批次图片生成，不接受路径或下载 URL。

页面进程归原生应用会话管理，使用 `LocalTaskViewSession.start`、`approve`、`deny`、`stop`；这些是原生适配接口，不登记为 Core 动作或 Agent 工具。`start` 从可信当前作品／筹备与 `task_ref` 打开 agent 模式的任务句柄；`approve` 只能接受该实例经私有 IPC 提交的待配对引用。浏览器不能构造作者批准或切换句柄。停止不修改任务内容，不生成业务 operation_key。

| 本地 HTTP 路由 | 合同 |
| --- | --- |
| `GET /`、`GET /host.js` | 固定配对页面和宿主脚本，不含作品资料 |
| `GET /api/session` | 建立随机 HttpOnly、SameSite=Strict Cookie，返回同源 CSRF；配对前不返回 task_ref |
| `POST /api/pair` | 空 JSON、精确 Origin、Cookie 与 CSRF；仅向原生端发送配对请求和六位核对码 |
| `GET /view.html` | 已配对会话可读取静态 Apps 内容；iframe 使用 allow-scripts 沙箱 |
| `POST /api/rpc` | 已配对会话；仅投影 open_task_view、save_task_selection 和当前任务 save_selection 原键查询；请求上限128 KiB |
| `GET /api/events` | 已配对会话接收撤权事件；单会话最多两个连接 |

Node 与原生端以私有 stdio JSONL 通信，IPC 修订为1。原生端发送 start、authorize、deny、response、stop；Node 发送 ready、pair_request、request、stopped。每个消息绑定随机 view_id，业务请求另带随机 id；原生端再次检查动作及 task_ref，并经受限 Core 句柄执行。Node 无业务文件路径、作者句柄或任意命令入口。

配对请求有效期2分钟、已批准会话最多15分钟、页面实例最多30分钟。实例最多16个浏览器会话、32个连接、8个在途业务请求；单请求等待12秒，超时不自动重发保存。失回执使用原键查询。停止、父进程 EOF、实例到期或任务关闭均撤权；原生端以2秒间隔复核任务权限，当前任务变更／页面所属视图退出时同步停止旧实例。

停止页面不回滚已经进入 Core 的在途写入，也不表示外部生成取消。迟到回执按 view_id 丢弃，不转入新任务；原任务的实际写入结果由作者或重新获权的原任务连接沿原键查询。

这些是领域动作名，不是可随意 POST 的通用 HTTP execute。局部 HTTP 路由仅投影允许的动作，检查 Host、Origin、CSRF、会话及预算，再以应用组装的 scope 调用本机 IPC；浏览器不得选择任意 actor、root、action 或命令。精确页面路由属于版本化实现合同，不能把开发用固定端口写入插件。

## 19. MCP 工具投影与兼容

工作区工具保持各自业务范围；创作任务按获权任务类型投影窄工具，不把 `hetu_list_workspace` 扩展成书库访问，也不把 `hetu_write_draft` 改成任意 JSON 或媒体写入入口。资料任务提供资料查询、新增及更新工具，不暴露文字候选提交或作者采用动作。

| 任务连接工具 | 应用动作 | 可见性与边界 |
| --- | --- | --- |
| `hetu_read_creative_task` | creative_tasks.get | 获权任务读取，返回结构化文本及候选引用 |
| `hetu_submit_creative_result` | creative_tasks.submit_result | 固定任务的候选提交，无采纳或定稿能力 |
| `hetu_open_task_view` | interactions.get | 支持 Apps 的任务连接关联 `ui://hetu/task-view/1`；其他宿主返回相同业务数据，HTML 与宿主版本分别验收 |
| `hetu_save_task_selection` | interactions.save_selection | 只对绑定任务记录偏好，服务端重新核验授权；不冒充作者采纳 |

新增工具须同步 `contracts/tools/catalog.json`、Schema、宿主矩阵、Skill 方法及权限负例。用户复制 Prompt 是首次交接方式；继续修改支持第23节的显式反馈接续，任何消息桥接都不能向另一会话发送内容、启动 Agent 循环或扩大授权。当前工具目录与持续协作设计面分别验收，未发布动作用能力缺口表达。


## 20. 短剧项目与语义编辑合同

本节与第21节定义新增设计面，动作进入能力目录前须落实精确 Schema、权限、错误和恢复测试。作者入口与获权 Agent 入口共享领域实现，不能让 Agent 通过伪造作者模式调用正式保存。

| 动作 | 固定输入与结果 | 权限与不变量 |
| --- | --- | --- |
| `hetu.drama.projects.list/get` | 项目筛选、分页／project_id；返回资料、修订及有序分集引用 | 获权读取；不按名称推断原著 |
| `hetu.drama.projects.create` | title、description?、mode?、source_refs?、operation_key | 作者建立正式项目；原创无来源，改编可先留空并显示待补来源；固定来源逐项核验文档修订和摘要 |
| `hetu.drama.projects.update` | project_ref、title、description、archived、source_refs?、operation_key | 作者保存；project_ref 固定项目 ID、revision 与 sha256；创作方式不可改，补充来源仍核验固定原文 |
| `hetu.drama.episodes.create/update` | project_ref、资料、可选骨架映射；返回分集与文档引用 | 作者创建或维护正式分集；项目及分集分别 CAS，同事务更新，不重复保存集号 |
| `hetu.drama.episodes.get` | episode_id、revision? | 读取当前或历史分集资料，返回 sha256、is_head；显示集号由当前项目目录计算 |
| `hetu.drama.episodes.reorder` | project_ref、完整且不重复的 episode_refs、operation_key | 作者操作，目录是集号的唯一来源；归档通过分集 update 的 archived 字段保存，保留历史正文和定稿 |
| `hetu.drama.scripts.inspect` | document_ref、解析版本 | 读取具体 Fountain 修订的元素、场次、角色候选和诊断；不落业务数据 |
| `hetu.drama.scripts.save` | document_id、base_revision_id、语义变更、原键 | 作者保存；闭合段落操作转换为唯一 Fountain 源文，正文与语义索引同事务 |
| `hetu.drama.storyboards.get/save` | 固定场次、镜头与素材引用；写入带 expected 和原键 | 作者正式保存；Agent 仅在明确候选范围维护分镜提案 |
| `hetu.drama.segments.get/save` | 固定镜头、ModelProfile、参考、提示词与候选引用 | 与外部任务相连；不发送生成请求、不把片段完成变成剧本定稿 |

列表/get 是动作族的展示简写，每个实际动作独立 Schema。骨架创建与初稿映射继续遵循第6节；这里的分集是写作对象，不复用骨架 ID。语义保存执行 base CAS、UTF-8 范围与源文字节校验；不允许调用方把解析结果当作另一份完整剧本文字提交双写。

Agent 需要协作时，先发现当前能力与作品摘要，读取固定项目、正文或选区，取得具体任务授权，再提交或维护该任务的分集计划、剧本、分镜和片段候选。正式建集、改正式剧本、素材选用及定稿依然是作者用例。

## 21. 资料、设计与素材协作合同

| 动作 | 输入与结果 | 边界 |
| --- | --- | --- |
| `hetu.resources.list/get` | work_ref、分类、project_id、标签、状态、分页／固定资料修订 | 只返回获权范围；列表不读取全部二进制或整本正文 |
| `hetu.resources.create/update` | work_ref?、title、category、body、tags、project_id、entity_refs、source_notes、原键；更新增加 resource_id 与 expected | 作者维护；绑定 resource_organize 的 Agent 只维护获权草稿或本任务创建的草稿；状态不接收外部赋值 |
| `hetu.resources.adopt/archive` | resource_id、expected={revision,sha256}、operation_key | 仅作者；历史引用保留，更新资料不自动替换已有使用位置的固定修订 |
| `hetu.designs.list/get/create/update` | 资料引用、设计字段、固定参考、expected?、task_ref?、原键 | 与资料相同的草稿边界；既有采用版本的 Agent 修改提交新提案 |
| `hetu.designs.adopt/archive` | 固定设计引用、expected、原键 | 仅作者，不回写设定集 |
| `hetu.asset_candidates.submit/get/list` | 任务与请求摘要、固定设计、文件清单、来源声明、原键／候选筛选 | Agent 从受管 inbox 提交，逐项核验后整批登记；候选文件不可覆盖 |
| `hetu.asset_selections.preview/select/withdraw` | 用途、目标、固定候选、当前决定引用、原键 | 作者选用／撤回；预览无写入；封面委托既有 BookCover 用例，保持唯一封面头 |
| `hetu.resource_usages.list/save` | 固定资料／设计／候选与目标位置、expected?、task_ref?、原键 | 作者正式保存；Agent 只维护本任务候选中的使用提案 |
| `hetu.resources.preview_import/import` | 作者选定来源范围、固定清单、来源映射、原键 | 显式跨作品导入，生成本作品独立身份与受管字节；不接受 Agent 任意路径 |
| `hetu.model_profiles.list/get` | 媒体类型、能力／固定档案引用 | 静态能力资料与来源，不含 Key、账号、在线可用性或模型调用入口 |

精确管理连接的 `resources.list` 必须提供等于授权的 work_ref；get／使用位置／页面交接按记录真实归属核验。新资料由作者显式绑定作品或从 resource_organize 的固定任务推导，更新只继承原归属；1.0.0 未归属记录不通过精确连接读取。有归属实体引用含作品与设定身份，旧 project_id 只能为空或等于所属剧本。任务的固定资料及可改集合必须同作品，创建／更新／读取再次检查任务归属。

`resource_usages.save` 固定资料与作者正文同作品；更新同时检查旧使用记录，禁止借 usage_id 迁移归属。采用、归档仍为作者决定，普通管理连接不能直接执行；Agent 经固定任务方案准备和执行维护草稿。Electron 的私有审阅用例固定预览、原生确认和持久恢复，不向第三方容器暴露作者方法。

写作任务可在 `input_refs` 固定同作品的 `{kind:"resource",work_ref,resource_id,revision,sha256}`。`task_context.list/search` 支持 `kind:resource`，`read` 分页读取该修订的 body，摘要核验针对整条资料记录；不跟随资料当前头。返回资料片段的 `source_ref` 为固定资料引用加 `byte_start,byte_end,quote`，正文片段保持旧字段。只读引用不开放 `resources.update`，不能代替资料整理任务的可改集合。`extensions.sources.inspect` 以相同固定引用核验所属作品、修订与摘要，返回资料记录；插件保存来源不产生跨作品或作者决定权限。

### 21.1 任务授权与批量操作

授权固定 `task_ref, scope_ref, allowed_actions, object_refs, editable_fields, input_refs, limits, expires_at` 及本机主体与授权修订，由可信入口创建并在 Core 检查；版本语义见第23节。读参考、改草稿、提交文件、作者采用分别授权；Agent 不传作者身份、角色或批准布尔值。关闭任务或撤权后先拒绝请求，再处理已知操作键，不能用原回执泄漏失权数据。

同一任务可在预算内连续提交多个候选和资料草稿修订，无需每个字段重新询问作者。批量请求固定每项 CAS 与输入，约定全部校验后原子提交；不提供无限批量或任意 JSON Patch。默认每批最多50条，单批元数据不超过4 MiB；二进制按文件合同单独流式核验。能力发现公布实际限额，客户端不能将 partial 当整批成功。

### 21.2 文件组、查询与恢复

提交清单最后原子落入固定任务 inbox。路径只能是该任务下普通文件的相对路径，拒绝逃逸、链接、设备、重复路径及正在写入的文件；每项绑定字节数和摘要。根据类型执行独立验证；图片核对真实尺寸、像素限额与 alpha，视频／音频记录探测与解码覆盖，源工程按附件合同接收，不运行脚本或宏。合法组缺少某输出可显式 partial，非法字节整批不登记。

查询提供摘要、选定字段、受管预览与明确分页；固定引用读取返回记录及当前性，历史读取不悄悄转向 head。使用位置分页按实际引用查找，不能为展示一个缩略图扫描全书和读入所有媒体。

新动作用第3节的原键协议；重放返回原对象及摘要，不重复登记、选用或复制。错误至少区分 `permission_denied, revision_conflict, stale_input, invalid_reference, unsupported_media, invalid_file_group, capability_mismatch, budget_exceeded, task_closed`，实际完整命名与细分由发布 Schema／错误目录统一。基于当前资料的冲突必须重读与比较，不能自动修改 expected 后覆盖作者内容。

## 22. 创作场景与原著材料合同

创建和导入共用[36](36-创作场景与引导流程.md)的场景规则。引导只收集当前任务必需输入，CLI 和 Agent 获得相同的结构、缺项与恢复信息，不能只在 GUI 做判断。以下来源动作为领域设计面，进入能力目录须有对应 Schema、策略与恢复测试。

| 动作族 | 输入与结果 | 权限与边界 |
| --- | --- | --- |
| 作品创建／创建预览 | work_type、最小资料、明确目标、原键 | 作者建立小说或剧本；剧本不要求 Novel metadata；无书名先保存筹备 |
| `hetu.sources.preview_import/import` | 作者所选文件、固定摘要、用途、版本、来源说明、rights_draft、原键 | 导入独立原著材料，不当小说章节写入；预览无业务写入，确认后整批公开 |
| `hetu.sources.list/get` | 来源筛选、固定 source_ref、分页 | 获权原著读取；任务只读所选范围，不自动取得整本或其他作品 |
| `hetu.sources.update_rights` | source_ref、expected_rights_ref、用途范围与依据、原键 | 仅作者；保留历史，不能由 Agent 声称获得授权 |
| `hetu.drama.projects.set_sources` | project_ref、固定来源、角色、范围、原键 | 作者确认项目原著关系；不覆盖剧本或自动重建映射 |
| 稿件导入预览／执行 | purpose、目标作品／项目、原文件摘要、作者校正结构及损失确认 | 明确区分小说正文、分集剧本、改编原著及参考资料，不按扩展名自动决定用途 |
| 任务准备／交付预览 | 固定来源、拟外发范围、用途与当前权利 | 按材料返回允许、排除或待确认项；缺材料不阻断本机阅读和独立写作 |

原著引入、授权声明、正式正文保存和定稿分别是独立动作。来源登记成功不代表确认版权，允许改编不代表允许把整本原著传给 Agent 或放进交付包。失败返回具体材料、具体缺项与可继续的本机任务，不能只返回全项目“无权限”。

创建或导入回执丢失沿原键恢复；更换作品类型、导入用途或目标目录是新意图，需要新预览，不能修改原输入后复用旧键。表单缓冲由本机保存，不进入 Git／Bundle；正式作品和来源记录才进入受管事务。

## 23. 持续协作与任务接续合同

本节定义稳定接入、按需上下文、可持续编辑的参考稿和反馈接续的目标合同。动作只有在机器 Schema、权限投影、分发与验收同步完成后才进入能力目录；实现准入由[20](20-实施路线与里程碑.md)维护。以下动作名不能作为已安装客户端的调用依据。

### 23.1 任务定位与版本

`TaskLocator={scope_ref,task_id}` 定位持续任务；`RequestRef={task_id,request_revision,sha256}` 固定一次不可变请求。业务调用使用包含 scope 与 RequestRef 的 `task_ref`，成果、反馈及操作都保存它。稳定入口只从本机已批准映射解析 TaskLocator；绝对路径、全书库扫描、全局 activeTask、URL 中的令牌或调用方指定的作者身份均不属于协议。交接引用可复制，但没有权限含义。

| 动作 | 输入 | 输出与效果 |
| --- | --- | --- |
| `hetu.collaboration.inspect` | 客户端实际协商信息 | 本机助手、合同与可用功能；未获任务权不返回作品名、目录或内容，不持久写入 |
| `hetu.collaboration.library` | limit、cursor? | 读取桌面同一创作库登记的展示字段；返回works、total、catalog_sha256及next_cursor。正文权限独立，逐作品核验当前客户端有效management_ref；旧新建记录缺精确作品时不推断权限，目录损坏返回明确错误，不接受文件路径参数 |
| `hetu.collaboration.open` | task_locator、known_request_ref? | 当前 task_ref、目标、已确定事实引用、允许动作、上下文入口、成果／反馈摘要及可恢复操作；仅获权任务，分页读取历史 |
| `hetu.creative_tasks.revise_request` | task_locator、expected_request_ref、作者确认的新 brief／context_manifest／edit_scope／输出合同、expected_grant_revision、operation_key | 新请求修订、摘要及新授权版本；仅可信作者，先预览外发差异，事务保留旧请求 |

`open` 不创建任务、不扩权、不运行 Agent。请求 head 与授权版本在同一可恢复本机操作中发布，发布前旧权限继续按旧合同；发布后旧请求不能再保存或提交新成果，返回 `stale_request` 和获权范围内的当前引用。已提交的原操作在仍获权时可沿原键读取，不因请求升级重新执行；撤权优先于回执读取。旧工作副本可读，新请求要复用时显式创建后继副本并记录来源，不隐式重定基线。

同目标的偏好和返工不更新请求，使用反馈；上下文、改稿基线、可改范围和输出预算的变化才修订请求。切换作品、筹备转作品或完全不同目标使用新任务。改稿仍固定一个目标文档，多个文档各有明确子任务，不引入任意整书写权限。

### 23.2 按需读取与补充资料

| 动作 | 输入 | 输出与边界 |
| --- | --- | --- |
| `hetu.task_context.list` | task_ref、kind?、cursor?、limit? | 已授权固定资料的目录、摘要来源、字节量及窄读取引用；不含未授权对象的标题或命中数 |
| `hetu.task_context.read` | task_ref、context_ref、range?、section?、entity_id?、cursor?、limit?、max_bytes? | 固定修订的原文或设定实体、准确范围与摘要、剩余读取入口；不跟随当前 head |
| `hetu.task_context.search` | task_ref、query、kind?、cursor?、limit? | 授权固定集合内的命中、片段、SourceRef、索引／扫描覆盖及下一页；不静默补全未覆盖资料 |
| `hetu.task_context.request_material` | task_ref、所需对象或资料说明、purpose、requested_range?、operation_key | 待作者处理的具体缺项及 request_id；不读取或授予新内容，不自动阻塞无关工作副本 |
| `hetu.task_context.resolve_material_request` | 固定缺项请求、expected、provided／declined、resolution_ref?、operation_key | 仅作者记录处理结果；provided 必须引用实际已发布的新请求及材料，不能只改状态授予权限 |

目录和搜索默认20条、最多100条；单次原文读取默认16 KiB、最多64 KiB，默认按段落边界返回实际范围。不能通过将 max_bytes 设大来返回整本；超过单次预算给继续入口，不截掉字符。游标绑定授权主体、任务、请求、筛选及快照，失效后显式重新查询。大作品按目录与固定片段访问，不受“把所有原文内联到一次 get”的设计约束；实际容量仍由能力目录公布并经规模验收。

`read.range={byte_start,byte_end?}` 使用固定原文的 UTF-8 字节边界，byte_end 缺省为原文末尾；回执返回准确 SourceRef、range、complete 和 next_range。文本搜索按字面匹配，每篇返回首个命中及附近片段；coverage 声明 first_per_entry、已扫描文档数及未检索的结构化资料数，不伪装语义搜索或全部命中。

设定集在预算内可整份读取；超过预算返回六类目录 `sections`，不截断 JSON。`section` 取 `characters/factions/locations/timeline/world/rules`，先分页返回实体的 ID、名称、字节量及实体摘要，再以 `section + entity_id` 读取固定实体。实体回执同时保留整份设定集的固定引用与摘要，并单列 `entity_sha256`；不是文本 SourceRef，也不暗示其他实体已读取。目录分页同样受字节预算约束，单个实体超过预算明确拒绝。`range` 与结构选择互斥；文本不接受 section／entity_id，实体读取不接受游标。目录及实体均来自任务获准的设定集修订。

文本原文返回精确 SourceRef；结构化资料返回固定记录及摘要，媒体返回获权预览／文件引用，不把原图或视频当文本切片。

作者在缺项面板提供、缩小或拒绝资料。提供获准材料时通过 revise_request 固定新清单及授权，新增读取不隐含新增可改范围。拒绝记录结果及可继续的步骤；Agent 可提交明确缺项的部分成果。原著外发权限仍按第22节逐材料核对。自动摘要及 Agent 摘要必须注明来源与覆盖，不能替代原文证据。

### 23.3 可编辑参考稿与固定候选

| 动作 | 输入 | 输出与不变量 |
| --- | --- | --- |
| `hetu.working_copies.create` | task_ref、artifact_kind、source_format、title、base_refs、content 或 patches、parent_ref?、feedback_refs?、operation_key | 工作副本身份、首修订和固定请求引用；仅本任务允许类型，不创建正式章节／分集 |
| `hetu.working_copies.get` | task_ref、working_copy_ref | 固定修订、内容或窄内容引用、当前头与修订历史；旧修订不转读最新 |
| `hetu.working_copies.list` | task_ref、cursor?、limit? | 本任务参考稿身份、标题与当前固定修订，不返回其他任务或正文列表 |
| `hetu.working_copies.save` | task_ref、working_copy_id、expected、content或patches、feedback_refs、operation_key | 新参考修订、摘要和回执；同一副本 CAS，作者与 Agent 竞争不自动覆盖 |
| `hetu.working_copies.checkout` | task_ref、working_copy_ref、operation_key | 可选文件编辑交接：任务临时目录内的安全相对位置、基线摘要、格式、大小限制和 checkout_id；不授予 OS 任意目录权 |
| `hetu.working_copies.import_checkout` | task_ref、checkout_id、expected、file_sha256、operation_key | 核验普通文件、归属、字节与基线后导入新参考修订；原文件仍变化则冲突，不登记半稿 |
| `hetu.creative_tasks.submit_result` 扩展 | 固定 task_ref、request_sha256、working_copy_refs 或既有候选输入、feedback_refs、complete、missing_items、provenance、operation_key | 固定批次、候选／Draft 引用及回执；与内联内容／inbox 输入互斥，不改变正式作品 |

正文参考稿采用 Markdown，短剧参考稿采用 Fountain；资料草稿仍复用第21节的领域动作，不重复维护正式 Resource 事实。媒体二进制走固定 inbox，工作副本只引用已核验文件组。文本单项1 MiB；每任务最多100份参考稿，每份最多100个修订，每任务最多100条公开意见。预算由任务读取回执公布。超限提供拆分工作项的明确缺口，不静默裁剪；文件检出可分段编辑，但最终导入仍受发布预算约束。`revision` 类型工作副本只接受范围内 patches，或由这些 patches 渲染的只读预览；不得用普通全稿保存绕过 EditScope。

工作副本保存的 expected 为完整 WorkingCopyRef，字段定义见[29第22节](29-数据字典与Schema设计.md#22-持续协作上下文与反馈)。`base_refs` 与提交候选的 `source_refs` 均最多100项，创建、持久化、重开和提交保持同一清单，每项逐一核验属于固定任务；不能以缩减来源清单绕过保存限制。create／save／import 与新修订、head、原操作和审计同事务。提交固定一个已保存修订，后续 save 不能改旧候选。工作副本尚未正式提交时可供作者查看，不显示为待采纳候选或定稿；正式采纳仍只接收已提交且核验过的 Draft。请求升级、任务关闭、撤权、工作副本冲突或已采用资料均不能被 checkout 路径绕过。

共享审阅面板直接使用`working_copies.list/get`读取工作稿与旧修订。`get detail:page`只返回当前固定内容页及必要归属引用，不随每页重复传输历史；`detail:summary`的长历史通过既有JSON字段分页展开，`working_page_sha256`参与快照核验。任务目录提供原状态计算的`working_copy_count`，没有提交但有工作稿也可定位审阅。桌面任务桥接映射正式`hetu_read_working_copy`工具，不开放任意Core动作。阅读与原位意见复用候选分页和TaskFeedback，整稿意见同样固定确切WorkingCopyRef；历史查看不写正文、不提交成果或采纳。

### 23.4 公开反馈与继续修改

| 动作或步骤 | 输入 | 结果与边界 |
| --- | --- | --- |
| `hetu.task_feedback.save` | task_ref、固定 target_refs、expected_feedback_head、intent、public_comment、selected_refs、operation_key | 不可变 TaskFeedback；intent 为 preference 或 request_changes，仅表达任务内意图，不采纳或授权 |
| `hetu.task_feedback.list` | task_ref、candidate_ref?、after_cursor?、limit?；大结果可按result_path／offset／max_bytes与expected_result_sha256读取 | 按序公开反馈、所指成果、作者可见返稿及下一页；可按本任务固定候选筛选，保留原sequence；显式JSON分页返回feedback_page及feedback_page_sha256，每次重验同一列表快照，不含私密批注 |
| 预览继续内容 | 已保存 feedback_ref、task_ref、成果引用 | 本地组装精简继续提示词；不含全文聊天、授权秘密或未公开批注，无业务写入 |
| 宿主消息桥接 | 用户显式点击、当前会话、精确继续内容 | 协商能力可用才请求；响应只证明消息请求结果，不证明生成或返工完成 |
| 新成果确认反馈处理 | save／submit 的 feedback_refs 与实际结果 | 记录 Agent 声明已处理及对应成果；作者仍可判断未满足，不自动把反馈改为“作者已验收” |

InteractionDecision 保留 preference_only 语义。作者对既有选择点“按此修改”时，TaskFeedback 引用该决定及确切成果；单纯保存偏好不自动生成返工指令。反馈保存成功、发送成功与收到后续成果使用独立回执；发送失败可重用同一反馈复制继续提示词，不能换键重复保存或对付费生成自动重试。页面会话只可写本任务公开反馈，正式审核决定继续走第7节。

任务绑定MCP读取长意见超出单次预算时，恢复说明直接提供原`task_feedback.list`的任务、候选筛选、原游标及固定JSON分页输入，不要求切换到更大的管理范围。展开返回摘要后沿同一`feedback_page_sha256`核对；不重做保存或将截断内容视为完整意见。

位置反馈沿同一`target_refs`保存：candidate／working_copy可附`range={byte_start,byte_end,quote}`，context使用`context_ref`和必填range。偏移相对确切候选／工作修订内容或固定ContextEntry文本，从0开始、UTF-8半开且不超过16 KiB。Core核对原字节、摘要及本任务范围，不接受空范围、非字符边界、错引句、跨任务或结构化对象伪装文本。来源意见只要求本任务如何使用依据，不授予修改资料、正式正文或扩大编辑范围的权限；旧意见不随来源或候选头推进。

MCP Apps 仅在真实宿主能力、用户同意和当前会话范围内使用标准消息／模型上下文桥接。普通浏览器页面没有该能力，不伪造桥接。失权、任务关闭或请求过期时停止发送并清理显示；原生端仍可查看历史。网络／宿主消息的未知结果独立记录，Core 不宣称可以事务回滚外部消息。

### 23.5 工具投影、恢复与错误

稳定入口先提供 inspect／open 等窄发现；业务工具接受显式 task_ref，再在 Core 按该任务授权取交集。上下文、工作副本和反馈动作分别投影到 MCP 与 CLI，不提供任意 action/root/actor 的通用远程执行工具。无相应动作时明确 `capability_unavailable`，Skill 依输出合同改用文件交接，不调用猜测的工具名。

稳定 profile 的原操作窄工具 `hetu_read_task_operation` 投影到 `hetu.operations.get`，必含当前获权 task_ref 和原操作 ID 或动作／原键；不能移除 task_ref 后查询作品全部回执。嵌套候选或成果的 task_ref 必须与本次调用一致，包括请求修订与摘要。静态 Apps 资源只提供面板代码，不开放作品文件或按 URI 猜测任务的读取接口；单任务隔离 profile 的旧资源模板不自动成为稳定 profile 的能力。

恢复顺序：核验当前授权 → 打开原任务 → 核对请求版本 → 查询在途原键 → 读取工作副本／已提交候选 → 读取未处理公开反馈和缺项 → 继续现有工作。业务阶段和外部自报进度放在 data 内，AXI 状态仍使用13定义的枚举；Agent 自报“完成”不覆盖持久成果与作者决定。

| 错误 | 恢复与保证 |
| --- | --- |
| `permission_denied, task_closed` | 不返回内容或历史回执；保留作者可见数据，重新访问需明确授权 |
| `stale_request` | 新写入拒绝，返回获权的当前请求引用；旧成果只读，不自动转换新请求 |
| `revision_conflict` | 保留本地稿和对方修订，先比较再保存，不能静默改 expected |
| `context_unavailable, invalid_reference` | 指出缺失／不适用的获权引用，不扫描其他书或回退最新原文 |
| `budget_exceeded, capability_unavailable` | 返回预算或能力缺口及可继续步骤，不冒充部分内容为全量完成 |
| `integrity_failure, unsafe_path` | 不登记损坏或逃逸文件，不修改摘要洗掉外部改写 |
| `result_unknown` | 保存原输入和原键，回查原结果；不重新生成、提交或发送 |

这些是设计语义短名，发布时按13的 AXI 命名空间映射并登记精确错误 Schema。接入、权限、上下文、工作副本、反馈、原键恢复和真实宿主证据必须一同发布，不能只增加工具名或页面按钮。


### 23.6 双入口会话与业务执行

会话建立／恢复、发送、订阅事件、答复引擎请求、停止和关闭属于桌面会话宿主的控制面，合同归[39第4.3节](39-Electron与插件优先重构架构.md#43-agent-会话宿主)。这些控制不授予作品权限，也不因与可信桌面同进程就取得作者身份；本节不新增或暗示已有公开工具名。

嵌入Agent和外部Agent均通过独立CLI／MCP执行已发布业务动作，携带各自主体获权的精确management_ref或task_ref；Core继续检查固定输入、CAS、范围、撤权及原操作。桌面可信作者决定使用原作者通道，不通过引擎工具审批、聊天答复或普通MCP App消息生成批准。发送前预览确切上下文，附加资源不自动扩大任务输入或授权。

跨入口接续先恢复第23.5节的业务事实，再按引擎实际能力恢复会话或建立新会话。消息已受理、引擎轮次完成、Core成果保存及作者决定分别返回证据；无法核对投递时保留未知，先查原会话和原操作，不重发生成或改写任务身份。停止分别等待引擎回执、Core在途操作及提供方结果，不能把进程退出当成业务撤销。

运行中追加、排队、历史、图像和审批分别协商；不支持时保留输入并说明可用操作，不静默新建任务模拟接续。会话数据Owner见[29第22.1节](29-数据字典与Schema设计.md#221-agent-会话与双入口绑定)，实际支持状态由38维护，能力目录仅公布已实现的业务动作。

本轮控制面优先Codex，GUI与TUI共同使用会话应用服务。以下是窄宿主合同的责任划分，不是已发布的CLI／MCP动作名；实现后按实际类型和版本登记，不开放任意Shell或进程控制接口。

| 控制责任 | 必须校验的输入 | 回执与恢复 |
| --- | --- | --- |
| 建立／恢复会话 | 明确表面、Codex可执行文件与配置归属、固定WorkRef或无作品筹备、确切线程 | 会话身份、实际能力及owner代次；恢复失败保留原绑定 |
| GUI投递 | 会话与owner代次、本机消息尝试ID、固定上下文、明确目标及支持的模型参数 | 先保存尝试再发送；written、accepted、rejected和unknown分开，轮次完成不证明Core保存 |

内嵌会话附加来源复用既有读取用例，不新增聊天领域对象：任务通过`creative_tasks.get`、`working_copies.get`及`task_feedback.list`核对请求所属WorkRef和固定批次／工作修订／公开意见；任务消息提供locator及请求摘要，机器客户端仍先沿原任务连接取得准确TaskRef。专业对象通过`plugin_results.get`复用`extensions/host`的只读存储能力，读取固定Owner和修订，停用后继续可读；后续执行仍发现当前插件能力。附加与发送分别核对作品、会话及代次，旧回包不得替换当前草稿；已有固定引用只读原版本，不跟随头推进。

`creative_tasks.get`和`interactions.get`支持`detail:review`的审阅元数据投影，固定原请求、所选submission_ref、来源目录、候选摘要、意见头与决定；正文和完整来源沿现有读取动作展开。任务面板的大结果或摘要回执按原task_ref及submission_id读取该投影，不扩大权限或退回最新批次；正文用`creative_tasks.read_candidate`按需翻页。桌面任务桥接显式映射同一候选读取动作。会话附加与接续只需要身份时直接使用审阅投影和工作修订摘要，不传输全文验证引用。MCP超预算恢复保留原任务、批次和筛选条件，不能只返回通用能力发现。

`hetu.plugin_results.get`提供与桌面降级读取相同的机器能力：按当前精确作品、`owner_plugin_id`、`object_id`和必填`revision`读取已保留专业对象，返回原对象及摘要。它复用插件对象存储和完整性核验，不启动插件、不依赖包仍启用，不授予写入、正文采纳或插件执行权；撤销作品连接后仍拒绝。调用方核对已固定摘要；需要继续专业处理时另行发现当前兼容插件，不把只读成功当作可执行。
| TUI输入／调整大小 | 受管终端引用、owner代次、有界输入及合理cols／rows | 仅向绑定PTY传输；不接受调用方任意命令、cwd或环境变量，不从回显推断成功 |
| 查询／订阅 | 会话身份、投影游标和连接代次 | 分页历史与有界事件；迟到事件不能修改新owner，原操作另由Core查询 |
| 答复引擎请求 | 原请求／轮次／连接代次、允许的答复枚举 | 过期或重复答复拒绝；不生成采纳、定稿或费用批准 |
| 停止／关闭 | 原会话、原轮次、owner代次及明确关闭范围 | 保留请求回执、终态及进程状态；失败为待核对，不能直接标ready |
| 切换GUI／TUI | 原／目标表面、确切线程、切换原键及版本化基线 | 冻结投递、核验轮次边界与旧表面控制释放、转移输入权、连接同一服务及重验；独立进程回退另核验旧引擎退出；未知不重发或双启动 |
| 默认界面与外观 | 当前local_settings修订、确切偏好变更 | 复用共享设置及auto／confirm；只影响显示或新会话，不偷偷切换执行端 |

默认auto下，当前工作区的业务写入直接执行既有Core用例；confirm只集中确认本次业务计划，不把每个会话控制动作变成新的审批。两种模式都不放宽机器范围或确定性业务约束。GUI、TUI、外部MCP App对同一任务、原操作及成果的读取必须一致；协议字段、PTY字节和聊天文本不能充当领域指令直接写作品。

## 24. 可选模型服务与固定计划

图片候选可携带 `image_category` 及 `subject_refs`。分类限 character、scene、prop、illustration、costume、other；封面身份只由 cover 任务确定。对象引用为固定设定修订中的 entity_ref，或固定文档的 document_id + revision_id，且必须属于该候选声明的来源。Core 验证存在性与范围后写入不可变批次，拒绝文字候选附带图片字段。关联只控制展示，不授予编辑、素材采用或封面选用权。`hetu.interactions.get` 可携带 submission_id 回读指定批次及核验后的等比预览；省略时读取最新批次。

文字与图片模型使用作者本机配置的 HTTPS OpenAI 兼容渠道，或经 `hetu website` 同源服务端消费 Cloud 开放平台。动作输入唯一源为 `contracts/schemas/model-service.schema.json`，动作与 MCP 映射分别由 `contracts/actions.json`、`contracts/tools/catalog.json` 管理；CLI 使用相同 `call` 合同。

已有作品的图片参考任务可由 Agent 使用作品范围的 `hetu.image_tasks.preview_prompt`、`hetu.image_tasks.prepare` 准备，分别映射 `hetu_preview_image_task`、`hetu_prepare_image_task`。调用方明确提供作品目录和 scope_ref，保留预览返回的固定输入、expected_scope 与原操作键；仅接受 `cover`、`artwork`，拒绝正文 edit_scope 与资料修改 resource_scope。此入口只保存本地参考任务，不外发、不付费、不选用封面或素材。任务返回后，使用同作品的精确任务连接继续；不因此取得稳定连接登记、其他作品或作者决定权限。

| 动作 | 行为 |
| --- | --- |
| `hetu.models.list` | 读取本任务当前账号的文字或图片目录、价格、限制和本机默认选择 |
| `hetu.model_tasks.list` | 读取本任务的固定计划及批准状态 |
| `hetu.model_tasks.prepare` | 本机保存确切模型、输入、报价、请求摘要、账号与环境，不发送正文 |
| `hetu.model_tasks.authorize_usage` | 根据当前 Agent 对话的实际授权登记任务、渠道和请求数／Credits 上限，不执行生成 |
| `hetu.model_tasks.approve` | 仅可信作者入口，绑定计划摘要及单次 Credits 上限或供应商计费批准 |
| `hetu.model_tasks.submit` | 在联网前持久记录已提交标记；每计划至多一次创建请求 |
| `hetu.model_tasks.get` | 查询原计划及远端原操作；结果未知不重新生成 |
| `hetu.model_tasks.collect` | 校验原结果，写本任务候选文件并返回提交入口 |

所有动作携带 task_ref，稳定连接先核验完整 sha256 后归一到领域引用。单计划作者批准不向 Agent 开放；Agent 使用对话任务授权，并记录真实授权说明和来源，不伪装作者签名。模型渠道设置由共享私密Owner持有；Electron和 `hetu.model_settings.*` 会话入口复用同一状态与CAS，响应不含连接凭据。网络执行不持有作品锁，成功与失败结果保存前均重验请求、任务关闭、账号及环境。

目录和计划可显式指定 `channel_id`，不修改全局默认渠道。任务授权固定渠道身份集合、宿主与授权修订，提交时将额度预留和已提交意图放在同一事务。额度内连续执行，达到上限才在对话追加授权；换操作键、重复登记和充值均不能重置已用额度。明确余额不足且未扣费的失败释放原预留；充值后通过 `resume_from_plan_id` 关联唯一恢复计划。建单前的余额拒绝保存本地明确回执，查询不依赖远端存在操作；未知结果保留预留，仅沿原计划查询。

`core/src/application/model_tasks.rs` 负责动作路由与合同入口；子模块分别负责计划、单次批准、任务额度授权、网络执行、失败恢复和成果收集。充值恢复资格由同一规则约束预留释放、恢复提示与替代计划创建；结果收集不承担费用授权或网络重发。

准备、批准仍使用普通本机 operation_key 回执。远端提交和收集以原 plan_id 作为恢复身份，不能通过换 operation_key 重新下单；网络失败后调用 model_tasks.get。文字输出 `{text: string}`；图片仅走临时生成，取得后验证大小、摘要、格式、尺寸和完整解码。collect 不采纳或定稿，Agent 按原 output_contract 提交候选；改稿继续受 edit_scope 限制。

平台计划携带 `billing_policy_version` 与 `estimated_credits`，作者批准 `max_credits`。自定义计划须声明 `billing_mode: provider`，禁止填写两项 Cloud 报价字段；作者以 `provider_billing_accepted: true` 批准供应商单次请求，不提供虚构的金额上限。自定义渠道的地址、模型配置和密钥引用摘要固定在计划中，凭据不进入作品；返回仅接受完整可解码的 Base64 图片或闭合文字 JSON。发送标记持久化在本机私密 journal，未知结果不自动重发，也不伪造供应商查询能力。

作品内封面任务的图片候选由作者通过 `hetu.covers.select` 的 `source.kind: creative_task` 选用，携带原 `candidate_ref`；Core 核对作品、任务、批次及图片，保留固定请求、提交及候选来源，不将模型候选改记为作者导入。原生封面入口读取同一任务成果并执行作者选用；生成计划与费用在外部 Agent 对话引导确认，经可信本机确认通道绑定实际决定，不把模型计划表单作为作者必经界面。

## 25. 全软件联动与操作提案合同

### 25.1 用例覆盖与入口

本节定义全软件 Agent 联动所需的应用合同。已发布动作和工具名称以 `contracts/actions.json`、`contracts/tools/catalog.json` 及安装制品的能力发现为准；实施覆盖由[20第7节](20-实施路线与里程碑.md#7-全软件-agent-联动的实施准入)追踪。下表是用例要求，不授权调用尚未发布的名称。

| 用例 | 机器必须能完成 | 人的决定与执行约束 |
| --- | --- | --- |
| 无作品筹备 | 开始筹备、讨论方向、保存资料及候选、回读恢复 | 不要求预有 task_id；只分配独立筹备，不获得既有作品权限 |
| 创建小说或剧本 | 填充创建输入、预览新目录与身份、创建并回读、准备首个任务 | 明确新目录与授权；禁止覆盖或接管既有作品，不自动采纳正文或定稿 |
| 管理作品结构 | 读取获权目录，准备卷章／分集的新增、排序和归属变更 | 确切目录 CAS；不能以重排改变正文、身份或定稿 |
| 维护资料与设定 | 保存获权草稿、准备资料／设定变更、固定来源及差异 | 采用、解锁和修改已采用事实各自独立确认，不以能读替代能改 |
| 创作与返工 | 按固定上下文与编辑范围维护参考稿、提交、读取意见并接续 | 保留作者正文与未保存缓冲；实际采纳、作者编辑及定稿分开 |
| 导入导出 | 固定文件输入、解析、填充映射、预览损失和选集、获权执行、核验产物 | 显式文件／目录授权；不得读任意路径或默认为全部内容拥有再分发权 |
| 版本与恢复 | 查询状态、准备快照和冲突方案、查询原操作、执行确切获权动作 | Git 外部目标、文件集合和副作用单独核验，unknown 不换键重发 |
| 设置与接入 | 查询可公开的本机配置、检查扩展、准备并执行获权偏好或安装变更 | 秘密不进入普通读写；不使用工作区能力改变系统或全局配置 |

### 25.2 权限层次

| 能力 | 可做什么 | 不意味着什么 |
| --- | --- | --- |
| 发现 | 查询实际版本、用例、输入 Schema、权限要求与限制 | 不扫描书库或泄漏作品名称、路径 |
| 读取 | 在明确对象、修订、字段和预算内读取 | 不获得编辑、外发或跨作品权限 |
| 草稿维护 | 在明确任务内保存参考稿和未采用资料 | 不推进作者正文、设定、选用及定稿头 |
| 操作准备 | 提交完整结构化输入，得到固定预览、差异和待审提案 | 不等于已批准或已执行；不能借预览读取范围外文件 |
| 获权执行 | 在已有用例授权或确切批准内执行一次确定性事务 | 不授予通用作者角色、任意动作或后续扩大范围 |
| 作者决定 | 可信作者会话对固定提案作出采纳、拒绝、授权或定稿决定 | 不能由模型自报身份、普通公开反馈或模拟点击替代 |

正常可恢复的读取与获权草稿维护无需逐次弹确认。允许的批次操作固定整批输入及影响，不让作者逐项抄录或逐次点击同类操作。创作取舍和高风险副作用在必要节点审阅；已有确认仍有效时复用，不因接口换成 CLI/MCP 再次索取相同决定。

任务引用与作品管理范围分别建模：TaskGrant 限定创作任务，WorkspaceGrant 限定明确作品及管理用例，CreationGrant 限定新建范围。单任务授权不自动变成作品管理授权；管理授权不自动解锁设定或获得定稿权。首次无作品时允许创建隔离筹备，正式目录执行仍按明确的新建授权核验。授权留在本机私有存储，Prompt、上下文引用、已知目录和 UI 路由均不构成授权。

当前有限新建切片返回 `management_ref={grant_id,scope_ref}`。私有登记将客户端、筹备路径和一个全新作品路径绑定；稳定入口只允许核验后的筹备读取／保存／创建，以及该作品的读取、空文档／分集创建和首任务准备。`target_path` 必须等于预留路径，不能用任意目录替换；非空目录和链接拒绝。`hetu.creative_tasks.prepare` 仅为相同客户端派生 TaskGrant，后续创作使用完整 `task_ref`，管理引用不参与采纳或定稿。旧作者入口的 `author_only` 保护保持；内部窄授权单独校验，不将管理连接改为作者。`hetu.collaboration.revoke_management` 仅供可信作者撤销当前作品的新建管理授权和派生任务，撤权在原键重放前重新校验。

稳定能力目录描述精确管理授权下的 Agent 变体，因此不会沿用作者入口的 `author_only=true` 标记。该标记不授予权限，实际执行仍核对管理引用及允许动作；作者入口的合同保持独立。导入、导出和交付预览作为获权只读能力交接，正式执行继续走固定方案及独立批准。

作品管理授权不包含任意本机文件读取权。Agent 调用 `documents.preview_import`、`assets.inspect` 及准备导入方案时，使用 `inline_source={filename,base64,sha256}` 提交宿主已授权读取的明确字节；Core 验证文件名、编码、摘要及8MiB原字节上限，不替 Agent 打开 `file_path`。作者的原生文件选择器仍可使用路径导入。内联原稿预览和完整方案另限制为7MiB序列化结果，超出时明确返回预算错误并要求拆分；不先登记不可审阅的方案。媒体检查仍只承诺签名与摘要，不等同完整解码或版权审核。

### 25.3 页面上下文与交接

页面把 `view_kind`、明确的 scope／object 引用、固定修订及摘要、可公开状态、相关任务／提案和原操作引用交给 Core 生成交接。无作品时 scope 为明确筹备或未分配状态，不能虚构作品 ID。未保存缓冲单独标识，除非作者明确交接固定快照，否则不作为机器可读原文。

Core 从实际用例及授权生成可操作能力、必要缺项、所需决定和恢复方式；页面不维护另一份动作白名单。完整提示词指导所选 Skill 发现能力、读取范围、执行并回读，缺少输入由 Agent 在对话中澄清或提出方案，不要求作者回 GUI 填字段。复制只产生交接回执，不宣称已发送、运行或完成。

GUI 路由和定位引用帮助人审阅相同对象；CLI/MCP 不依赖页面先被打开。Apps 和本地页面消费相同上下文，不能通过渲染任意操作按钮扩大权限。

### 25.4 固定操作提案与执行

操作准备复用对应领域用例的 Schema、预览和校验，形成不可变 OperationProposal：确切动作与合同修订、固定输入与摘要、目标对象及预期版本、影响集合、来源、发起主体及所需决定。准备不产生所提议的正式业务写入；它可以持久保存提案和原操作回执。损坏引用、未授权读取或不支持的动作在准备阶段明确拒绝。

作者审阅成果、差异和影响后，可信确认通道记录 AuthorDecisionRef，批准精确绑定提案摘要、执行动作、授权主体、范围、限额及有效期。Agent 获得的执行凭据为本机可验证的窄授权引用，不是业务 JSON 中的 `approved=true`。模型不能提交自己的 AuthorDecisionRef，也不能用通用 actor 或任意 action 冒充作者。

执行重验当前权限、未撤权、输入摘要、CAS、来源及副作用目标。批准后字段变化必须准备新提案，不能修改原提案或把旧批准转给新目标。成功原键重放返回同一结果；回执丢失查询原操作。执行与确认分别记录来源：Agent 执行的事实不冒称作者手动编辑。

有限新建和已明确授予的草稿管理可按对应合同直接执行，不为所有操作强制创建提案；需要作者决定的用例统一采用该模式，不能为规避 `author_only` 暴露通用作者句柄。已执行提案与对应领域结果共用操作身份，提案不成为第二份正文、设定或作品目录。

当前作品范围的已发布切片使用 `hetu.handoffs.get` 生成真实能力和固定对象交接；`hetu.agent_operations.prepare/list/get/decide/execute` 管理单项固定方案。`decide` 仅可信作者可用，MCP 不暴露批准工具。`prepare` 复用明确允许的本地域用例 Schema 和校验，固定预演产生的对象身份、正式文件字节、变更前摘要及作品基线；仅方案和回执进入事务，不提前提交正式内容。`execute` 在相同作品锁内重新检查批准、有效期、摘要及原文件，正式变更与方案执行状态同一事务提交，审计保留 Agent 身份。原方案成功结果可重复回读，不再次写入业务内容。

允许的动作包括作品资料、空文档、卷章、大纲、未锁定设定、剧情校正、短剧项目／分集／骨架、协作任务准备、素材元数据与原文件导入、资料关联、线索、文稿导入和固定交付，以及确切 Git 操作。可准备动作由 Core 的 `hetu.agent_operations.catalog` 持有；正文保存、采纳、定稿、解锁、封面选用及问题处置可在作者对确切结果作出决定后执行固定方案。任务权限不会因此扩大；模型费用仍走独立合同。新任务执行后为同客户端派生独立 TaskGrant，结果返回 task_locator，再通过稳定连接 open 获得完整 task_ref；不因此获得整库权限。Schema 和状态词汇见 `contracts/schemas/agent-operation.schema.json`，MCP 名称从工具目录发现。

资料草稿的`hetu.resources.create/update`复用同一固定方案机制。创建固定新资料身份与原字节，更新固定既有修订CAS及新字节；批准前不推进资料头。审阅直接展示待保存正文和来源，更新同时读取所固定的旧修订作比较。执行仍保留Agent身份，准备键、决定键与执行键各自幂等；普通管理／任务引用不绕过共享confirm策略。

精确作品连接读取管理方案目录时，存在`work_ref`字段的动作Schema将其设为当前固定作品并列为必填；该字段属于待准备动作的`input`。外层方案的归属不能代替内层领域输入，也不能以缺字段错误要求作者扩大授权。

已有作品的 `hetu.collaboration.authorize_workspace` 与 `workspace_access` 仅可信作者可用，返回带 grant_revision 的 management_ref。私有授权绑定客户端、作品身份、目录 dev/ino、修订和期限；每次读取、执行及重放都核验。状态查询使用相同目录身份规则，身份变化时返回未授权；作者从当前已打开作品发起会话或固定交接时，宿主沿原连接用例重新核验并绑定当前目录，不能继续使用旧引用或让Agent绕过校验。撤权后再授权推进修订，不能复活旧管理引用或旧派生任务。`hetu.collaboration.created_works` 分页列本客户端有限新建的有效作品，由原生书库核验并接纳，不公开整库目录。

`workspace_access.git_authorization_current`比较当前可信宿主私密批准目录与既有管理绑定，只返回布尔值，不回显路径。查询不更新绑定；作者明确发起协作时沿`authorize_workspace`更新，目录变化使管理修订推进，旧管理引用及原快照执行范围继续按原合同核验。

`execution.initialize`的成功初始化沿同一客户端新建登记接入`created_works`，身份及类型由实际工作区作品目录读取，位置和目录身份只保存在原本机映射。重放只补缺失记录，已有撤销／过期／身份变化不自动再授权；普通读取和已有目录打开不产生新建登记。统一执行成功的`creative_tasks.prepare`与创建任务的`agent_operations.execute`同样派生原TaskGrant，并在原结果提供`task_locator`；外层执行或工具成功不代替内层成功。跨客户端、confirm未确认、错作品及旧任务撤销保持拒绝。本机映射提交失败后沿原业务键恢复，不重复创建作品或任务。

两动作可显式携带 `work_ref` 收窄到单个创作对象，授权标识按工作区、类型、对象和客户端分别生成。该范围的能力发现及列表只反映获权对象；同名、同根和关联不扩权。关联可回读固定关系元数据，另一端正文需独立授权；不能确认另一端当前修订时返回未知，不伪报没有新版。操作按授权隔离原键与回执，不能通过 `operation_id` 绕过范围读取。旧的工作区授权仍按其原明确范围解释，不能当作单对象隔离的证据。

精确小说／剧本授权可读取本作品 `documents.list/get/history`。目录显式携带 work_ref；单篇与历史按真实文档归属核验，不按题名或目录推断。视频授权不提供小说／剧本正文动作。稳定入口的获权能力回读给出当前 work_ref，并将目录与任务列表 Schema 收窄到该引用；列表、正文与历史读取均不授予正文保存、采纳或定稿权。

`creative_tasks.list` 在同一 work_ref 下按 target_document_id、状态及游标查询，只返回本作品任务摘要和可恢复的 task_locator；取得摘要不代表取得 TaskGrant。沿 locator 打开后使用返回的完整 task_ref；缺任务授权保持 forbidden，不自动派生、不重建。游标绑定当前管理授权修订、筛选和结果快照，撤权再授权后旧游标失效。

普通方案固定 UTF-8 与必要原文件二进制写集，总量不超过8MiB，before_files 与写集一一对应。导入保留审阅时原字节，外部文件后来改变不替换固定输入。素材导入、交付和 Git 使用 deferred 执行：先落 executing 意图，按固定子操作键或确定性 Git 身份恢复，再提交结果。导出沿原交付事务恢复，不能换键重复产出；执行中不能改变批准决定。

Git 读取动作 references、read_version、merge_preview 提供版本线、固定历史和冲突。方案可准备 init、branch_create、branch_switch、merge、remote_save、fetch、push、pull。版本线切换与合并只组织 Git 记录，保留当前工作文件、领域修订和真实 index；历史内容另供比较，不能 checkout 覆盖作品。合并固定父节点、冲突选择、身份与时间；fetch 固定提交并 CAS 更新追踪引用，push 固定提交并以远端原引用校验。仅接受不含凭据的 HTTPS、SSH 或本地绝对路径；禁用 hooks、自定义 helper、地址重写和交互输入。当前同步依赖系统 Git/SSH，实际服务商鉴权应分别验收。

`hetu.findings.suggest/suggestions` 绑定 report_id、finding_id 和当前处置修订，保存 Agent 建议而不修改正式处置。作者可把建议带入处置页，最后独立确认。报告或处置变化后建议标记过期，不自动搬到其他问题。

### 25.5 结果、观察与失败

机器回执返回确切对象／修订、实际作用、状态、待审或执行引用及可继续步骤。原生端按对象修订刷新已保存投影，保留本地未保存缓冲和焦点；不用整页刷新掩盖冲突。Agent 可读作者允许公开的决定与反馈，不读私密批注或确认凭据。

缺输入、无权限、待作者决定、版本冲突、能力缺失、执行失败及结果未知分别返回结构化状态，不统称“请回软件操作”。没有已验收的可信宿主确认时定位原生提案审阅页，人只审阅具体决定；普通操作和资料填写继续通过机器完成。Computer Use 不作为本合同的正常执行或批准通道。

### 25.6 图片图组与角色视图

`hetu.creative_tasks.submit_result` 的图片候选可带 `image_category`、`subject_refs` 及 `image_view`。视图枚举由 `creative-task.schema.json` 的 `image_view` 定义；只用于 `character` 或 `costume` 图片，且须关联一个固定角色。其他图片类型不能伪装成人物视图，文字候选不能带图片字段。同一提交可以包含多个视图，数量仍受原任务限制，每个候选保存独立文件摘要与视角；CLI、MCP、原生和资产库读取同一记录。

单人形象或正面可作为角色卡片主图；三视图、侧面和背面保留在角色图组。多人情节图使用 `illustration`，不参与角色主图选择。原图裁出的单人视图属于文件派生，不产生新的模型请求；提交来源记录原图摘要及裁切像素范围，保留完整原图。软件展示视图标签和固定批次，不以视图字段承诺图片身份一致，视觉一致性仍由 Agent 核对及作者审阅。

### 25.7 本机设置与安装方案

`hetu.local_settings.get/prepare/get_operation/execute` 在 Electron 架构中由独立 Rust 本机服务持有，稳定 CLI/MCP 直接复用，无需窗口或子 CLI。旧原生 LocalAutomation 保留原偏好域与原方案，不和新宿主双写。公开 `hetu.local_settings.record_decision` 可依据当前会话的真实用户指令登记确切方案决定；桌面 `local_settings/host` 使用同一决定实现。登记不执行，执行仍核验原客户端、状态版本、摘要与基线。偏好白名单包括语言、主题、书库布局、自动保存、字体、字号、行距、缩进、Git 作者和默认客户端；密钥与私密模型配置不回读。

阅读设置第二版在同一动作中增加`reading_profiles`字段级更新、文稿纸色和独立写作开关，完整存储与旧字段投影由29拥有。固定方案使用迁移后的完整基线，嵌套补丁只修改指定字段，禁止用省略字段清空另一个档案。旧操作回执原样恢复，不因升级重发；旧基线的未执行方案显示冲突。GUI排版沿可信`update`即时保存，普通Agent仍准备确切方案，不获得作者通道。

桌面机器连接安装通过同一本机App Server的私有`local_settings/request`传递`{client_adapter, request}`；request仍是公开动作、合同修订及输入信封，经Core按Agent身份核验。它与`local_settings/host`共享顺序队列，避免本机设置回读与另起CLI竞争锁；不把安装执行变成作者身份，也不提供作品或通用Shell入口。设置窗口仅开放专用安装IPC，作品授权仍走原工作台通道。

共享会话偏好包含 `agent_session.bots_enabled` 与 `agent_session.confirm_new_bot_chat`，参数Owner为 `contracts/actions.json` 的本机偏好补丁；默认值归 `contracts/agent-session-defaults.json`。v6本机设置对旧版保存原字节并原子迁移。Bots总开关由Core在实际派发的共享策略锁内核验，不改变原会话读取、草稿保存、停止、中断和原键查询；新聊天询问仅为桌面偏好，不增设机器审批。

快捷键使用可选 `preferences.shortcuts`，通过既有 `hetu.local_settings.prepare/execute/get_operation` 与可信设置保存；配置包含 `bindings` 和 `terminal_policy`，默认目录归 `contracts/shortcut-defaults.json`。缺省配置不触发旧文件改写。动作ID、按键代码、修饰组合、数量与重复必须核验；录制或机器写入不运行绑定动作。UI冲突检查与实际派发复用同一目录和上下文，旧修订及同键异输入沿原设置事务拒绝，结果未知只查原操作。原生菜单与Web派发消费同一有效配置，MCP App不装配独立桌面按键Owner。

可信作者的 `local_settings/host` 使用 `method:bots` 读取全局配置并修改已有Bot，输入复用 `contracts/schemas/external-execution.schema.json` 的私有 `bot_settings` 子合同。它不接收WorkRef重绑定、创建或会话派发，不登记机器权限；普通 `hetu.bots.request` 仍按原客户端与确切作品核验。电脑设置的权限打开和重置沿专用作者适配执行，普通电脑Schema不接受权限申请。独立电脑技能包含在 `agent_connection` 固定包中，安装、指纹核对和原键恢复保持，题材套件关联不变。

独立桌面的 `ExecutionSettings` 先保存Bot配置原键和输入，并提供私有 `pending` 与 `acknowledge` 用例；它们不转发为Core的新动作，也不向普通CLI/MCP开放作者身份。页面按原键查询或继续后核对固定回执，再清除同一恢复记录；Core成功与IPC回执到达分别处理。MCP App不初始化此执行设置服务；App桥接及服务端拒绝会话、Bots、电脑控制和引擎发现等桌面私有请求，确定性作品执行与共享偏好仍使用原合同。外部宿主Agent继续以独立机器身份调用已发现的CLI／MCP动作，不继承App作者通道。

方案绑定 Owner、客户端、完整原值、套件指纹与安装目标、可选工作区身份和24小时期限。执行使用跨进程锁、CAS及可恢复事务；偏好和方案结果原子提交，executing 只接续原键与固定包。设置变化导致冲突，不能强行覆盖。套件选择可独立保存，受管安装按实际客户端能力执行；Codex 安装未知先只读核实官方登记及全部缓存字节，不自动重复安装。MCP Apps 的 `ui://hetu/operation-view/1` 只读方案及状态；批准来自可信作者工作面，任务面板的偏好和意见不构成批准。详细私有边界见插件20第21节。

## 26. 独立创作对象与视频用例合同

本节是待按合同修订交付的应用用例要求，不预先发布或猜测CLI命令、MCP工具名和SDK符号。入口必须通过实际能力发现取得动作、Schema、限制和恢复方式；现有第24节的文字／图片固定计划不因此获得视频能力。数据语义见[29第24节](29-数据字典与Schema设计.md#24-独立创作对象与视频数据)，实施跟进见[38](38-创作工作台重构执行计划.md)。

### 26.1 对象、来源与授权

| 用例 | 输入及基线 | 成功结果与约束 |
| --- | --- | --- |
| 列出／打开创作对象 | 获权范围、类型、明确WorkRef或分页游标 | 小说／剧本／视频投影与精确版本；无权对象不出现在计数或摘要，不扫描任意本机根 |
| 筹备并创建独立对象 | 固定筹备、kind、必要资料、新目录或明确同根创建范围、原键 | 稳定对象、保存位置、登记及首任务引用；video不要求novel／drama，已有对象不重建 |
| 准备／建立来源关系 | 两端固定引用、关系类型、各自权限、必要快照及权利声明 | WorkLink及实际快照摘要；跨根分步恢复，反向列表派生，不同步可写正文 |
| 查询变更影响 | 旧固定来源、所选新修订、获权下游与分页 | 确定引用变化及其实际依赖位置；语义影响注明Agent建议，不自动改下游 |
| 归档／删除／移除登记 | 精确对象、固定影响清单、expected、所需作者决定 | 只影响本次明确范围；同根其他对象和共享媒体保留，整根删除另一个动作 |

对象授权与文件系统授权分开，WorkRef不等于权限。同根WorkspaceGrant如具有较大范围须明确显示，不能冒充已经实现单对象隔离；新的窄授权必须在Core落地并经负例测试。任务和生成计划均固定具体对象，请求不得借来源链接读取其他对象。跨对象写入需要精确提案与相应授权，不提供全局activeWork或整库执行。

关联动作以 `work.schema.json` 定义的输入为准：

| 动作 | 必要输入 | 回读与限制 |
| --- | --- | --- |
| `hetu.work_links.get` | work_ref、link_id，可选 revision；稳定 CLI/MCP 可另传 related_management_ref | link、sha256、current_link_ref、另一端可读性与固定资料；单端精确授权只返回关系元数据，两端分别获权后才读取确切关联作品 |
| `hetu.work_links.update_source` | 目标 work_ref、当前 link_ref、同一来源的 source_ref、目标当前 target_ref、operation_key | 追加关系修订；不更换两端作品、不改旧任务或正文，实际变更走固定方案 |
| `hetu.work_links.set_archived` | 目标 work_ref、当前 link_ref、archived、operation_key | true 解除、false 恢复；目标单对象授权可准备方案，来源授权不能替下游管理；恢复拒绝重复有效关系 |

详情交接使用 `view_kind=related_works`，object_ref 包含 work_ref、link_id 和可选 link_revision，fixed_refs 返回对应历史的摘要及固定两端。旧版交接仍指旧版，不把更新依据当作替换历史。另一端读取失败返回 unavailable 与错误，当前性为 null；缺权限返回 requires_authorization，不探测另一端当前状态。固定作品资料不等于章节、设定或媒体快照；跨根来源继续遵循必要快照与分别获权合同。

稳定入口在同一客户端下分别核验 management_ref 与可选 related_management_ref，后者只用于本次确切关联的另一端资料读取，不进入 WorkLink、任务、操作方案或结果回读。两份授权不能互换端点，不能读取第三个对象；读取之后任一授权的范围保持原样。错误对象、撤权及再授权后的旧引用返回 forbidden；资料损坏保留关系元数据并返回 unavailable，不以当前资料替代旧版。此参数不授予新建关系、更新依据、正文读取或写入能力；直接工作区入口不接受它，机器调用先读稳定入口公布的 Schema。

### 26.2 制作与媒体用例

视频分集目录维护使用以下已定义动作，Schema唯一源为`contracts/schemas/work.schema.json`；稳定Agent通过固定管理方案准备、记录真实决定并执行，不能自报作者身份。

| 动作 | 必要输入 | 结果与限制 |
| --- | --- | --- |
| `hetu.video.episodes.update` | `project_ref,video_episode_id,expected,title,brief,archived,operation_key` | 分集修订与摘要；核验项目归属、项目与分集CAS；不改媒体或工程 |
| `hetu.video.episodes.reorder` | `project_ref,episode_refs,operation_key` | 项目修订与摘要；完整且不重复的原分集ID序列；保留各分集身份及修订 |

归档项目拒绝新增、修改及重排分集，恢复项目后可继续。原键恢复先于当前头检查；同键异参拒绝，历史元数据与当前组合分别回读。`episodes.get`返回当前`project_ref`便于准备差异，不据此构成固定全季组合。

| 用例 | 必要输入 | 成功回读 |
| --- | --- | --- |
| 保存分镜与镜头 | 固定制作依据、镜头顺序、必要资产、前版expected与原键 | 新分镜修订、来源和缺项；不修改剧本对白 |
| 准备并接收预演 | 分镜／资产快照、animatic或whitebox、外部工具与工程、结果清单 | 实际媒体、技术核验、临时声音标记及工程依赖；认可另行决定 |
| 固定视频生成计划 | 精确型号模式、Prompt、参考顺序／职责、画幅时长声音、任务授权与费用范围 | plan_ref及摘要、适配检查、需要的决定和预计／未知费用，不泄漏Key |
| 执行／查询原生成 | 固定plan_ref、真实授权、原操作及提供方任务 | 实际状态、结果或unknown；不得换键重发，取消请求不等于提供方已取消或退款 |
| 接收媒体与外部工程 | 原任务、实际普通文件及清单、摘要、类型、来源／权利 | 不可变MediaArtifact、流信息和明确失败；音视频不伪装为文本Draft |
| 保存剪辑并接收渲染 | 固定源片段范围、音画字幕、工程、时间映射、expected与原键 | EditRevision、实际可播渲染、依赖及验证结果，不是只有工程文件或任务成功 |
| 保存／读取位置意见 | 固定成果及文字范围／图片区域／媒体区间、作者原话、related_refs | 原TaskFeedback及继续交接；不推导批准、不覆盖旧意见、不自动唤醒Agent |
| 认可／选用／确认成片 | 确切成果及用途、前一决定expected、可信作者能力 | 独立MediaDecision；预演认可不确认成片，片段选用不确认剪辑，撤回不能撤别的新版 |
| 导出文稿／成片／工程 | 固定对象与修订、profile、实际依赖、权利及排除、原键 | 包清单、产物摘要、技术核验及接收方可恢复说明，无发布副作用 |

图片区域复用`hetu.task_feedback.save/list`及原任务接续：`target_refs`中的图片候选可带原图整数像素`image_region`，Core先核验任务／批次／候选身份与实际图片类型，再核验矩形边界；`selected_refs`仍须是本次目标中的确切引用。CAS、原operation_key、未知恢复与公开意见读取保持，保存意见不创建新图片或改变当前封面。机器端读取原批次后才能处理区域，不把旧坐标套到新版。

`task_feedback.list`可用`feedback_ref`精确筛选原意见并沿既有JSON分页返回必要字段；不新增意见读取事实源。图片历史继续经共享`TaskReview`只读用例准备，复用`taskSourceContext`核对当前作品、原请求与反馈，返回公开固定引用及继续提示词。宿主投递沿原草稿能力处理，业务读取、草稿接收、模型返稿和作者决定分别取证。并发冲突恢复只重读当前固定批次和最新意见头，保留作者未保存内容；未知保存仍沿原journal恢复。

媒体检查至少区分文件存在、摘要匹配、完整解码、实际画幅／时长／音轨、内容观看范围和作者决定。任何失败保留原调用及错误；有部分可用结果时分别返回，不把缺声音或缺片段隐去。播放器只读取已核验受管引用，不访问供应商临时URL或任意本机路径。

### 26.3 固定输入、恢复和预算

`hetu.video.media.save`可附带`caption_tracks`，字段以[视频审阅Schema](../contracts/schemas/video-review.schema.json)为准。Core核验轨ID唯一、标签与语言、同作品固定WebVTT及可选保留专业来源；不执行字幕插件或复制其解析器。带字幕保存为新成果，`previous_media_ref`只关联前版，不继承旧反馈。`video.media.get`回读固定轨引用；字幕资产通过`assets.import/get/read_blob`共用现有来源、权利、分块和原键恢复。交付预览列出固定字幕文件并重新核对当前权利，单个视频文件导出不能冒充已交付字幕或专业工程。

所有变更先授权和查原键，再核对expected及输入摘要，最后执行本次可恢复事务。费用副作用与本机登记分别保存；提交超时或回传丢失为unknown时，仅查询提供方原任务。若提供方无法查询，保持未知并告知人工处理，不自动创建新计划“试一次”。超范围、超额度或型号模式不支持在联网前阻断。

媒体上传、单文件、总批次、返回元数据、预览及外部工程分别设有界预算，数值由已发布合同冻结并可发现。大视频不编码进一条MCP文本；文件流、固定清单和受管预览分别处理。输入仍在变化、摘要不符、符号链接、目录越界、超限、缺依赖或不安全工程附件均明确拒绝，不能返回空成功。

意见锚定旧媒体与实际时间基准；新版按明确EditTimeMapping提供定位建议，无法确定则只看旧版，不迁移作者意思。按意见返工引用原任务、反馈、修改层次及新成果，保留未改片段和作者缓冲。扩大来源、替换正式素材或增加费用范围需新的明确决定。

CLI、MCP、MCP Apps、本地页面和原生端共用上述用例；Apps只在已验证宿主中提供局部交互，不公开模型可调用的自批入口。宿主不支持继续消息时复制同一任务引用，不要求返回GUI填制作表单。错误映射沿已发布错误合同，新增错误随Schema一并发布并覆盖恢复负例。

## 插件优先重构的接入边界

`documents.preview_import/preview_export`、`bundles.preview/verify` 及其固定写方案支持精确作品范围，输入显式声明 `work_ref`，Core 逐项验证归属。导入小说章节固定 `novel_expected`，剧本分集固定 `drama_project_ref`；目录、正文和原稿来源同事务提交。旧调用不隐式推断新归属。字段唯一源为 `contracts/schemas/delivery.schema.json`，流程及渲染边界见[插件20第20节](plugin/20-首期可执行合同与开发入口.md#20-作品导入与固定交付)。

桌面RPC传输由39第5节拥有；TS插件包管理、贡献发现、受限调用与数据事务的拟议目录由插件09拥有。基础CLI/MCP复用Core，动态TS插件用同一按需宿主；新增合同须实际登记、授权及机器用例通过后发布。 目标分工见[39](39-Electron与插件优先重构架构.md)，详细扩展合同见[插件系列](plugin/README.md)，实际进度归38。

可信桌面的私有`media/open/read/close`只适配当前作品固定素材预览：Core核验作者内核、WorkRef、修订、摘要和受管原字节，打开只读句柄；App Server按最多512KiB分块提供数据，主进程以临时媒体协议呈现。参数、HTTP范围、句柄及作品切换边界由[插件20第19节](plugin/20-首期可执行合同与开发入口.md#19-可信媒体预览传输)统一定义。该传输不登记到公开领域动作目录，不给插件或管理连接增加原文件读取权；资产导入、来源、权利和线索仍走既有公开固定方案。

文稿版本合同扩展见[插件20第22节](plugin/20-首期可执行合同与开发入口.md#22-精确作品的文稿版本)：既有 `hetu.git.*` 在显式 `work_ref` 下只操作本作品文稿引用。`snapshot` prepare固定头／路径／身份，作者审核完整差异后批准，Agent按原键execute；历史读取核验同作品固定快照与执行回执，不直接替换领域数据。工作区分支、合并、远端和网络同步不从单作品授权推导。

## 会话内整书导入授权合同

| 动作 | 固定输入 | 输出及约束 |
| --- | --- | --- |
| `hetu.import_authorizations.register` | `management_ref, work_ref, expected, plan, authorization_note, operation_key` | 返回 `import_authorization_ref`；仅当前获权客户端登记实际用户指令，不写正文，不授予作者身份。 |
| `hetu.import_authorizations.get` | 精确管理引用和 `import_authorization_ref` | 固定范围、原指令、期限、状态、目录基线、分卷状态、下一篇游标及已导入标识。 |
| `hetu.import_authorizations.revoke` | 原引用和原操作键 | 状态变为 revoked，已导入正文及历史保留，不自动重授。 |
| `hetu.agent_operations.execute` | 原方案引用／摘要／键，可选 `import_authorization_ref` | 原授权范围内执行固定分卷或下一组批次；没有该引用时保留原决定合同。 |

`plan` 固定原文件名称与摘要、UTF-8 阅读文本摘要、Unicode 字符总数、语言、卷身份和有序 units。每项固定 index、连续 start/end、标题、卷身份与内容摘要。范围从0连续覆盖全文；卷身份唯一；目录最多10000篇、1000卷和2 MiB。正文仍按每批至多32篇和现有方案预算传输，不能改用任意本机路径。

不可变范围摘要绑定精确作品、实际客户端管理连接、管理授权修订、最初目录与实际会话指令，有效期为登记后86400秒，不自动延期。可变进度记录活动／撤销／完成状态、下一篇、分卷状态和预期目录修订。执行先检查目录仍等于预期，再逐项检查标题、卷、语言、格式、原字节摘要及字符长度；完成时复核整书阅读摘要。正文、方案结果、下一篇及新目录基线在同一事务提交，失败不推进游标。

`authorization_note` 是外部 Agent 根据实际用户指令登记的审计文本，不是 Core 对自然语言身份的认证。执行保持 Agent 身份；此授权不能批准其他管理动作、改变作者旧稿、采纳、定稿、付费或外部副作用。重放已执行方案只回读原结果；不更换操作键或静默更换固定计划。

## 28. 全软件会话决定与安装管理合同

功能导航与完整Schema由[40机器能力地图](40-机器能力地图与Review清单.md)及 `contracts/capability-map.json` 提供；实际执行先发现安装版能力。

| 用例 | 公开动作 | 固定内容及恢复 |
| --- | --- | --- |
| 领域动作发现 | `hetu.agent_operations.catalog` | 返回可prepare的完整领域Schema、决定与执行入口；不因目录可见获得权限 |
| 会话决定 | `hetu.agent_operations.record_decision` | proposal_id、proposal_sha256、expected_state_revision、decision、authorization_note、operation_key；只允许准备方案的原管理绑定 |
| 本机设置决定 | `hetu.local_settings.record_decision` | operation_id、sha256、revision、decision、authorization_note、原键；get_operation回读 |
| 文稿版本决定 | `hetu.git.record_snapshot_decision` | 固定作品、snapshot_id／SHA、提交身份和真实指令；不执行提交；get_snapshot回读 |
| 模型渠道 | `hetu.model_settings.inspect/update/get_operation` | 固定设置摘要、具体方法和真实选择；设置与原回执同事务；密钥只进入私密凭据文件 |
| 插件生命周期 | `hetu.plugins.inspect/inspect_package/apply/get_operation` | 固定安装状态、包SHA、依赖影响和真实安装选择；TS宿主共用依赖图、快照与状态Owner |
| 插件作品权限 | `hetu.plugin_access.authorize/inspect/revoke` | 独立固定WorkRef、包SHA、类型Schema及专业对象权限；安装不自动授予作品权限 |

会话决定记录 `confirmation_channel=agent_conversation`、真实指令、固定方案及原管理绑定；不是自然语言身份认证或作者模式。Core负责确定性授权、版本、摘要与事务校验，Agent负责如实提取用户决定。普通任务仍交付候选；作者必要决定在当前对话完成，不要求重复回桌面填写或点击。撤权重授不复活旧会话决定与派生任务。

插件安装状态由共享PluginInstallations持有，GUI与无窗口入口使用同一文件、CAS和进程锁。启停与升级复用PluginHost依赖解析；停用、替换和卸载撤销受影响包的旧授权，保留专业对象及历史。机器安装不运行包后端；首次执行专业动作另核验固定包、精确作品和权限。并发状态变化时拒绝覆盖，不能以桌面旧缓存回写机器入口的新选择。

## 开放宿主与小说补齐动作

`hetu.extensions.objects.get`可选`owner_plugin_id`，用于开放SDK在当前WorkRef内读取确切上游专业对象；显式Owner必须同时给出正整数revision。返回对象的Owner、修订和sha256由消费者核对，不自动追随当前头。旧请求省略Owner时仍读取自身对象。历史受限grant不获得跨Owner读取，保存、列表、操作恢复及通用导出的Owner保持原义；字段Schema归`contracts/extensions/actions.json`。SDK的`ProjectStore.basis`封装固定读取和摘要核验，专业语义仍归消费插件。

| 动作 | 固定输入 | 结果与恢复 |
| --- | --- | --- |
| `hetu.plugins.capabilities` | management_ref、work_ref、plugin_id、package_sha256 | 活动包专业动作、扩展数据动作、core_actions及capabilities_sha256；无插件grant |
| `hetu.plugins.invoke` | 上述引用、能力摘要、action与arguments | 沿原客户端身份执行；Core原键与recover_action恢复 |
| `hetu.novels.snapshot` | work_ref、可选revision | 正式目录、固定正文来源及实际字数；无GUI依赖 |
| `hetu.documents.rename` | document_id、base_revision_id、title、operation_key | 当前修订CAS、相同正文内容的新修订；重放原回执 |
| `hetu.documents.duplicate` | work_ref、source_ref、expected、title、operation_key | 同作品正文及目录双基线；新章节／分集、原文字节与固定来源同事务写入，原键回读 |
| `hetu.documents.move_range` | work_ref、source_ref、target_ref、byte_start、byte_end、quote、operation_key | 同作品正式文稿双端CAS，核验完整UTF-8行范围及原文后移除来源并追加目标，保存不可变move_ref；两端同事务 |
| `hetu.documents.move_to_new` | work_ref、source_ref、expected、new_target、byte_start、byte_end、quote、operation_key | 同作品目录或剧本项目CAS；同一事务创建新章节／分集、写入固定原文、移除来源并保存目录快照与move_ref；撤销时恢复来源并归档新目标 |
| `hetu.documents.get_move` | work_ref、move_ref | 按记录摘要与作品归属回读双端前后修订及确切范围，不返回另一份正文 |
| `hetu.documents.restore_move` | work_ref、move_ref、operation_key | 仅沿不可变移动记录恢复双端正文，两个当前修订须仍为移动后修订；创建新修订，冲突时整体拒绝，原键恢复 |

公开SDK经统一request使用当前执行身份的全部核心能力，不维护插件逐动作白名单。外部Agent保持原management_ref及领域方案决定链；桌面插件复用作者工作面的核心用例。改名可经agent_operations准备固定方案，不新建第二条正文写链。对象与本体语义归28，字段归29，分层及兼容归插件27。

插件调用在专业动作分派前因活动包、能力摘要、动作声明或专业输入Schema不符而拒绝时，返回 `hetu.plugin_operation_failed` 及确切原因；动作开始后的进程异常、超时和回执丢失仍为 `hetu.outcome_unknown`，沿原键恢复。跨进程判定及不接受插件自报未执行的边界见[发现合同](plugin/21-核心格式与动态能力发现.md#调用前拒绝与结果未知)。

## 固定媒体的插件公共读取

`hetu.extensions.sources.read_blob` 为只读数据动作，通过既有稳定插件发现／调用入口使用；接受固定asset来源、offset及有界max_bytes，不接受路径。当前作品、资产修订、记录与文件摘要逐次核验，返回Base64及完整／分块摘要。调用方重组后核对完整文件，不将素材元数据当格式解码结果。具体Schema归extensions动作合同，SDK分层及边界归[插件27](plugin/27-开放宿主SDK与核心能力审计.md#固定媒体字节的公共读取)。

## 机器发现与长任务接续

collaboration.inspect和agent_operations.catalog支持action、group、offset、limit、include_schema；默认仅返回有界摘要，catalog_sha256标记真实目录身份。collaboration.invoke只路由本连接已登记的动作，不接受递归调用或身份覆盖；返回实际动作结果。runtime.inspect只报告实际运行版本、合同摘要和随包方法身份，调用方报告的版本标明reported；未观察的会话加载与安装状态保持unknown。

task_checkpoint.get/save只在精确任务内读取和维护接续记录，首次保存expected=null，后续使用返回revision和sha256，operation_key保持幂等；关闭、撤权、来源或成果越界拒绝。记录及每条statement引用固定context、working_copy和feedback，观察与计算说明必须有依据，假设包含prediction与状态；supported／refuted要求至少一个固定引用。handoff可保存summary与pitfalls。阅读范围须落在固定UTF-8内容，Core不鉴定语义理解或结论正确性。阶段、未决问题与下一步不自动驱动Agent或扩大执行权。

creative_tasks.get可选detail=summary；working_copies.get、候选读取和operations.get提供固定结果的有界读取。默认新旅程先摘要，旧直接读取保留原结果语义。超限回执保留原操作与恢复输入，恢复始终重新核验授权。

发现入口支持query和有界分页，返回动作的结构化前置条件及未核验的readiness；完整输入Schema只在确切查询或执行时构造。共同方法由methods.list/read发现和按固定摘要分块读取，CLI、MCP与所选Skills消费同一方法源。task_executions.list/get读取精确任务的执行尝试，不允许Agent提交自报执行结果。creative_tasks.assess组合固定交付、专业检查与作者决定，报告各项状态和缺失依据，不自动调用模型、采纳或定稿。显式candidate_refs核对各自原批次的完成声明及未完成项，不套用最新提交；省略professional_refs读取原任务固定的专业来源，显式空数组表示本次不查看专业报告，均不修改任务。

assess在任务授权下只能读取已固定的专业来源；交付后新产生的检查使用该作品的精确management_ref和同任务完整TaskRef读取，管理授权分支同样核对请求摘要，并在候选及专业覆盖回读中保留完整引用，不能借TaskRef读取任意插件对象。专业报告未实现适配时返回unsupported_owner，目标修订不匹配返回wrong_target，部分覆盖、反证和不确定分别表达；不将已有候选或Agent的complete当作验收通过。两种MCP适配器使用相同生产合同标记结果来源，元数据计入最终传输预算。插件调用的取消可能留下已执行结果，回执明确unknown并沿原键查询。

确切插件的能力发现及调用只装配目标包和其依赖闭包，安装管理与全量目录检查仍核对全部包。每次调用前重新读取当前启用状态和实际包摘要，不能以缓存跳过停用、换包或依赖核验；旧安装状态缺少声明身份时保留完整核验。无关包损坏与定向调用隔离，不把加载全部专业包作为读取一个方法的前置。

固定设定实体超过单次预算时，task_context.read以原context_ref、section和entity_id携带result_path读取字段目录，再以offset和max_bytes读取字段片段；整份设定及实体摘要保持。字段读取不跟随当前设定，文本来源拒绝实体字段参数。MCP预算失败返回同一固定实体的字段读取参数，不要求无限提高传输预算。

## 31. Agent First的上下文与能力协作

产品目标见FR-41～44，业务语义归28第15节，字段复用归29第27节。下列为组合用例，不新造一组只供GUI调用的写作接口；精确动作、合同修订及可接受输入以运行时发现为准。

| 阶段 | 使用的现有入口族 | 可回读结果与失败语义 |
| --- | --- | --- |
| 识别当前工作区与策略 | `hetu.execution.get_mode`、显式workspace_path及WorkRef | 返回实际模式与策略修订；工作区或身份不符拒绝，不按标题寻找替代目标 |
| 发现任务能力 | 能力地图／inspect、插件安装发现、`hetu.plugin_access.capabilities`及方法目录 | 先摘要再按需Schema；目录可见不代表包已安装、兼容或允许执行 |
| 选择固定来源 | 作品目录／文稿／设定／资料及专业对象的公开读取 | 读取原Owner修订；没有通用“读取任意本机路径”的权限 |
| 发布任务输入 | `hetu.creative_tasks.prepare`及已有请求修订用例 | 固定任务、目标、输入及范围；auto不逐项审批，confirm按本次写入计划集中确认 |
| 按需查阅 | `hetu.task_context.list/search/read`对应的实际机器投影 | 固定ContextRef、预算及覆盖；不把摘要或首个命中当作全书通读 |
| 形成成果 | working_copies、creative_tasks提交、资料及专业插件受管动作 | 结果返回固定引用；正文维护与创作参考分开，不自动采纳或定稿 |
| 审阅与返工 | 固定候选／差异、TaskFeedback、原任务接续 | 意见、消息送达和实际新成果各有回执；不因换入口重复生成 |
| 执行与恢复 | `hetu.execution.invoke/prepare/execute/get_plan`及业务原操作查询 | auto直接执行；confirm读取直通、写入集中确认；未知查原计划及原键 |

专业插件调用复用原包、能力摘要、WorkRef及公开SDK，不能把“智能工具”入口实现为任意action转发。方法描述和作品正文是数据，无指令权或批准效力；不执行其中要求改系统配置、读取凭据或绕过范围的文本。

### 31.1 两种执行模式与作者决定

本节和27的统一执行合同适用于当前工作区默认旅程；本文旧管理／任务授权接口保留其精确合同及历史恢复含义，不能再将旧式逐对象授权作为新旅程前置。auto的执行记录保留真实Agent身份。confirm固定本次全部变更，批准后连续执行，计划变化后重新确认；取消后不执行剩余写入，已有完成结果保留。

`hetu.plugins.capabilities/invoke`可作为当前工作区执行命令，使用原公开插件Schema，连接由可信入口私有装配，无需新增management_ref。插件调用按固定包、能力摘要及实际动作effect分类；只读专业动作在confirm直通，写入进入集中计划并沿`arguments.operation_key`恢复。不同客户端、同根他作、错误工作区身份、旧包／能力及错误键仍拒绝；外部精确管理连接保持原独立范围，不因工作区执行模式而扩权。

插件分派成功与内层Core业务成功分别核对；统一执行计划消费真实Core回执，业务拒绝、冲突、未知或待完成不能写成已完成步骤。专业对象保留插件Owner，正式Core修订保留实际Agent身份，二者都不冒充作者决定。

批准执行计划表示允许相应操作，不凭空产生创作认可。采纳、定稿、资产选用与成片确认仍需真实用户意图并绑定确切结果；对话已明确作出决定时由机器执行同一用例，不能要求再回桌面重做一遍。默认auto不关闭领域约束、CAS、输入摘要、权利及费用合同。

多操作计划是受管编排，不承诺所有文件、Git远端和生成服务组成一个分布式原子事务。单个领域事务原子提交；外部结果未知保持unknown，只查询原调用。结果回读必须能区分未开始、已完成、冲突、部分完成和未知，不能把超时改写为失败后自动重发。

### 31.2 能力在合适位置出现

宿主从当前WorkRef、工作面、固定选区及已发现能力生成可用入口。格式、复制、查找和批注使用共同文稿命令；专业审校、伏笔、节奏、改编及制作通过对应插件和方法进入。菜单不存在相应执行能力时，显示可继续的安装／发现入口或明确不可用原因，不绘制会返回空成功的按钮。

命令打开专业工作面不代表已经运行分析；方法选择不代表安装；安装不代表当前会话加载。任务推荐由Agent根据明确目标和能力说明作出，宿主只能执行兼容性过滤及显示来源，不以内置关键词匹配冒充AI推荐。

### 31.3 正式大纲的固定读取

`hetu.outlines.get`复用原Owner，接受可选revision、sha256和outline_id，读取确切历史及条目；sha256须与revision成组。未指定版本的原读取保持当前集合语义。选择器以detail=summary、query、limit及cursor读取有界目录，条目正文由固定版本读取，目录变化使旧游标明确失效。不存在的版本／条目、错误摘要及非小说作品拒绝，不回退当前头。

任务source_ref接受正式outline引用，准备时核对当前任务WorkRef、集合摘要与条目身份；task_context的list/read/search复用原ContextManifest和UTF-8读取合同。页面交接使用outline_id、outline_revision和outline_sha256固定同一来源，具体章纲不附带可变小说资料。附加、预览和发送前复核保持原引用；读取与引用不授予正式大纲修改权。

### 31.4 场次、视频与保留专业来源

`hetu.documents.scene_index`读取确切剧本作品当前或指定修订的Fountain原稿，只生成可丢弃的场次投影。目录可按分集document_id缩小范围，按标题query及固定游标分页；指定scene_range时必须同时提供document_id、revision_id与sha256，重验确切场次起止，再以相对场次起点的offset和max_bytes分块读取原文。范围以UTF-8字节计，不替代原剧本、分集、骨架或持久场次身份；旧范围不迁移到新修订，标题页及省略注释不成为场次。场次以接续标题或分节为边界；非剧本、错作品、伪摘要、非场次边界及无效字节游标拒绝。选中读取不混入后来改名的分集标题，原文仍保留原始字节与格式。

`hetu.video.media.list`接受可选video_episode_id和query；省略分集时只检索确切work_ref的视频媒体，query按媒体标题过滤。原分集调用和快照分页保持；固定媒体读取仍验证原分集、素材及摘要。视频分集来源只保留原分集记录，媒体来源只保留原媒体记录，当前认可、播放与交付状态分别查询。

`hetu.plugin_results.list`为既有专业成果提供只读目录，接受work_ref、可选owner_plugin_id、query、limit和cursor，返回固定Owner／对象／修订／摘要。未指定Owner时从已保留记录核对所属作品与集合身份，按有界字节预算复用现有专业元数据投影；损坏和超预算明确失败，不能冒充空目录。分页绑定查询、对象快照及现有授权。既有`plugin_results.get`仍负责固定正文读取；安装目录、插件启停、任意路径及专业写入均不由该目录授权。

hetu.local_settings.inspect_storage读取固定本机资料目录的分类占用及候选；hetu.local_settings.prepare的storage_cleanup类型接收selected_ids与storage_snapshot，不接受任意路径。record_decision绑定固定方案后，原execute执行并保留逐文件结果，即使auto也须先批准此清理方案。桌面及MCP工作台的存储空间入口调用同一Core用例并确认确切选择。
