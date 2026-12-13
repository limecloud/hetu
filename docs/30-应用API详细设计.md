# 应用 API 详细设计

`crew_note_send` 可用 `question: true` 明确提问，返回的消息 `id` 同时作为问题引用。后续消息用 `for_question` 引用同作品、同协调会话和同派发的已有问题。两字段互斥，空引用、普通消息、跨派发引用及原键改绑在入队前拒绝。`crew_note_status` 仍只按原身份、派发和操作键查询。`crew_view` 按可收件派发提供问题摘要，单项记录读取失败时返回该派发的 `question_unavailable`。跟进消息的 `question_summary` 由同派发已校验的原问题派生，随收件、原键回读和 ACP 投递返回。关联只记录原问题引用，送达、回答、批准和采纳各自核对。

`crew_note_send` 可用 `interrupt: true` 请求中断当前 Claude 终端派发。原键绑定该选项，消息先入收件记录。仅在提交轮次、前台进程、空输入和运行提示均匹配，且没有授权或提问等待时尝试一次 Escape。十秒后放弃中断，按普通通知规则等待安全输入。`queued` 只表示已入队。

桌面普通外部会话私有 `external` 的 `portable_rewind` 复用会话和作品定位，固定 `generation`、`thread_id`、`history_revision`、`turn_id`、`id`、`draft_version` 和 `operation_key`。返回更新后的快照，原键按固定参数回读。仅调整桌面聊天与草稿，不改变作品、工具副作用或授权。

## 工具审批

Codex 主会话 `respond` 和 Bot `session_respond` 的普通自由问题允许在 `response.answers[问题标识]` 携带 `attachments` 固定引用数组，与单条 `answers` 文本共同提交。有附件时文字可以为空。整份答复遵循单消息附件限制。禁止直接传路径、重复附件、秘密问题、纯选项问题及子代理附带文件。宿主校验原会话、摘要、待答请求与代次后将受管文件引用写入原答复文本，不另开轮次。

Claude Code 的结构化 `approve` 和 Bot `session_approve` 仅在 `option_id=deny` 时接受可选 `feedback`，限定 1 至 16384 个 UTF-16 单元，拒绝纯空白和空字符。固定原会话、输入代次和审批请求，直接通过提供方拒绝消息返回，不启动额外轮次。其他引擎与允许操作拒绝该参数。

## Bot 群聊目录

成员回执可包含原引擎 `thread_id` 和 `turn_id`。Bot 的 `session_read` 同时指定这两项和 `format=conversation` 时，只读取原线程该轮最后一条助手消息，核对成功完成且标记 `final_answer`。缺少该轮时消息为空，线程不符时拒绝。长文沿相同引用和代次用 `format=text` 在该条内按 UTF-16 偏移分页，校验 `last_text_sha256` 和完成状态后展示。未指定轮次的读取保持原范围。

群发送在登记父操作前取得本次派发独占锁。查询原键时，若能取得同一把锁且成员没有子操作记录，则该成员未派发，标记为拒绝并说明中断。锁仍占用、旧记录没有锁标记或子操作已有未知结果时保持待核对。查询不会重发。

群消息回执的 `result.delivery` 按成员受理情况汇总为 `accepted`、`partial`、`rejected` 或 `unknown`。任何未确定项都保留待核对状态。全部拒绝时原请求返回失败，逐项原因通过话题消息读取。

外部结构化聊天的 `operation` 按原发送键读取投递回执。原线程一致且有受理轮次时，即使当前历史缺页也能确认。已拒绝的发送移除旧结果，仍未确认的投递保持未知。

`group_send` 固定群聊、话题、群聊修订、消息文本 `data`、原操作键及明确选择的 `targets`。每项固定 `session_id` 和 `generation`，仅接受该话题已就绪的结构化成员会话。提交前核对成员与作品。原操作按成员保存子操作键，沿 `operation` 查询，部分送达时逐项展示。`group_messages` 按群聊和话题读取最近消息。各成员的实际回复沿原会话读取。

`group_member_session` 按 `group_id`、`thread_id`、`expected_ref`、`expected_revision` 和 `operation_key` 打开成员旁聊，创建时核验话题、原成员及当前成员配置。原聊天仍可从 `group_read` 的 `threads[].sessions` 定位。待核对的创建沿原键查询，已发布的聊天复用原会话。启动、读取、停止仍由 `session_start`、`session_read`、`session_stop` 执行。

`hetu.bots.request` 按客户端及 `work_ref` 隔离。`group_list` 返回群聊摘要，`group_read` 按 `group_id` 返回成员与话题。`group_create` 固定 `name`、`member_refs` 并建立首个话题。`group_update` 替换名称及完整成员表，`group_new_thread` 新建话题，`group_rename_thread` 按 `thread_id` 修改标题。话题名称使用 `title`。已有群聊写入携带 `group_id` 和 `expected_revision`。所有写入携带 `operation_key`，沿 `operation` 查询原回执。目录操作不启动执行端。

## 作品状态转换接口

稳定 CLI 与 MCP 的 `hetu.collaboration.inspect` 为作品状态转换动作返回 `method_resource`。使用其中的 `action` 和 `input` 从同一运行时随包的作品管理工作法直接读取成组变更章节，按返回的字节范围和原摘要分页。工作法串起实际动作 Schema、所选状态投影、跨作品影响及专业插件的发现入口。规则以当前领域合同及 Core 的逐次校验为准。专业动作的参数、版本与可用范围继续从当前插件发现。

MCP 精确查询单个动作时，若完整 Schema 超过传输预算，`data.action_summary` 保留该动作的名称、合同版本及已有的 `method_resource`。`input_schema_result_path` 给出 Schema 在原结果中的 JSON Pointer。沿 `data.response.read` 使用原查询和原结果摘要，将 `view.result_path` 设置为该路径。若这一层仍超出预算，按返回的子字段路径继续读取。

`hetu.plugins.capabilities` 的动作列表被裁剪时，MCP 在预算内返回 `data.action_index`，将已安装插件的动作 ID 映射到原 `actions` 列表下标。使用原请求及 `data.response.read` 里的结果摘要，可直接投影 `/actions/<下标>` 或其字段。索引超过预算时使用 `result_fields` 和分页。插件的能力摘要和实际动作参数继续按原合同核验。

从小说原文核对已登记的改编及制作关系时，`selection.impact[]` 可用 `registered_targets: {drama_work_ref, video_work_ref?}` 指定目标作品。Core 在各确切目标的关系目录查找活动关系，使用已登记场次、媒体和专业成果映射。无活动改编关系时返回 `no_adaptation_link`。有改编关系但无活动制作关系时，仍返回剧本核对结果，并在 `registered_targets.production_status` 标记 `missing`。同一对作品有多条活动关系时，调用方需使用明确的关系 ID。仍可选择要核对的剧本文稿和专业成果。提供视频目标时，媒体核对范围为该作品的活动分集媒体。

自动查找范围由请求中的目标引用固定。即使关系尚未登记，回读、试算和提交仍须核对这些作品的精确授权。后续登记、解除或更新匹配关系时，原基线失效。

稳定连接可在影响核对和成组管理方案中携带 `related_management_refs`。使用小说的精确授权发起请求，每条改编或制作关联的终点必须由当前客户端的独立精确作品授权覆盖。

试算、准备方案、记录决定和执行逐次核对影响范围。执行在作品锁内核对固定方案、决定、当前基线及每个目标修订。方案只写入当前作品。 `agent_operations.get` 使用原方案中的固定关系和修订。使用 `operations.get` 或原操作键回读含跨作品证据的回执时，仍须提供有效的关联作品授权。关联授权只在本次请求中解析，方案、决定和回执仅保留已核验的业务证据。

对涉及独立作品的一次返工，先给各作品准备自己的固定提交或撤销方案。稳定 CLI 与 MCP 用 `hetu.work_changes.review_group` 核对 2 至 8 项有序的 `{work_ref, proposal_id, proposal_sha256, related_work_refs?}`。至少涉及两个作品。每个作品和所列关联作品分别解析当前客户端的精确授权。返回 `group_sha256`、`completed_count` 和原序回读的各项状态。每项返回原方案引用、审核修订、当前性、到期状态及已提交的 `change_ref`，可继续在各作品打开原方案审阅。已执行的撤销项另返回指向原变更的 `restores`。执行回执未知时先回读原方案。旧方案因并发编辑失效时保留原结果，再按当前状态准备后续方案。需要撤销已提交项时使用该作品原 `change_ref` 准备独立撤销。

组摘要绑定所列引用及顺序。回读逐项使用各工作区的当前状态，即使组摘要相同，各项状态也可变化。该查询只汇总原方案，决定和执行继续由各作品的原入口处理。任何作品或关联证据的授权不足都会拒绝整次查询。暂时无法回读的已授权项保留读取错误，按原方案继续查询。

`resource_changes` 可以和正文、设定、目录及资料用法同组提交。每项用本组唯一的 `key` 表示结果。新增项提交 `content`，更新项另附固定 `resource_ref`，归档项附固定 `resource_ref` 与 `archive: true`。内容字段沿用普通资料入口。转换只可修改基线中所选的既有资料。资料用法可使用 `resource_ref: {result_key}` 指向同组新增或更新的活动资料，提交时绑定该事务实际保存的资料修订。

撤销将已有资料恢复为新修订，将本组新增资料归档，并按原引用恢复用法。若恢复的活动用法原先引用本组恢复的同一份资料，则绑定恢复后的修订。新资料已被组外活动用法引用，或目标资料和用法已有后续修订时，整组停止恢复。

先按当前作品和任务获取固定基线。能力发现提供当前合同、适用对象、领域限制及可执行示例。Agent 可以组合领域原语，也可以用当前引擎或任务运行环境计算新结果。计算输入只包含明确获权的固定内容，写入由 Core 执行。结果提供校验经过的项目、尚缺的依据和影响范围。

长篇文稿可在 `selection.document_ids` 中选中文稿，同时在 `selection.document_ranges` 提供最多 48 个 `{document_id, byte_start, byte_end}`。同篇区间使用原稿绝对 UTF-8 字节坐标，须非空且互不重叠。选入编辑稿时使用相应固定草稿的坐标。Core 固定文稿完整修订和选定区间，仅把区间原文纳入脚本投影。指定区间的文稿用 `state.documents[].ranges` 提供各段的绝对坐标及 `content`，其他选中文稿继续提供全文 `content`。

带文稿选区的基线限定本组参与补丁的文稿。指定选区的文稿每条补丁须完整落入一个区间，插入点可位于区间边界。结构化预览、Rhai 试算和正式提交共用这一校验。整篇文稿出现新修订时重新固定基线。已留存方法使用原投影复验。

从正文选区发起试算时，`hetu.handoffs.get` 的 `work_change_trial` 对象携带 `work_ref`、`document_id`、`revision_id`、`byte_start`、`byte_end`，可选同一文稿的 `draft_ref`。整篇未保存稿可使用固定的 `draft_ref`，多稿可提交已选的 `draft_refs`。Core 固定当次区间或所选草稿的基线，在 `fixed_refs` 返回 `kind: work_change_baseline`、`work_ref`、`baseline`、`read_action` 及可直接交给 `hetu_call_action` 的 `read_request`。该请求含 `action` 与精确 `input`，作品和基线由 Core 生成。Agent 沿原机器授权读取文字，再用同一基线及状态摘要试算。正式修订推进时，已交接的读取请求返回版本冲突。

| 首批动作 | 输入与结果 |
| --- | --- |
| `hetu.work_changes.baseline` | `work_ref`、包含选定 `document_ids`、`resource_ids`、`media_ids` 和 `work_link_ids` 的 `selection`。在同一读锁中固定作品结构、独立设定及所选对象的当前修订和摘要。返回覆盖范围，允许用 `expected_sha256` 对照已读基线。 |
| `hetu.work_changes.state` | `work_ref` 与固定 `baseline`。返回转换脚本实际读取的 `state`、状态摘要 `state_sha256`、基线摘要及运行时。使用同一作品和关联读取授权。 |
| `hetu.work_changes.transform` | `work_ref`、固定 `baseline`、`method` 和 JSON `parameters`。运行获权作品的临时转换，返回可直接用于预览及提交的 `change_input`、整组差异及方法、参数、输出摘要。试算只读。 |
| `hetu.work_changes.calculate` | 接收与 `transform` 相同的固定输入，在同一有界运行时计算 JSON 对象，返回 `output` 与 `execution`。专业动作可把输出用作参数，由所属插件准备候选。 |
| `hetu.work_changes.preview` | `work_ref` 与 `documents`。各文稿带 `document_ref` 和按原稿字节坐标排序的 `patches`。返回逐项原句、替换内容、结果摘要及 `preview_sha256`。预览只读。 |
| `hetu.work_changes.apply` | 同一组输入、`preview_sha256`、`operation_key`。从正式基线重新试算，摘要一致后在同一 Core 事务保存涉及的领域修订、新变更记录和原回执。 |
| `hetu.work_changes.list` | `work_ref`、可选 `document_id`、`limit` 和 `cursor`。分页查询同一作品的已提交变更及撤销记录，返回固定引用、涉及文稿及是否涉及目录和设定。 |
| `hetu.work_changes.get` | `work_ref` 与固定 `change_ref`。核对作品、记录身份和摘要后读取同一组前后修订。 |
| `hetu.work_changes.review` | `work_ref` 与固定 `change_ref`。读取历史比较的目录、设定和受影响文稿名称。用可选 `document_id`、`side` 与 `offset` 分段读其中一侧正文。 |
| `hetu.work_changes.restore_preview` | `work_ref` 与固定 `change_ref`。按撤销用例试算所有受影响对象，返回原记录和涉及范围。 |
| `hetu.work_changes.restore` | `work_ref`、原 `change_ref` 与新的 `operation_key`。所有对象当前修订仍等于原变更的后置修订时，在同一事务保存反向变更及原回执。 |

专业撤销可使用 `hetu.agent_operations.prepare` 固定 `hetu.work_changes.restore` 的原记录及每个专业对象的逆向候选。方案返回恢复范围、目录和专业内容的前后比较。批准和执行逐次核对原后置修订、候选、活动包及素材。执行结果和未知状态通过原方案、原执行键查询。

插件可在数据类型声明 `restore_archive_collections`。对这些按字符串 `id` 标识的顶层数组，逆向候选保留原前版的行与顺序，并依原后版顺序追加本组新增行，将其 `archived` 设为 `true`。历史条目省略 `archived` 时保留其原样，显式归档状态须为布尔值。Core 从原前后修订计算确切结果，核对其他内容与前版一致。归档行的素材索引沿原后版来源顺序校验。声明随候选摘要固定，并由当前活动包核验。

正文补丁使用 `byte_start`、`byte_end`、`quote` 和 `replacement`。使用半开区间，同一文稿的区间有序且互不重叠。位置必须落在完整 UTF-8 字符边界，原句须与对应字节一致。相同文稿只出现一次，归档对象和参考稿只读。每组最多 24 篇，每篇最多 100 条补丁，预览输入最多 32 KiB，原正文与新正文各最多 16 MiB。读取基线和重复校验在作品锁内完成。正式正文批量维护沿现有 auto／confirm。采纳参考稿、定稿、认可媒体、外发和收费继续绑定原领域的作者决定。

基线只返回固定引用和覆盖元数据。未选择的文稿、资料与媒体标为未覆盖。跨作品和无权对象拒绝，无法读取已选对象时返回原领域错误。基线摘要变化时返回当前固定引用及过期状态。正文预览可携带该读取返回的 `baseline`，提交同时检验其选择与摘要，防止未写入但参与推导的设定、目录或来源在审阅期间变化。

编写转换前可用 `state` 读取实际投影。通过通用只读结果投影分页时，按 `/state` 下的 JSON Pointer 和 `expected_result_sha256` 核对每页。在 `transform` 携带 `expected_state_sha256` 可要求试算重新核对所读投影的规范 JSON 摘要。基线或授权变化时沿原校验重新读取。

`state` 的 `trial` 同时返回固定的 `fixed_input` 与试算动作。将 `fixed_input` 与所选动作的 `input_patch` 合并，再填写 `fill` 指定的输入路径。预设预览填写 `/documents`。Rhai 转换和 JSON 计算填写 `/method/source`，使用回包固定的运行时及状态摘要，按需补充 `parameters`。选入未保存稿时，返回可读取该草稿状态的试算动作。附加的作品授权继续沿原请求独立提供。大状态可沿同一结果摘要投影 `/trial`。

设定集较大时，可在基线选择中添加 `canon_fields: {expected, paths}`。先从 `blueprints.get` 取得 `binding.blueprint_ref` 作为 `expected`，再用相对于该设定集的 JSON Pointer 选择字段。转换从 `state.canon.fields` 读取所选的 `path` 和 `value`，从 `state.canon.expected` 读取整份设定的修订及摘要。空 `paths` 只提供修订引用，省略 `canon_fields` 则保留完整设定投影。设定升版或找不到选定字段时拒绝固定基线。所选内容计入 256 KiB 投影预算。试算及提交仍核对整份设定修订。

从创作目标定位正文时，`hetu.documents.find_passages` 在确切小说或剧本内检索已保存原稿。Agent 从目标提取人物、事件或原词变体，提交 `phrases` 中的 1 至 8 个字面线索，可用 `document_ids` 收窄范围。结果按当前卷章或分集顺序返回 UTF-8 字节坐标、原句、邻近上下文和固定文稿修订。匹配区分大小写。同一位置优先返回最长匹配，后续匹配从该段末尾继续。上下文供 Agent 判断命中与创作目标的关系。

单页最多 24 个命中，正文扫描按文稿数和字节数分批。沿 `next_cursor` 继续到空值，空页也可能附有游标。`coverage` 给出选定文稿数和已扫完文稿数。游标绑定查询、当前已保存修订、目录和授权。相关版本变化后重新检索。所选命中的 `range` 可直接加入 `document_ranges`。它包含 `document_ref`，基线核对该引用与当前修订。需要更多上下文时可扩大同一固定修订内的区间。已保存原稿命中的固定引用与编辑中的草稿选区使用不同坐标来源。

带基线的预览和固定管理方案另呈现 `coverage`，列表项表示选入并校验的依据。跨作品关系按已登记关系及作品修订计，章句到镜头的匹配须沿原领域证据核对。覆盖是基线的展现字段，原 `preview_sha256` 计算沿用既有字段，既有方法和管理方案仍可复验。

设定预览和历史比较的 `canon.referenced_names` 可按 `before` 和 `after` 返回改动条目引用的设定名称。名称来自各自固定版本，按展示预算选取。原始引用保留在两侧条目中，名称属于审阅投影，沿用原 `preview_sha256`。

小说基线可在 `selection.impact` 选择最多四条影响路径。每条固定已选文稿的 `document_ref` 及 UTF-8 字节区间，并提供 `adaptation_link_id`，可另选 `script_document_ids`、`script_plugins` 和 `production: {link_id, media_ids, plugin_objects}`。省略 `script_document_ids` 时读取改编项目内的分集剧本。指定制作关系并省略 `media_ids` 时读取该视频项目活动分集中的成果。每个目录最多自动核对 24 项，超限时要求明确选择对象。用空数组跳过该类对象。插件选择按 `owner_plugin_id` 和 `object_id`。读取使用当前工作区的跨作品范围，或由稳定连接提供当前客户端对各终点的 `related_management_refs`。每条关联校验关系类型、方向、两端固定修订及归档状态。作品断开关联后仍显示该路径已解除。返回值给出各类对象的核验范围。

路径从改编骨架逐一核对原文修订、区间及引文，再以同版本剧本映射定位固定场次。媒体可直接引用该场次，或通过已登记剪辑区间继承来源。只有完整覆盖查询区间才标记全部已核对，各层同时返回登记区间与时基。剪辑工程中的变速及局部时间坐标继续由原工程核对。插件成果按登记的文稿修订或视频资产修订比对。返回 `impact`，转换可从 `state.impact` 读取。基线纳入选定下游项目、分集及结果的固定修订，预览和应用沿原范围重新核对。仅连接当前作品的 Agent 读取方案时看到授权状态，作者工作台核对方案归属及摘要后可读取完整证据。

同一剧本兼有改编关系登记的原句和骨架来源时，正查使用两类固定依据。按文稿修订和场次范围合并同一场次，并保留各条不同的原文区间。原句分别指向不同场次时保留各场次。反查固定场次时，核对该版的关系登记，并在同工作区核对该版骨架原句。重复原句按文稿修订及区间合并。不同剧本修订的区间保持独立。

需要核对小说选区或资料用法的哪些原句缺少场次映射时，在影响路径中填写 `include_passage_coverage: true`。Core 将已核对剧本中来自同一原文修订的登记范围与选区取交集、合并重叠区间。路径的 `passage_coverage` 返回 `complete|partial|unmapped|not_checked` 及 `gaps`，每条缺项带绝对 UTF-8 字节区间和固定原句。空剧本选择或只有已归档剧本时返回 `not_checked`，未进入剧本核对的路径沿原状态说明。待核对场次不参与覆盖计算。保留所查剧本范围及旧版场次提示。查询、试算和方案共用结果。由路径显式请求覆盖明细，以保留既有基线和方法的摘要。

从原著、资料用法或设定向下核对视频时，路径可用 `include_media_coverage: true`。填写制作关系，或在 `registered_targets` 指定视频作品。每个已核对的活动视频成果返回 `untraced_ranges`，表示尚未完整追到本路径所选场次的半开区间，单位为该成果的时基。复用分支的 `source_untraced_ranges` 使用底层源片的时基，范围限于实际登记的源片区间。若某条复用仅部分匹配，本版按整段复用区间提示待核对，精确帧关系在原剪辑工程核验。完整匹配返回空区间，已归档成果显示其原状态。该开关显式纳入基线及方案。

需要以剧本场次原文计算候选时，在含有 `impact` 的基线选择中设置 `include_impact_scene_details: true`。从 `state.impact_scene_details` 读取路径已定位的场次和显式提交的待核对场次。每项提供正确作品、文稿固定引用、原稿 UTF-8 区间、场次标题和原文。同一场次跨路径只展开一次，从 `state.impact` 判断其属于已登记映射还是待核对证据。内容计入 256 KiB 投影预算。重算基线须校验关联授权及影响证据，留存方法沿相同授权使用原投影复验。

每条路径也可用 `resource_usage_id` 作为起点，由登记用法提供小说修订与字节范围。基线须选入该用法及其所属资料和文稿。返回的 `source.resource_usage` 给出资料原修订、标题、用法修订和用途。用法已归档或资料已升版时，路径分别返回 `resource_usage_archived` 或 `resource_revision_changed`，保留原来源以供核对。原著修订变化沿既有 `source_revision_changed` 处理。

路径可改从 `canon_entity_ref` 起步。该引用使用资料关联中的实体结构，提供当前作品、设定身份、修订、摘要、实体类型及实体 ID。Core 在当前小说查找固定资料确实关联该实体的活动用法，再按登记的正文位置核对场次、镜头和专业成果。可用 `selection.document_ids`、`selection.resource_ids` 或 `selection.resource_usage_ids` 缩小查找范围。每条匹配用法返回一行，最多四行，与原场次、媒体和成果查看共用行索引。超限时缩小选入范围。自动找到的文稿用于核对，需修改时将文稿显式选入基线。

`source.canon_entity` 保留设定名称、所查固定引用、当前设定及资料原先登记的引用。当前范围没有登记用法时返回 `no_registered_canon_usage`。所查设定或资料中的设定绑定落在旧版时返回 `canon_revision_changed`，保留旧证据供核对。用法只登记插入位置时返回 `resource_usage_without_span`，该行固定位置并提示补充原文区间。实体匹配依据登记的身份和修订。基线摘要绑定查询范围及证据，固定管理方案保留试算时的证据。

同一设定可按 `canon_source: "registered_scene"` 直接核对已选改编剧本的骨架。省略该字段或填写 `resource_usage` 时沿资料用法核对。两种证据可分别选入同一基线。直查场次使用骨架已登记的人物及地点引用，核对固定骨架所用设定身份，再定位固定剧本场次。场次保留登记来源及骨架使用的设定修订。查询设定或匹配场次的骨架修订过期时，保留证据并提示重新核对。其他实体类型仍可沿资料用法核对。

视频基线使用 `selection.impact[].media_origin: {media_ref, range?, production_link_id}` 反查上游。起点是当前视频作品已登记的固定成果。区间使用该成果的时基，省略时核对整段。制作关联从视频反查剧本，再可通过同层 `adaptation_link_id` 反查小说。稳定连接须提供同工作区内所查上游作品的精确授权。解除的关联会标记停止环节。基线保留请求版本及当前版本，历史素材仍可查看。

反查保留与所选区间相交的每条登记。每一级沿完整的登记源片区间读取，并保留本版实际重叠区间。尚未完整追到场次的区间使用对应视频的时基。局部重叠只证明该登记参与所选区间，变速后逐帧对应由原剪辑工程核对。场次按固定剧本版本和确切范围读取。小说证据来自与该版剧本匹配的已登记骨架，包含固定原文修订和字节范围。没有映射、关联到其他作品、场次升版、原著升版等情况分别展示。

通过活动制作关系反查时，可在同层使用 `script_plugins` 选择剧本作品的专业成果，或设置 `discover_plugin_objects: true` 从其专业目录查找。仅以实际追到的场次文稿修订及摘要匹配登记来源。待核对场次继续独立呈现。匹配结果可按相同的全文或字段投影合同读取，关联解除后停止专业成果查找。

指定 `discover_plugin_objects: true` 时，对未明确列出插件对象的改编或制作项目，从现有专业成果目录核对至多八项。超限时改为明确选择对象。显式数组优先，空数组跳过该项目的专业成果。返回的 `plugin_scope` 标明各项目的核验方式，`no_match` 表示已查成果缺少与本路径相匹配的登记来源。目录核验纳入基线摘要。

制作项目的专业成果按固定素材修订匹配所选媒体及其可追溯的复用源片。只选最终剪辑时，沿已登记且相交的区间继续核对原素材，使用素材身份、修订和摘要匹配。路径上任一级只有部分区间可追溯时，该匹配记为 `partially_registered`。存在完整匹配路径时标记为 `registered`。两种状态都保留实际匹配的固定来源。

需要用专业工程内容计算候选时，在选定的 `impact` 路径上同时设置 `selection.include_impact_plugin_details: true`。状态读取和试算通过 `state.impact_plugin_details` 提供已完整或部分匹配的工程内容、Schema 版本和原登记来源。每项 `object_ref` 包含所属作品、Owner、对象、修订及摘要。同一固定工程在多条路径中只展开一次，路径覆盖仍从 `state.impact` 读取。沿原路径核对全部关联授权。工程升版后旧基线需要重新固定，留存方法仍沿原授权复验已保存的投影。展开内容计入现有 256 KiB 投影预算。

对大型关联工程使用 `selection.impact_plugin_fields`，一次选择 1 至 64 个字段。每项填写 `work_ref`、`owner_plugin_id`、`object_id` 及相对于专业 `content` 的非空 JSON Pointer `path`，例如 `/clips/0/end_tick`。基线继续固定整份工程的修订和摘要。状态中只展开所选工程，按 `fields: [{path, value}]` 返回所选字段，并保留固定引用和登记来源。此选择与全文展开互斥。字段必须来自已有匹配的工程，多个路径可引用同一固定修订。若同一对象匹配了不同修订，先缩小影响路径再固定字段。找不到匹配或字段时拒绝读取，旧基线遇到工程升版时返回 `revision_conflict`。

影响路径证据另受 24 KiB 预算约束。专业目录自动发现超出路径预算时，先缩小路径、场次、媒体或专业对象的选择，再按字段读取工程内容。

专业变更审阅使用 `plugin_change.timeline` 逐侧查询固定剪辑目录或片段。目录查询填写 `side` 和可选 `offset`。片段查询另填 `edit_id`。同一剪辑标识的前后版可用 `changed_only` 筛选新增、移除、参数变化或固定源素材变化的片段。素材引用按各版工程解析，索引位置变化时仍按实际引用比较。目录状态还核对字幕与成片引用。结果按输出位置分页，带固定源素材、成片和字幕引用。原管理方案与正式历史采用同一合同，并核对原候选和工程修订。 使用 `plugin_change.rework_review` 读取变化的审片意见和返工记录，以及本次返工关联的原意见。列举按固定记录分页，回传成片引用、区间、状态、回应和关联剪辑名称。长字段用同一选择器的 `text` 指定身份、侧和字段，沿 UTF-8 偏移及摘要读完。

通过 `agent_operations.get` 的 `source` 可读取该方案已经列出的剧本场次。传入方案摘要、`document_id` 和 `impact_scene: {path_index, scene_id, offset?}`。Core 从固定方案取剧本作品、原修订及场次范围，按原场次字节分页。该查询沿原跨作品读取范围，独立作品连接只读取自己的证据。

视频反查的场次如果没有骨架 ID，在同一 `impact_scene` 选择器填写固定场次的 `revision_id` 和 `byte_start`。视频反查的 `impact_media` 直接读所选区间。打开分支时，源片侧读取完整登记源片区间，本版侧读取该分支与查询的重叠区间。

读取方案中已登记的媒体时，传入 `source: {impact_media: {path_index, media_index, clip_path?, side?}}`。索引从零开始，`clip_path` 沿复用层级定位，`side` 选择 `source` 或 `output`，两者一同提供。完整匹配可定位整段。部分匹配须定位登记的片段。Core 按方案固定的视频作品和媒体修订回读素材、时基及区间，继续核对原跨作品权限。工作面凭该结果打开临时播放流，收起后释放。部分匹配展示的是登记的复用区间，覆盖状态随证据显示。

通过 `source: {impact_plugin: {path_index, result_index, offset?}}` 读取方案里匹配的专业成果，沿原方案摘要和跨作品授权核对固定作品、Owner、对象、修订、内容摘要和匹配来源。索引从零开始。结果返回成果身份、覆盖状态、匹配的来源名称及成果内容的 UTF-8 分页，后续页使用返回的字节偏移。保留成果直接从原记录读取，插件停用后仍可回读。

同组可提交 `structure`。指定原作品结构 `expected.revision` 和 `expected.sha256`，给出小说章节或剧本、视频分集的完整新顺序 `order`。目录身份及正文绑定保持原义，小说沿现有卷章顺序规则校验。预览展示前后顺序，提交与正文共享同一事务。撤销时目录和全部文稿都须匹配本次提交后的修订。

调整小说目录可用 `structure.novel` 表达完整目标状态。`novel.volumes` 按最终顺序列出卷，`novel.chapters` 按最终顺序列出章节，每项固定 `volume_id`（未分卷用 null）及已有 `chapter_id` 或新章 `title`。所有移出目录的章节须在 `novel.archive` 中提供固定正文引用。新章通过正式章节用例创建为空稿。目录、章节归档、正文补丁及设定成组提交。撤销恢复原卷章顺序及归档状态，新增章节成为归档稿。归档目标的正文已有后续改动时，整组停止。预览与历史呈现卷和章节的前后归属。

剧本和视频可用 `structure.episodes` 提交完整目标目录。已有分集包含 `episode_id`、`revision`、`sha256` 与目标 `archived`。切换剧本分集归档状态时须提供 `document_ref`，同组内该稿保持原修订。用 `new_episode` 在目标位置新增分集。共用字段为 `title`，剧本另填 `language_tag` 和可选 `plan`，视频另填 `brief`。新增剧本生成空白 Fountain 文稿。预览显示将新增的分集、资料、顺序和归档状态，提交回执分配正式身份。撤销恢复原有分集的顺序和状态，并把本次新增的分集移至目录末尾归档。新增剧本已有后续编辑、分集资料已更新或新增视频分集已有媒体时，整组撤销停止。归档保留原分集及稿件身份，以便回读和恢复。每次仅选择 `order`、`novel` 或 `episodes` 其中一种目录表达。

选择 `include_episode_directory` 后，基线的 `references.episode_directory` 和试算的 `state.episode_directory` 返回按当前次序排列的分集固定引用、名称及归档状态，剧本另提供文稿固定引用。按现有结果合同构造 `structure.episodes` 时选取规定字段即可。目录或分集修改后，绑定旧摘要的试算停止。

选择 `plugin_objects` 时，每项填写 `owner_plugin_id` 和 `object_id`。基线核对当前作品归属并固定对象修订与摘要。试算的 `state.plugin_objects` 按固定修订返回名称、类型、Schema 版本、对象内容及原登记来源 `source_refs`。转换可将来源修订与当前选定对象比较。选择范围来自当前作品保留成果。读取沿宿主的保留成果记录执行，插件停用后仍可使用固定成果。对象更新使原基线过期。插件写入继续走插件的专业动作。

视频作品的 `media_changes` 可与目录、设定和资料成组提交。每条填写当前 `media_ref`，可修改名称、字幕轨和镜头来源映射。轨道和映射数组表达完整目标，空数组表示移除该项，省略字段沿用原值。转换脚本只可写入 `selection.media_ids` 固定的媒体。预览固定受影响分集、媒体和素材，并沿视频成果校验核对字幕资产、来源片段及前后区间。目标分集须处于活动状态。已经绑定剧本返工任务的媒体修改镜头映射时，继续校验原场次和返工意见。提交及逆向操作都推进同一媒体身份的新修订，原字节、时基、用途和返工来源随版本留存。前版的媒体选用、认可和意见均沿原固定引用读取。

外部工具处理已登记素材时，Agent 可用 `hetu.assets.read_blob` 按固定引用分段读取，核对原文件摘要后在当前执行环境完成处理。沿 `hetu.assets.import` 登记确切输出字节及 `derivation`。提供 `derivation.method` 时，填写实际工具版本和无凭据、无本机绝对路径的源码或参数原文，以原样 UTF-8 字节计算 `method_sha256`。Core 核对来源归属、固定输入、输出字节及方法摘要，并随素材修订保存证据。授权客户端按原素材修订读取源码、版本和来源，由当前执行环境另行复验。工作台按静态文本显示处理方法。工具版本和执行过程由提交方报告，复跑结果用实际媒体另验。交付时重新核验所有派生来源的固定权利及当前权利。

大文件由 `hetu.assets.upload_begin` 固定当前作品、文件名、完整 SHA-256 和字节数。单文件最多 2 GiB，每个工作区的暂存总额为 4 GiB，最多 32 个进行中或已验收的暂存。用 `upload_append` 提交 512 KiB 分块及各块摘要，尾块使用剩余长度。每块按原操作键重试，重连通过 `upload_get` 读取已落盘偏移。尾块写入后流式校验总长、完整摘要和媒体格式，返回固定 `upload_ref` 供 `assets.inspect` 和 `assets.import` 的 `staged_source` 使用。

暂存身份绑定创建时的连接与作品。confirm 模式通过现有管理方案开始一次固定传输，随后按该传输的既定文件、偏移和连接继续分块上传。素材正式导入沿原导入方案审批，批准的预览固定暂存引用与完整文件摘要。完成正式导入或放弃传输后，可沿同一身份调用 `upload_discard` 释放暂存额度。正式素材通过受管文件和领域回执继续使用。

分块写入与尾块核验期间收到取消时，已落盘的分块字节可以由原偏移和摘要重新确认。传输状态和已确认偏移以原回执为准。释放暂存将文件清理、预留额度、传输状态和回执纳入同一可恢复事务。重开工作区先完成已有事务，再返回可见状态。

处理当前素材时，在 `derivation` 设置 `require_current_sources: true`，并固定实际使用的 `asset_refs`。Core 在准备导入、执行导入及替换视频成果时核对这些直接来源仍是当前修订。出现新修订后回读当前素材和原操作，根据实际差异重新准备。需要以历史修订为依据时可省略此字段。无论哪种情况，都按固定来源保留派生历史。

导入后的派生素材可作为整组试算的依据。基线选入 `media_ids` 和 `derived_asset_refs`，脚本从 `state.derived_assets` 读取已核验的引用、文件摘要及派生依据。输出的 `media_changes[].replacement_asset_ref` 须来自该基线，且直接来源包含该视频成果原素材。省略 `replacement_timing` 时沿用原流索引、时基和时长。审阅面可播放原片与候选，查看处理工具及方法摘要。

剪短、变速或重排后，提交方解码核对输出，填写 `replacement_timing: {stream_index, time_base, duration_ticks}`，同时提交按新时间坐标编排的完整 `clip_mappings` 与 `caption_tracks`。镜头映射至少一项，两端区间分别按来源固定媒体和新视频时长校验，映射来源素材须出现在派生记录的直接来源中。无字幕用空列表。若前版已定位返工意见的输出范围，同时提供 `feedback_output_range`，可填新范围或以 null 表示本版未定位。前后时长及变更后的意见落点在审阅面可见。时基与时长仍由提交方报告。正式提交和撤销将素材、时基、区间及字幕随同一成果的新修订写入。

同组可提交 `canon`。使用设定集固定引用 `expected` 与现有设定 `typed_changes`，按所属作品校验实体、关系及已保存原文引用。预览逐项列出变更实体及前后值。提交校验设定锁和当前修订，与正文及目录共同落盘。撤销读取原设定历史并创建新修订，沿用当前设定锁和递增的规则修订。任一同组对象出现后续变更时整组停止。

同组可提交最多 24 条 `resource_usages`。每条提供固定 `resource_ref`、`target_ref`、用途 `role` 和目标归档状态 `archived`。修改原用法时另传 `usage_id` 与 `expected: {revision, sha256}`。新建活动用法省略这两个字段。同一用法每组仅出现一次，资料与文稿都须属于当前作品。正文位置包含 `document_id`、`byte_start`、`byte_end` 和 `quote`。指向已保存稿时带 `revision_id`。指向本组改完的正文时带 `result_sha256`，按补丁执行后的字节坐标填写。Rhai 可用 `sha256(result_text)` 计算结果正文的 UTF-8 摘要。Core 核对原句和结果摘要，提交时用同一事务生成的真实修订替换临时引用。试算输出的文稿与资料必须选入基线，更新的用法须来自 `state.resource_usages` 的固定记录。

基线可通过 `resource_usage_ids` 明确固定已有用法，包括归档记录，并同时选入其资料和文稿。试算从 `state.resource_usages` 读取这些记录。撤销时核对用法后置修订。新建用法转为归档，其他用法恢复原状态。若原用法指向同组撤销所恢复的正文，活动用法跟随该正文的新修订，历史引用保留。已执行记录通过原用法修订回读前后用途、资料及原句。预览与历史在同一审阅页呈现。

临时转换采用版本固定的 Rhai，`method` 提供 `runtime` 与 `source`。同一读锁内核对基线和选定对象，脚本可读取 `state.documents` 中的已保存文稿、`state.structure` 中的目录顺序和 `state.canon` 中的设定，`state.resources` 与 `state.media` 提供固定引用。脚本仅接收该投影及 `parameters`，运行时提供有界纯计算，包括 UTF-8 字节长度。脚本结果使用 `documents`、`structure` 和 `canon` 的现有差异合同，文稿目标须出现在选定基线。稳定 CLI 与 MCP 可用精确作品授权调用结构化 `work_changes.preview` 或 `work_changes.transform`。两条路径共用预览及写入校验，需要关联来源时一并核对所选终点的当前授权。方法源码及运行时构成可携带的方法，`expected_method_sha256` 可核对复用的固定版本。跨作品运行须重新固定目标作品和新参数。

需要临时计算专业动作参数时，用 `selection.plugin_objects` 选中当前作品的工程，读取 `state.plugin_objects` 并把状态摘要传给 `calculate` 的 `expected_state_sha256`。计算只接收固定投影和参数，返回最多 32 KiB 的 JSON 对象及执行摘要。专业操作的后续步骤是发现活动包和动作 Schema，按原工程修订和摘要提交参数给 `plugins.invoke`，启用 `prepare_work_change`，再将返回的候选引用选入新基线以试算整组变更。插件核对参数类型、原工程版本、时间线、素材和领域规则。计算输出的摘要用于复核中间结果。方法留存、采用及撤销继续使用已校验的整组预览和正式变更记录。

大型对象使用 `selection.plugin_object_fields`，逐项指定已选 `owner_plugin_id`、`object_id` 及 `path`（相对于专业 `content` 的非空 JSON Pointer）。本次状态对这些对象返回 `fields: [{path, value}]`，覆盖记录包含字段数量及部分投影对象数量。全部对象修订和摘要继续固定，字段不存在或原修订变化时拒绝。对于声明 `work_change_candidate_mode: schema` 的类型，公共保存的 `content_patches: [{path, before, after}]` 可以替换原状态中存在的独立字段。与完整 `content` 互斥。按原修订及摘要核对全部原值和非重叠路径，形成完整新内容，再校验 1 MiB 内容预算、类型 Schema、来源和事务。候选及撤销继续使用原公共保存合同。

通过稳定 MCP 取得的大预览保留 `data.preview.preview_sha256`。`data.response.complete=false` 时，使用原动作、原输入及返回的 `view` 参数分页读取。预览摘要用于固定差异和提交，续页的 `expected_result_sha256` 用于核对完整回包。带草稿的预览仍以原 `draft_only` 值标明适用范围。

转换失败回包可含 `error.transform_diagnostic`。其中 `phase` 表示固定依据、方法校验、编译、运行、输出或领域预览。编译和运行错误附带稳定的 `reason` 及运行时能定位的一基行列。诊断采用固定提示，脚本值和自定义抛出的文本不进入回包。Agent 可按回包修正方法，或在依据变化后重新选取固定基线。经作者选择保留的失败记录由 Core 复验，并随 `evidence` 保存诊断。

Agent 可先经专业插件的 `prepare_work_change` 生成多个待选候选，再把固定引用放入基线的 `selection.plugin_candidates`。Core 核对当前作品、候选摘要、原对象修订、素材和插件包，在 `state.plugin_candidates` 提供同一审阅合同下的字段差异、缩略标记和固定引用。基线可含同一专业对象的多个备选，转换输出的 `plugin_candidates` 只能引用这批输入，最终每个专业对象只可选一个。Agent 可沿原插件操作分页读取完整候选。试算与正式提交共用既有专业审核，正式应用前再核验当前对象、素材和插件包。独立桌面与 MCP App 在「固定依据」显示本次备选范围，在专业工程差异中展示将应用的结果。

作者在文稿工作面选择「用未保存稿试算」时，可信作者入口使用 `hetu.work_changes.drafts.capture` 固定当前编辑内容、正式基线 `document_ref` 及原操作键。快照按作品和摘要读取，单稿最多 128 KiB。交接仅包含固定引用。通过 `drafts.read` 分页读取快照及其正式基线当前性。使用 `baseline.selection.draft_refs` 时，所选草稿必须属于同时选中的文稿，每篇只选一份，且正式基线仍有效。草稿替换 `state.documents` 对应文稿的试算文本，并附 `draft_ref`。这组转换返回 `draft_only: true` 和可审阅差异。应用和普通提交预览拒绝草稿基线。保存后从当前正式修订重新固定基线并试算。

多稿提交使用同一可信入口的 `documents: [{document_ref, content}]` 和一个操作键。Core 在同一事务校验各稿正式基线，分配固定草稿引用并返回 `drafts`。一组最多 24 篇，提交内容沿试算的 256 KiB 输入预算。交接可携带 `object_ref.draft_refs`，按原顺序核对各稿归属、正式修订和重复文稿。Agent 从每项 `fixed_refs` 取得文稿身份，以同一批资料固定试算基线。单稿交接继续接受原 `document_id`、`revision_id` 与 `draft_ref`。

需读取资料正文、媒体时基和已登记的资料用法时，在基线的 `selection` 中设置 `include_source_details: true`。基线同时固定所选资料与所选文稿之间未归档的资料使用记录，至多 128 条，覆盖范围列出匹配数量。脚本使用 `state.resource_details` 读取资料名称、分类、正文、标签和设定关联，使用 `state.media_details` 读取固定分集身份、素材引用、流索引、时基、时长、镜头映射和字幕轨引用。媒体字节和工程对象沿原领域入口处理。用法详见 `state.resource_usages`，历史关联会标记它的资料或原文修订是否偏离当前基线。所选对象或纳入的关联变化后，旧基线停止试算和提交。参与计算的整个状态最多 256 KiB，超限时缩小来源范围重新固定。方法登记回执的 `execution.source_details` 指明这次试算用了详细来源。

可用 `work_link_ids` 固定当前作品明确选择的跨作品关系。脚本从 `state.work_links` 读取关系修订、方向、类型、归档状态与两端已登记的固定作品修订。覆盖级别为 `work_revision`。原著章句、改编场次和剪辑片段的对应关系继续沿原领域证据读取。已选关联解除、恢复或更新依据时，旧基线过期。另一端的固定资料沿 `hetu.work_links.get` 的原授权规则读取。

作者需要在工作台审阅时，Agent 可用 `hetu.agent_operations.prepare` 保存固定的 `hetu.work_changes.apply` 方案。方案保留原预览与所有依赖的固定基线。桌面和 MCP App 的「管理方案」呈现相同差异，沿既有批准及原方案接续。已批方案仍核验只读依据和写入目标。已执行结果保留 `change_ref`，可交给当前 Agent 准备按原变更撤销。

候选原包不可用时，管理方案详情及跨作品对照返回 `plugin_blocker`，包含原插件错误码和原因。批准及执行返回同一个插件错误。先核对并恢复候选所用的原安装包，再读取原方案。如果原批准仍有效且作品依据与候选修订仍匹配，可沿原执行键继续。

`hetu.agent_operations.get` 可选返回 `review_decision`。它记录针对原方案的明确批准或拒绝、记录时间，以及来源为作者工作面或 Agent 会话。只有明确登记决定才生成该字段，自动执行、批量导入授权及旧历史可能只有执行状态。会话决定由原 Agent 如实记录，`review_decision` 的简要投影省略授权资料和谈话内容。

`hetu.agent_operations.get` 携带确切方案摘要及 `source: {document_id, byte_start}` 时，读取该方案中对应正文补丁的固定原文。Core 由方案解析文稿修订及字节终点，核对归属、修订摘要与原句，返回原句、前后各至多 384 字节的 UTF-8 上下文、上下文范围及全文字节数。空选区保留确切插入位置。源文稿已有后续修订时仍读取原修订。未选入方案的文稿或位置分别拒绝。

从整组改动返工时，作者在原方案填写意见。页面交接带 `revises: {proposal_id, proposal_sha256, note}`，Core 核对原方案及作品。Agent 用当前基线重新试算，再调用 `hetu.agent_operations.prepare` 并携带同一个 `revises`。新方案可回查原方案及本次意见，进入独立待审状态。

作者工作台的「对照方法使用」复用 `hetu.work_changes.methods.list_uses` 的确切目标、方法和分页合同。可信宿主仅为作者所选的附加作品解析创作库登记，通过私有 App Server 用例按固定作品身份只读查询。CLI 和独立 MCP 继续为每部附加作品提供当前精确授权。

接续固化时，作者宿主按原作品、目标及所选的一至八种方法一次重新读取带证据的汇总。每种方法的摘要均一致才准备交接。固定交接中的 `methods` 分别携带各方法的统计和代表应用。Agent 使用各作品当前授权回读，再按原方法复验，向作者解释差异和可复用范围。

作者工作台可按记录发起原试算复验。可信宿主接收当前作品、对照范围、记录所属作品及确切使用引用。Core 回读该记录绑定的留存方法，校验原试算所需的关联终点，并以原快照运行现有 `methods.replay` 用例。结果返回执行摘要、方法引用、原预览摘要及记录目标。固化交接可携带每种所选方法最近一次复验的使用引用。宿主用原引用复验并核对所选方法和目标，交接中的 `replays` 以本次核验结果为准。

片段意见可附 `revises.video_clip`，包含原专业候选摘要和 `clip: {side, edit_id, clip_id}`。页面交接及新版准备均在原方案的固定工程中核对片段。Agent 可把该引用传给 `agent_operations.get` 的 `source.plugin_change`，取得原工程中的剪辑名称、源区间、输出区间、时基和固定素材引用。变更历史也可按同一选择器读取实际提交前后的片段。

可从 `list` 找到直接提交的变更、管理方案的执行结果及各次撤销。指定 `document_id` 可定位涉及同一文稿的整组操作。列表变化会使同查询的旧游标失效。用列表中的固定引用进入 `get` 或 `restore`，后者另核对所有目标的当前修订。

历史详情先校验原记录。文稿读取要求目标属于该记录，返回原修订、内容摘要和 UTF-8 字节范围，每页最多 24 KiB。目录与设定从成组记录的前后引用读取。工作台用显式撤销先预查当前范围，确认后直接走可信作者入口和 `restore-<change_id>`，重开可按原键回读。提交时 Core 再次核对目标修订，工作台复查恢复稿。

作者选择保留试算过的方法时，用 `hetu.work_changes.methods.save` 提交原试算输入 `transform`、本次预览的 `preview_sha256`、方法名 `title` 和原操作键。Core 重跑并核对预览，登记不可变方法及验证摘要。此动作沿 auto／confirm，持久写入方法记录。随后按来源作品用 `hetu.work_changes.methods.list` 发现条目，凭固定 `method_ref` 使用 `hetu.work_changes.methods.get` 回读源码。

`hetu.work_changes.methods.preview` 接受目标 `work_ref`、目标 `baseline`、本次 `parameters` 及 `source: {work_ref, method_ref}`。Core 核对固定记录及其中的源码摘要，以目标作品当前有效的基线重新试算。结果包括固定方法来源及与 `transform` 相同的目标差异和执行摘要。基线已过期时重新固定目标输入。正式变更沿返回的 `change_input` 及预览摘要提交，采用未保存稿的预览继续适用只读限制。

留存的专业计算同样使用 `methods.preview`，返回 `calculate` 格式的 `output` 和 `execution`，另附试算时核验的 `professional` 动作与插件版本。目标作品须重新选择工程和参数。随后发现目标工程适用的插件能力，以新操作键准备候选并按本次预览审阅提交。原方法复验使用历史投影及原计算摘要。

同作品通过当前连接读取方法。在稳定 CLI／MCP 连接中跨作品试算时，`management_ref` 绑定目标作品，`method_management_ref` 绑定来源作品。两个精确作品可分别位于不同工作区。方法来源授权仅在试算请求内使用，返回结果和分页恢复提示只保留固定的业务来源或原请求摘要。直接连接工作区时可读取当前连接有权访问的同工作区方法。若目标基线包含跨作品影响，继续按目标基线携带该试算所需的 `related_management_refs`。

稳定连接使用来源作品的精确授权留存方法。涉及跨作品影响时，在 `methods.save`、准备固定方案及接续审批、提交和原回执的请求中提供当前 `related_management_refs`。auto 按作者的留存指令直接执行，confirm 使用 `agent_operations.prepare` 固定方法、原试算和差异，再按会话决定执行。审阅期间所选依据升版会使旧方案过期。方法目录、源码以及 Skill 打包归来源作品，复验所需的原投影沿其固定关联授权核验。

`hetu.work_changes.methods.replay` 使用与 `methods.get` 相同的来源作品和方法引用。读取原投影、参数及基线，沿原运行时编译执行，校验候选结构和全部执行摘要。原投影包含跨作品影响时，稳定连接使用 `related_management_refs` 核对原投影各终点的当前授权，工作区连接继续核对跨作品读取范围。结果返回复现状态、原预览摘要及复验的运行摘要。转到现行版本应用仍需重新固定当前基线并通过正式预览。缺失历史投影、摘要错配及运行时不兼容分别报告。

准备升级方法时，可在同一复验请求提供 `replacement_method: {runtime, source}`。Core 核对原方法绑定的投影、参数及执行摘要，沿现行运行时计算替代方法，返回 `original_execution`、`replacement_execution`、`matches_retained_result` 和原预览摘要。两侧结果使用同一固定样本。文稿变更继续验证输出的范围和结构，专业计算比较原业务动作的参数结果。对照可用旧运行时留存的结果摘要作为基准。需要使用替代方法时，按当前作品和插件合同重新试算，再依现有流程审阅与保存。

作者要求保留实际使用情况时，`hetu.work_changes.methods.record_use` 沿 auto／confirm 写入当前作品。每次写入都携带 `work_ref` 和原 `operation_key`，并指定以下一种依据。

稳定连接使用当前作品的精确授权。auto 按作者的留存指令直接登记，confirm 以登记动作为固定管理方案目标准备、决定和提交。跨作品试算与失败沿原基线核验关联终点。未采用和正式应用沿原试算记录核验已记录的关联终点。旧记录继续提供已保存的摘要。决定、提交及原回执查询使用当前有效的 `related_management_refs`，作品目录返回本作品留存的目标、结果与摘要。

`trial` 和 `failed` 可携带作者认可的单行创作目标 `goal`。`applied` 和 `declined` 继承原成功试算的目标。用 `methods.list_uses` 按确切目标、方法摘要或结果筛选原凭据，设定 `group_by_goal: true` 可分页查看每个目标的去重试算、失败、未采用、提交和方法数。计数按同一方法、基线及参数去重，提交另按固定变更摘要核对。同一目标可以包含多个方法。历史无目标记录仍可按原方式读取，分组只统计有明确目标的记录。

比较相似目标时，Agent 先查看原目标及相关记录，依据作者认可的范围在 `methods.list_uses` 的 `goals` 中传入最多 16 个确切目标。`group_by_method: true` 按方法摘要汇总去重结果和涉及的原目标数，按正式应用次数降序、方法摘要升序分页。`group_by_goal` 与 `group_by_method` 互斥。按组内的方法摘要和结果可回查原记录，也可用 `methods.list` 的 `method_sha256` 定位来源作品中已留存的固定方法。正式应用次数包含仍可核验的历史应用。

从已应用的记录发现可能适合一起核对的目标时，先在所选作品中以 `outcome: "applied"` 和 `group_by_method: true` 找到待查方法。随后使用单一 `method_sha256`、`outcome: "applied"`、`group_by_goal: true` 与 `include_evidence: true` 分页回读各原目标。每个目标返回 `work_count`、`applied_work_count`、`evidence_sha256` 及每部作品一条代表应用。证据摘要覆盖本次筛选中该目标的全部原记录。相同变更的补充记录可以改变证据摘要，应用次数按作品和正式变更摘要去重。Agent 依据原目标及实际变更提出候选分组，由作者选择要一并核对的范围。

已选定要一起核对的方法时，按方法分组可用 `method_sha256s` 指定一至八个不同摘要。它与单方法筛选 `method_sha256` 互斥。同一目标的不同实现分别返回汇总及各自的证据摘要，分页继续绑定确切筛选。

按方法分组可同时设置 `include_evidence: true`。每组返回 `evidence_sha256` 和 `applied_examples`。前者固定该方法全部筛选命中的使用记录摘要，后者按每部有正式应用的作品各返回一条固定使用及正式变更引用。同作品优先选有关联留存方法的应用，其次按使用记录摘要排序。同一次应用补登新记录会改变证据摘要，应用次数继续按正式变更去重。使用记录与留存方法各有固定引用，未留存源码的方法仍可对照历史使用。

作者同时要求保留方法时，在成功试算的 `methods.record_use` 入参填写 `retain_method_title`。Core 复验当时的基线和预览，将方法、原投影、使用记录及回执作为同一事务提交。回执的 `record.evidence.retained_method` 返回标题和 `method_ref`。后续未采用及正式应用继承该引用，代表应用一并回读。仅登记使用时可省略该字段。confirm 展示留存内容和试算差异，批准后沿原方案执行。复现仍用 `methods.replay`，并核对原投影所需的当前关联授权。

多作品对照在 `comparison_work_refs` 指定最多七部附加作品。稳定连接使用主作品的精确授权，并在 `related_management_refs` 一一提供所选附加作品的精确授权。CLI 与 MCP 回读同一次选择中的明细或分组结果，返回覆盖的 `work_refs`。方法分组给出包含记录的作品数 `work_count` 和包含正式应用的作品数 `applied_work_count`。去重键包括作品身份。明细保留各自的 `work_ref`、`use_ref` 和正式变更引用。追加结果、改变筛选或作品范围后，分页沿实际快照重新校验。缺少任一选定授权时整次查询失败。

| outcome | 固定依据 |
| --- | --- |
| `trial` | 原 `transform` 和 `preview_sha256`。Core 在同一作品重跑，校验完整预览。 |
| `failed` | 原 `transform` 和已观察到的 `error_code`。Core 复验相同的运行或领域校验失败。越权、资料损坏及存储错误直接返回原错误。 |
| `declined` | 当前作品中已登记的成功 `trial_ref`，可附作者原意见 `note`。 |
| `applied` | 同时提供 `trial_ref` 与正式 `change_ref`。Core 核对原变更的预览摘要和作品身份。只要原记录可读，正文后续升版或正式撤销后仍能登记。 |

专业计算的 `trial` 同时提交原 `transform` 输入、`preview_sha256` 和 `professional: {candidate_ref, change_input, result_sha256}`。其中 `change_input` 使用整组预览的输入合同。宿主随候选固定实际插件动作及去除 `operation_key` 后的参数摘要。Core 核对计算输出、候选原工程属于所选固定工程、该候选确实进入整组预览，以及预览摘要仍一致。由作者选填 `retain_method_title`，同事务保留源码、原投影及依据。正式采用继续用 `applied` 对照本次预览和正式变更。缺少原调用参数摘要的旧候选可重新准备候选并验证后登记。

确认留存时，共用管理方案的固定专业时间线、正文和关联证据读取。决定前及执行前重新核对计算基线、整组预览和候选可用性。

需要在使用后决定是否留存时，在 `work_changes.preview` 和 `work_changes.apply` 附同一个 `professional_calculation: {transform, candidate_ref, result_sha256}`。Core 核对原计算、候选实际插件参数及原工程。计算使用的跨作品依据须包含在同组审阅的影响范围。提交后，变更记录绑定原执行摘要、候选和本机复验投影。源码和原投影在专业计算提交时固定，成为可复用方法由作者另行决定。

同组有多项专业计算时使用 `professional_calculations` 数组，每个确切候选最多一份计算凭据。在同一次预览和提交中核对全部计算，历史返回 `method_calculations`，每项对应原执行摘要和专业候选。单项调用仍支持原字段，两字段互斥。

对照验收可按原报告选择同一次运行中先完成的 `calculate` 与确切候选。选择的事件和对应回执摘要进入固定方案的操作键。选定记录提供上述计算凭据，随原方案审阅、提交并回读。未选计算时仍可独立审阅候选。 [对照验收](19-测试策略与验收矩阵.md#作品状态转换验收)

对已应用剪法，使用 `methods.record_use` 的 `applied` 结果，带 `change_ref`、`retain_method_title`、可选 `goal` 和操作键。Core 从原变更读取固定计算凭据，重现执行后登记应用及留存方法。已撤销的原变更仍可作为历史使用依据，选择撤销记录本身或缺少计算凭据的记录时给出明确错误。confirm 复用管理方案及历史专业时间线。跨作品读取使用原计算所需的当前精确授权。已有 `trial_ref` 的应用登记仍按原合同执行。

原变更含多项计算时另传 `method_candidate_ref`，精确选择其中一项留存。历史工作面提供对应的专业成果操作，交接时核验所选候选属于原变更。单项原记录可直接留存。

`hetu.work_changes.methods.list_uses` 按精确作品分页读取，可按 `method_sha256` 和 `outcome` 筛选。跨作品复用时，用各自的授权按已保存方法的同一摘要查询，核对试算、未采用及正式结果。记录保存固定摘要、实际登记主体、明确意见及原记录引用。方法源码、作品内容和参数原文沿各自原引用读取。作者的未采用记录只表达该次意见，实际应用状态由正式变更记录验证。

作者准备分发已保存方法时，`hetu.work_changes.methods.skill_package` 接收来源 `work_ref`、固定 `method_ref`、技能目录名 `name` 和面向使用者的 `parameter_guide`。返回可审阅的两份文件和 Bot 安装所需的逐文件摘要、字节及 `package_sha256`。技能使用封装的固定转换源码和运行时。在第二个作品使用时，按新工作区的实际范围固定基线并填写参数，随后试算和审阅。历史投影及作品引用留在原作品。确定目标 Bot 及包内容后，通过原 `skills_put` 安装并用 `skills_list` 核对包摘要。实际执行端加载另行回读。

作者选择把方法交给河图插件宿主时，用 `hetu.work_changes.methods.plugin_package` 固定来源作品与方法引用、插件 ID、版本、许可、双语简介、适用作品类型、动作名和参数 Schema。返回可审阅的清单与后端文件及其逐文件摘要。封装使用方法源码、运行时和方法摘要。核对并保存文件后，沿插件原检查及安装入口验证包摘要。启用后的动作通过插件能力目录发现，接收当前作品的固定基线和参数，调用 Core 得到同一份只读转换预览。应用预览沿当前作品的成组提交与原回执。

CLI 调用上述动作可以在 `--input` 后增加 `--package-output <绝对目录>`。CLI 核对成功回包里的清单和两个文件摘要，先发布后端文件，再发布安装清单，并返回 `data.package_directory`。原目录含同一包的部分或全部文件时可以沿同一输入继续。文件不同、目录含其他文件或目标为链接时停止。随后用 `hetu.plugins.inspect_package` 读取安装摘要，按原插件安装流程接续。

从使用记录交接固化时，Skill 和插件打包均可填写 `usage_evidence`。携带所选 `goals`、附加作品的 `comparison_work_refs`、该方法的 `evidence_sha256`，以及来源作品中记录了所选 `method_ref` 的正式应用 `use_ref`。来源作品作为请求的 `work_ref`。如有选定的复验记录，在 `replay_refs` 提供每条的 `{work_ref, use_ref}`。Core 逐项核对当前精确授权，在同一次只读操作中重算证据摘要，核对正式应用，再对所选方法和目标的原记录重跑。结果随 `usage_evidence.replays` 单独返回。摘要或范围变化时回到原对照。包内封装留存脚本原文，复验投影和回执留在来源作品。直接打包已留存的固定方法时可省略 `usage_evidence`。

插件打包同时用即将写入清单的动作 Schema 验证 `replay_refs` 中每条记录的固定基线和原参数。通过时回执中的 `verified_parameter_examples` 给出样例数。发现不匹配时返回使用记录引用和不符合合同的字段路径，提交者可核对参数定义后重试。原参数值保存在留存投影中。

整理或升级待分发的方法时，可在 Skill 或插件打包请求中提供 `replacement_method: {runtime, source}`。同时选定 `usage_evidence.replay_refs`，按各条记录的原投影及参数复验替代方法。每条结果须与原记录的结果摘要匹配。若有差异，回包给出未匹配的使用记录摘要。成功后包内使用替代源码、运行时及其 `method_sha256`。回包同时给出 `source_method_sha256` 及逐条复验摘要，供作者审阅。已留存的方法、原授权、历史投影与应用记录仍沿原引用管理。

封装专业计算时，动作成功回包同时提供 `professional` 和本次试算的 `transform`。前者携带验证该方法时使用的原插件、类型、动作名和包摘要。后者可在取得目标候选后，用于构造整组预览的 `professional_calculation`，让实际复用一并进入变更历史。调用方须发现目标作品的实际插件包及动作合同，提交参数并取得候选，再沿当前执行模式审阅和应用。安装包携带方法及插件依据，原作品的复验投影及具体应用记录保留在来源作品。

后续组合使用各领域的固定输入和语义化校验。同工作区纯本地变更统一展示和提交，存在未保存编辑时在审阅面处理冲突。外部制作有独立执行、渲染及费用回执。跨入口按同一变更引用和原键查询。方法复用记录固定程序或 Skill 版本及参数合同，可从确切任务引用回到验证过的样例。

## 外部执行应用入口

Bot资料复用`hetu.bots.request`和可信作者设置的`home_list/home_get/home_write/home_archive/home_history/memory_facts/memory_edit/memory_forget/memory_undo`。读取核验原Bot与WorkRef；`home_get`接受固定`file_ref`及`offset/limit`，不传引用时读取当前文件。写入固定`expected_ref`、`expected_file_ref`和`operation_key`，`home_write`另提供`content`；主题归档不删除历史。memory_facts按固定MEMORY.md引用及事实偏移分页，返回有界正文、原fact_ref、来源、行数和省略状态；home_history可用path筛选，并以expected_home_revision核对后续页。事实编辑使用原`fact_ref:{line,sha256}`及确切原文件，添加省略fact_ref，忘记须指定；撤销固定`history_id`和当前MEMORY.md引用。内容冲突保留输入，不换键重发。所有写入仅更新Bot资料，不派发模型、不修改作品。

`memory_apply`固定`expected_ref/expected_home_revision/changes/operation_key`，`changes`的每项包含确切`expected_file_ref`与结果`content`；必须含MEMORY.md，禁止SOUL或任意文件，最多16份、每份64KiB、总正文512KiB。先核对全部CAS、事实保全、已有非事实结构及预算，再一次提交正文、版本、分组历史与原回执；返回MEMORY的`file_ref`及整组`file_refs`。无变化不新增历史。`home_history`沿原MEMORY锚点及`documents`投影各文稿变更，按主题筛选也可定位原组；`memory_undo`仍传当前MEMORY引用和原`history_id`，全部文稿可核对才整组撤销，原键可重放。此操作不创建聊天、不取得作者决定或费用权限。

Core交付后台会话时携带固定`background_run`身份，普通`sessions.create`与Bot聊天创建Schema不开放该字段。私密宿主核验原Bot上下文及运行身份，首个后台适配只接受Codex GUI的单轮仅回复，恢复保留原失败及输入代次；不能通过普通会话、模型、命令或TUI入口解除限制。

记忆计划通过`memory_upkeep_read`读取原状态，`memory_upkeep_prepare`固定当前Bot、当前客户端的新聊天、资料目录和本地夜间时段，随后沿`memory_run_advance/read/stop`执行。准备与时段占用同一事务；无新作者输入只记录已检查时段，零执行端和模型请求。显式`manual:true`由立即整理入口发起；自动运行只接受已启用的`memory_upkeep`，起点由Core保存。设置宿主只读取状态、请求立即整理或停止；具体运行仍使用原generic客户端及作品范围，不赋予作者通用派发身份。

记忆运行以`memory_run_prepare`固定Bot、`expected_home_revision`及明确的已登记聊天；Core从原宿主读取完整、空闲的原聊天，不接受调用者提供聊天正文、任意Prompt或后台权限。准备只保存固定资料、单轮输入、`run_ref`、原会话身份及各阶段操作键，不启动模型。`memory_run_advance`核验原`run_ref`，依次沿原会话宿主创建、启动和投递一次固定输入；派发前保存原请求，丢回执只查原键。`memory_run_read`仅读原运行与已有执行端，不能因查询重新创建、启动或发送；`memory_run_stop`沿原会话停止，保留输入、输出与原失败。运行上限两分钟，原聊天忙碌、执行限制、终态模型错误、工具、第二轮或不完整输出均阻断资料应用。引擎明确仍在同一轮重试临时服务错误时保留原运行，仅读原结果；用量与速率限制继续停止，不重发输入或延长截止时间。当前公开方法以实际Schema为准。

仅回复结果采用`{"changes":[{"path":"MEMORY.md","content":"完整正文"}]}`，至少包含MEMORY.md；Core将路径映射回准备时的固定原引用，并复用`memory_apply`的原子保全、CAS、分组历史和撤销。应用操作键随运行固定，应用完成后丢回执仍回读同一资料操作；运行查询与模型完成不等同于资料保存。公开回包不包含冻结Prompt或未请求的聊天正文。运行的手动接入和自动时段分别验收；没有完整调度适配时，不显示可启用的计划开关。

Bot专属工具复用`hetu.bots.request`的`tools_list/tools_get/tools_put/tools_remove`，以及可信作者`local_settings/host`的同形设置方法。读取核验确切Bot和原WorkRef；写入固定`expected_ref`、`expected_tools_ref`、工具名及`operation_key`。`tools_put`编辑已有项时提供`previous_name`，可将`name`改为未占用名称；原项缺失、目标占用及目录过期分别失败，不拆成移除和新增，也不静默覆盖另一工具。`tools_put.server`分别声明HTTP(S) URL或stdio命令／精确参数数组，环境与请求头逐项提供`value`或`keep:true`；keep只读取原项同名私密值，单独重命名可保留，变更URL、命令或参数时须重新提供。名称与宿主工具冲突、越界、超预算和旧修订拒绝。公开读取仅返回名称、传输与已配置私密字段的掩码；URL、命令及参数只由可信作者设置回读用于编辑，避免地址或参数中的私密内容进入Agent目录。工具修改不授予作品、系统或费用权限。

Bot专属技能复用`hetu.bots.request`的`skills_list/skills_put/skills_remove`。写入固定`expected_ref,expected_skills_ref,source_id,operation_key`；安装包另固定`label,package_sha256,files:[{path,sha256,base64}]`，最多64个文件、单文件512KB、总解码2MB，至少一个UTF-8 SKILL.md。目录CAS、包摘要、路径预算及原键重放在Core核验，未知结果只查询或继续原输入。可信作者设置另提供`skills_project_put`，由主进程将已登记项目标识解析为固定来源，不允许页面或公共动作任意指定路径；选择技能来源不取得该项目的作品读写权限。来源目录、实际扫描和引擎已加载通过各自回执核对。

提供方目录的 `botSkillListing` 为原 ACP 图形 Bot 启用技能清单。此模式的原主聊天在技能资源查询返回 `instruction-list`，实际技能来源仍由技能目录读取。受管执行端在用户普通消息前核对最新来源，共用原轮次提交有界的替换清单，超出预算的条目给出省略数。

提供方目录的 `botSkillNative` 定义 ACP Bot 的原生技能装配方式。此类 Bot 的技能资源查询返回 `provider-managed`，已登记来源仍由技能目录读取。执行端实际加载情况由提供方原生回读核对。

Codex 和 Claude Code 采用同一套 Bot 技能写入及来源回读动作。原生会话加载按各引擎的启动合同执行。

下列稳定动作由独立应用服务装配，精确Schema位于 `contracts/schemas/external-execution.schema.json`，提供方目录位于 `contracts/external-ai/providers.json`。它们不进入作品聚合，不使用作者句柄；作品绑定通过原Core资格核验。此处定义接入合同，源码与运行证据分别归38与20。

| 动作 | 发现与读取 | 固定写入与恢复 |
| --- | --- | --- |
| `hetu.sessions.request` | capabilities、providers、list、read、models、interaction、history、native_history、commands及原operation | create/start/restore、native_import、fork、draft/send、PTY input/paste/resize、原请求答复、interrupt/stop；固定session_id、generation、operation_key |
| `hetu.bots.request` | capabilities、providers、templates、list/get、sessions及原operation | create/update、pause/resume/archive/restore、session_create/start/send/read/stop；配置固定bot_ref，会话固定原配置与WorkRef |
| `hetu.computer.request` | capabilities、permissions、apps/windows、snapshot/query/wait及原operation | act/launch、takeover/resume；固定客户端、电脑会话、原快照摘要、窗口身份与operation_key |

会话输入原键绑定完整请求摘要，派发前落盘，结果未知只查询原账本和提供方身份；停止不证明原输入没有执行。读取超时返回 `session_read_timeout`，可重试原读取；写入回执超时、破损或超预算仍返回 `hetu.outcome_unknown` 并查询原键，不把读取失败包装成空操作键恢复。私密宿主仅监听本机，连接Secret不进入Prompt、日志或renderer。CLI/MCP退出保留仍运行的PTY，显式停止仅控制已核验的原执行端。读结果有界分页，不复制提供方凭据。

`hetu.sessions.request`的`model`用例固定`model_id`、可选`effort_id`及`service_tier`，继续核验原`session_id`、`generation`与`operation_key`。速度仅接受原生模型目录声明的档位，标准请求使用`null`，原生恢复回包可返回规范值`default`并按原值保留；未接入速度的执行端拒绝该参数。配置在空闲GUI会话保存，下一轮才提交，读取及原操作回执返回原线程的`service_tier`，切换线程与重开不复用其他线程的选择。

`hetu.sessions.request` 的 `crew_view` 读取当前协调会话的派发和可执行会话。调用固定 `work_ref`、`session_id`、`thread_id` 与 `generation`。同一机器客户端托管的独立 Codex 聊天可以通过 `crew_dispatch` 派发固定任务，Worker 也需绑定会话、线程和代次。派发服从当前执行模式，`crew_operation` 沿原 `operation_key` 读取已登记派发。桌面作者的审批动作沿原私有窗格执行。

`crew_launch` 使用同一协调范围，固定任务标题、正文和 `operation_key`，登记专属执行会话后派发。建线程结果未知时，`crew_operation` 用原键读取已登记的启动记录和派发状态。原协调线程可以离线查询。已存在会话上的普通派发继续遵守该会话的资源归属。

结构化 Gemini 和 OpenCode 由 `crew_view` 返回已发现的执行引擎，`crew_launch` 通过 `worker_client` 固定其中一个引擎。原 ACP 请求回执用于核对轮次受理和结束。执行方回报经 `crew_operation` 读取，保存的作品成果沿原领域动作回读。

省略 `worker_client` 使用 Codex 聊天。当前宿主的 `crew_view` 返回 `claude_available: true` 时，可使用 `worker_client: "claude-code"` 创建专属 Claude 终端。信任、登录或启动提示尚待处理时，`crew_launch` 返回 `waiting_for_terminal` 及原 `launch`，其中包含工作会话和输入代次。处理原终端提示后，可在当前执行模式允许的范围内以相同任务、引擎和键继续 `crew_launch`。`crew_operation` 始终只读，已尝试送入终端的请求按原生回执恢复。

原协调会话可通过 `crew_dispatch` 继续向 `crew_view.workers` 中同一个空闲 Claude 终端派发。固定工作会话、线程、代次、新任务及新操作键。新派发承接原运行实例与保留决定，旧派发和旧回报仍按各自的键读取。

`crew_stop` 使用原协调范围和原派发 `operation_key`，服从本机执行模式。Crew 持有的执行端核对原运行实例后关闭，保留决定或作者输入会阻止关闭。借用的 Codex 聊天仅中断河图派发的原生轮次，会话进程继续可用。关闭或中断回执待核对时使用 `crew_operation` 查询原键，同键重试只读取已提交的停止意图。专属执行端退出后可读取原会话历史和终端输出回执。

`crew_keep_open`、`crew_release` 与 `crew_resource_status` 使用原派发 `operation_key` 和原协调范围。保留与关闭服从当前执行模式。保留时本机的两分钟自动关闭暂停，显式关闭可覆盖保留决定，仅在原派发已结算和确切执行端空闲时执行。状态查询核对账本与原关闭回执。回执未知时，查询沿原键返回待核对的关闭状态。原报告、线程和会话记录可随原派发回读。

`crew_terminal_archive` 使用相同的原派发键及原协调范围。已核对关闭回执后，返回关闭前的终端纯文本 `text` 和截断标志 `truncated`，文本上限为 64 KiB。确认模式下可读取。

`crew_reopen` 使用已确认关闭的 Claude 派发的 `operation_key`、原协调范围和本次恢复的 UUID `resume_key`。原生确认后返回原 `session_id`、`thread_id` 和 `state: "ready"`，新 PTY 归主动打开的一方。`crew_reopen_status` 可沿该恢复键读取状态，省略时读取该派发最近的恢复。结果未知时沿原键核对。进程确认退出后，同一恢复键返回 `closed` 或 `failed`，再次打开使用新的恢复键。确认模式允许读取状态。

`crew_messages` 按同一机器客户端和固定作品核验收件会话、原线程及当前代次，读取已保存的执行回报、审批理由和原生送达回执。默认返回最近 12 条，`limit` 可指定 1 至 24 条。按 `next_before` 翻阅更早消息，或用 `message_id` 重读确切消息。收件历史可随原会话离线读取。回执的 `delivery_turn_id` 标明确认受理的原轮次。读取保持原消息消费状态。

`crew_acknowledge` 使用消息 `id` 作为 `operation_key` 明确确认收件，复用固定作品、会话、线程和代次。确认服从当前执行模式，重复确认返回原时间。原生投递与手动确认共享互斥，已确认的等待消息停止自动投递。原生送达未知时先沿原轮次核对。确认的回执可用 `crew_messages` 和原 `message_id` 读取，`acknowledged_at` 保存手动确认时间。

`crew_note_send` 使用原协调会话、派发的 `dispatch_key` 和本次消息的 `operation_key`，将消息写入该 Claude 执行会话的收件记录。相同输入重试返回原消息，正文变化时拒绝该键。`crew_note_status` 按相同范围和键读取，允许在确认模式下使用。收件人以 `crew_messages` 查询原消息，以 `crew_acknowledge` 确认。写入收件记录返回 `queued`。

Codex 有效回报随原派发返回 `report`，包含原生 `item_id`、执行方的 `outcome` 与 `summary`。历史暂不可读时返回 `report_pending`，按原键重读。旧派发和没有有效回报的轮次可读取执行状态，作品成果和作者决定仍走各自的固定用例。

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

Claude Code GUI 的 `resources` 技能目录在原会话报告分类后返回技能名称和可用说明，等待报告时返回 `awaiting-report`。名称项可省略 `path`，目录类别为 `reported`。分页保持原会话、连接代次和目录修订。

Pi GUI 复用同一只读目录，返回 Pi 明确分类的技能及其有效绝对路径。原生响应缺少路径时只返回名称与说明。

GUI宿主的`/model`、`/effort`仅打开当前模型选择器，不属于提供方`commands`目录，也不生成`command`派发记录。实际模型选择继续调用已有会话`model`用例，Bot配置继续调用原`update`用例；不另增模型状态或绕过固定Bot配置核验。

Bot会话写入返回原操作的 `state` 与 `result`，`result`包含实际会话身份和代次；`session_read`返回会话本身的状态及原 `bot_ref`。两种状态不能混用。所有Bot派发，包括停止和原请求答复，均能通过 `operation`查询原键；配置变化不使旧回执失效。只有PTY启动合同提供固定模型参数的引擎才能创建TUI Bot。

`session_create`使用`chat_kind:side|home`区分旁支和新的主聊天；未指定时创建旁支，首个聊天自动成为主聊天。替换主聊天须提供确切`expected_home_session_id`，旁支可固定本次`execution`，不修改Bot默认配置。Core在原Bot目录保存客户端所属的主聊天引用、聊天序号、标题和标题修订；`sessions`返回`home_session_id`、`chat_catalog_revision`及各会话真实`is_home/title/chat_revision`，分页可固定`expected_chat_catalog_revision`。`session_rename`用`expected_chat_revision`执行CAS；主聊天固定名称，旁支的原标题不随列表位置改变。标题元数据不获得作品权限或原生输入权。

主聊天替换保存确切旧引用、停止／创建阶段与各自固定宿主操作键；旧停止核验成功后才派发新建，创建受理后才发布新引用。`operation`沿原阶段核对回执并继续尚未派发的后续步骤，不重发未知阶段；配置、生命周期、执行策略及作品范围变化时保留原回执并阻止新建。既有记录的展示序号在原事务中补齐，不推测创建时间、不改变线程或原角色快照。

`sessions.read`与 `bots.session_read`的 `format`默认为 `text`，按原输出分页；`conversation`返回有界消息与工具投影，保留原身份、角色、状态和显示文字，并回读原草稿。`complete`、总消息/工具数与原文本读取入口明确省略范围。BotGUI复用普通聊天组件，只通过Bot动作发送及答复；投影不复制原生存储、授权或作品事实。

`terminal_continuation` 格式固定原终端的 `session_id`、`thread_id` 和 `expected_generation`。Codex 从原线程读取分页，Claude 从已绑定配置中的原线程读取当前父链，Pi 按原生回执中的当前分支读取原会话文件。返回用户与助手文字及 `complete`。超过草稿容量时返回带省略标记的末尾节选。Bot 读取前后核验原作品权限及固定会话。

PTY 文本读取的第一页可带 `terminal_replay_sizes`。每项包含原输出 UTF-16 偏移、列数及行数。接续页继续核对首读的代次和输出序号。原输出或尺寸记录超出保留预算时省略该字段。

PTY 文本结果同时返回本代次从启动以来进入回放流的 UTF-16 单位数 `terminal_output_end`。持续读取者以该位置和已核对的重叠文本衔接滚动输出。读取间隔跨过整个保留窗口时，重新读取当前原终端。

`terminal_clear` 和 `session_terminal_clear` 固定原会话、输入代次和操作键，沿原会话或 Bot 的写入路由清除保留输出。清屏会推进 `terminal_sequence` 并记录为 `terminal_clear_sequence`。输出游标继续累计原 PTY 输出。订阅者收到清屏标记，分页和轮询客户端发现清屏序号变化时回读检查点。

`terminal_reset` 和 `session_terminal_reset` 使用同一会话围栏。宿主将模式恢复序列按顺序追加到回放流，实时窗口、轮询和重连均应用同一序列。子进程只接收正常输入通道送达的字节。

原输出的尺寸记录超出预算后，首个文本页带可选的 `terminal_checkpoint_available` 和 `terminal_tail_offset`，供工作面定位实时轮询尾部。恢复时以 `format: terminal_checkpoint`、原代次和输出序号读取同一 PTY 的检查点。第一页从零开始，续页沿返回的偏移和摘要游标读取。宿主只在 VT 解析器处于初始状态时捕获屏幕，跨分片控制串由检查点后的原输出继续解析。检查点和输出属于当前已知进程。

原生终端连接期间，首个文本页可包含 `terminal_observation`。其中 `cwd` 为当前目录，`cwd_local` 表示报告的主机是否属于本机。程序投影提供状态、阻塞原因与子记录数，Shell 命令投影提供当前运行状态或可用的退出码。该字段随当前 PTY 消失，原轮次与待答仍使用引擎回执。

普通 Shell 的 `restore` 使用原 `session_id`、当前 `generation` 和本次 `operation_key` 接回存活的独立 PTY。控制权重新取得后，按返回的新代次输入。原进程已退出时拒绝恢复，明确启动新进程使用 `start`。

`attachment_begin/append/commit/status/read`由会话宿主统一处理，Bot聊天使用同名`session_`前缀动作。各请求固定原session与输入代次；begin固定`name/mime_type/byte_length/sha256/operation_key`，append固定原`attachment_id/offset/data/operation_key`，commit核验总长度、摘要和图片格式后返回不可变引用。status回读已接收字节，read按最多384KiB分块返回原字节。原键和偏移可恢复上传，不接受本机路径；上传和模型发送分别执行。send和draft可携带`attachments`固定引用，未声明支持的引擎在发送前拒绝。GUI草稿、消息及原投递保留同一引用，受理只消费原草稿版本；TUI不把这些引用当终端文字自动发送。

原生分叉保留历史消息的同一附件引用，发布目标会话前核对并认领原字节；不复制文件、不继承未发送附件，也不改变原Owner或扩大作品范围。认领失败保留原分叉操作，沿原键核对，不补建原生线程。

Claude、Pi 与实际握手声明支持图片的 ACP 图形会话复用受管图片引用。工作面按当前提供方能力显示图片入口。发送前核对媒体格式、整组预算与原字节，固定本机投递记录后再交给原生图片消息段。回执按原请求或原轮次绑定，只有明确受理才消费原草稿，未知保留原键及附件。

Claude 图片投递在写入前固定原提供方会话、输入 UUID 和请求内容摘要。明确恢复原会话后，可用原生当前父链的同一输入记录核对文字、图片 MIME、顺序及字节摘要。没有确切记录时保持原状态，继续保留草稿与附件。

可信作者事项入口使用`items_attachment_begin/append/commit/status/read`，Core核对原Bot事项与所属客户端后交给原宿主保存。`items_reply.attachments`在评论事务前核验，实际发送由原聊天认领；`reply_to.attachment_ids`按原问题逐题固定，合并后核验整条预算，未答或已跳过的题不能携带附件。`draft_text/draft_attachments`仅用于消费确切已提交草稿，不覆盖另一窗口的新输入。事项附件与普通机器配置权分离，不向MCP App开放桌面私有执行端。

桌面通过私有 App Server 的 `attachments/item-begin` 启用事项附件回收，通过 `attachments/item-scope` 取得 Core 核定的原事项附件宿主。草稿、逐题草稿及首次回复恢复记录在附件锁内登记保留并发布。Core 回复意图从附件核验到事务提交受独立发布锁保护。原附件宿主通过私有 `attachments/item-references` 核对 Core 事件和对应原回复意图。旧调用保留 `items_attachment_retain`，旧上传在引用来源不全时继续保留。清扫先于认领时，宿主返回原附件需重新附加的错误。查询已固定的操作仍沿原键执行。

`conversation.tools`保留原协议的`server/name`；`conversation.receipts`读取同一会话MCP中继保存的完整回执，`total_receipts/receipts_complete`标记预算省略，不从任意协议文本生成回执。Bot读取与派发均由宿主核对Core交付的原角色及WorkRef。桌面的Bot成果适配只读取原`session_id/bot_ref/generation`，再复用普通会话的Core成果核验与领域导航；它不是新的作品存储或公开写入口。

Bot的 `session_draft`沿原会话、代次和operation_key保存草稿，停用或配置变化仍允许本客户端保留草稿，原工作区范围及执行策略继续核验。草稿保存不发送、不启动引擎，关闭及切换会话先核对本次保存；读取原草稿不变成新投递。

Codex的`commands`／`session_commands`读取当前连接的技能目录，GUI与受管TUI共用原App Server适配，首项刷新、后续页固定`catalog_revision`，每页最多64项并受返回字节预算约束；不支持、空目录与读取失败分别表达。`draft`／`session_draft`及`send`／`session_send`可携带`skill_refs`固定原名称和路径，保存不读取文件或启动模型；发送前由原Codex连接重新核对已加载技能并生成结构化`skill`输入。非Codex或TUI请求携带技能选择时拒绝，错误路径与已移除技能在投递前拒绝；拒绝不制造结果未知，已写入引擎但回执未知仍沿原键查询。

`bots.session_command`固定`command_name`、`command_arguments`、`command_revision`及原`session_id/generation/operation_key`，复用Bot派发账本、固定角色配置和执行策略锁。宿主验证原生协议实际报告的目录及修订，命令不经普通请求角色前缀拼接。普通`sessions.command`仍拒绝写入Bot会话。ACP 的 `command_name` 使用原目录中的完整名称，例如 `memory show`，参数写入 `command_arguments`，无参数时传空字符串。GUI历史回忆只投影当前原消息，文字键入及候选补全只更新原草稿，不创建领域动作或新线程。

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
| `hetu.assets.inspect` | work_ref?、file_path／inline_source／staged_source | original_filename、sha256、size_bytes、kind、media_type、extension、validation | 精确作品连接使用本作品的内联字节或暂存引用。作者选定文件可走路径。识别签名并核对摘要 |
| `hetu.assets.import` | work_ref?、file_path／inline_source／staged_source、expected_file、title、source、rights_status、redistribution_allowed、rights_statement、operation_key | asset、sha256、delivery_eligible、media_verified | 作者或已批准的固定管理方案。精确连接固定当前作品与内联字节或暂存引用，Core 核对摘要并保存 |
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

输入 Schema 拒绝时，Core 在 `error.input_diagnostics` 返回至多八条诊断。每条给出合同中的 `schema_path`，当输入位置可由公开字段和数组下标表示时给出 `instance_path`。空路径代表输入根对象。必填字段缺失时给出 `missing_property`。诊断只引用合同和位置，拒绝的输入内容保持在调用方。CLI 和 MCP 继续用 `error.resolution` 定位确切动作的 Schema。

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
| `hetu.interactions.get` | task_ref、submission_id? | 单任务投影、所属作品 `work_ref`、`submission_ref`、`image_previews`、允许的局部动作 | 从当前获权任务解析所属作品。有确定归属时返回 `work_ref`。有结果时返回本次读取的批次及摘要。图片为本机核验后的等比 JPEG 缩略图 |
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

作品管理授权按固定文件字节使用。Agent 可在 `documents.preview_import` 和素材导入使用 `inline_source={filename,base64,sha256}`，Core 核对文件名、编码、摘要及 8 MiB 原字节上限。大媒体使用同作品的 `staged_source`。作者的原生文件选择器支持路径导入。内联原稿预览和完整方案另有 7 MiB 序列化结果上限，超出时返回预算错误。媒体检查提供签名和摘要，解码结果与权利声明分别核验。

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

Bot 通知保存到原 `config.notifications`，保留 `muted` 与 `needs_permission`、`task_complete`、`could_not_finish`。缺少通知对象时按三类启用且未静音读取。变更复用既有 `expected_ref` 和 `operation_key`。桌面私有 `local_settings/host` 的 `bot_attention` 仅连接已经运行且声明该能力的会话宿主。空输入读取有界实时事件。给定目标时核对原 Bot、作品、会话、线程、代次与可选待答身份。该读取没有公开 CLI／MCP 方法。

作者私有 `local_settings/host` 的 `bot_access` 复用河图账号的设备连接，通过固定 Bot 和申请标识读取及结算。网站的 Slack 安装绑定设备、账号、站点与 Bot，入站申请从 Slack 签名载荷确定工作区和成员。决定由网站先原子保存，允许后 Core 保存本机原申请授予，再以同一申请确认应用。回执未知时先读取原决定，已授予的申请可继续保存及确认，收件箱只投影本设备上已登记且启用的 Bot。

Bot 分享经作者私有 `local_settings/host` 读取冻结来源及收发原回执。发布复用河图已连接账号，网站按账号和 Bot 保存唯一链接及内容摘要，更新及停止要求确切版本。操作账本只保存原请求摘要和回执，当前版本内容单独保存。接收创建请求固定来源版本、本机执行配置和所选工具，Core 用同一事务保存新 Bot、文稿、导入来源和原回执。取得回执后可沿原键恢复，即使链接已经停止。

独立 Skill 分享复用河图已连接账号。桌面通过私有 `local_settings/host` 的 `skill_share` 固定归档摘要、版本说明及目标链接版本。网站按上传操作与分段序号保存回执，完成后在同一事务更新链接和发布回执。上传中断可按原操作查询已保存分段。停止分享固定版本，沿原操作查询撤销回执。公开读取使用链接及确切版本，逐段返回摘要供接收端复核。

独立桌面的 `skill_share` 安装从接收预览选择技能与个人或登记项目范围。可信桌面核对分享仍指向受审版本后落盘原计划。私有 `skill_install_publish` 以目录身份核对暂存与目标，用同卷排他重命名发布每个已核对的技能目录。同名项保留。回包丢失按原安装键和目录身份确认，并核对实际文件和执行位。

安装记录按目标目录与技能持久化，固定原链接、版本、归档摘要和已写入文件。`install_managed` 按记录读取本地状态。更新核对同一链接、原目录身份和原文件摘要后交换目录。移除使用 `install_remove_prepare` 和 `install_remove_apply`，将原目录排他移入暂存并复核。操作过程中发生本机编辑时恢复原目录。回执未知经 `install_resume` 继续原操作。

`install_prepare` 对可完整核对的同名本地副本提供文件数量与大小，固定本地树摘要和原身份。`install_apply.replace` 可选传入本次计划逐项确认的技能名称。交换前后重新核对本地树，发现较晚修改则恢复原副本。原操作键固定替换选择，结果未知时沿原键查询或继续。

`install_targets` 返回各范围内可选择的引擎，`install_prepare.providers` 固定所选引擎及额外安装目录。Claude Code、Droid、Continue、Trae、Grok、Augment、CodeBuddy、Kiro、OpenClaude 提供个人和项目位置，Cursor、ZCode、Antigravity 提供额外个人位置。个人位置可按 `CLAUDE_CONFIG_DIR`、`GROK_HOME`、`CODEBUDDY_CONFIG_DIR`、`KIRO_HOME`、`OPENCLAUDE_CONFIG_DIR` 解析配置目录，Droid 使用 `FACTORY_HOME_OVERRIDE` 内的 `.factory/skills`。CodeBuddy 的 `CODEBUDDY_PROJECT_CONFIG_DIR` 可指向选定项目根或其子目录。确认时重核检测结果、路径及身份，拒绝重复目录。旧 `claude` 选择、安装记录及未结算操作可沿原键恢复。

私有 `skill_install_publish` 以排他重命名发布及移除已核对的引擎链接。系统禁止建立链接时，可信桌面逐文件核对共享技能，并在对应引擎目录的同卷暂存独立副本。私有 `provider_copy` 发布路径按目录身份排他写入或交换。安装记录逐引擎保存链接身份和目标，或副本文件摘要、执行位与目录身份。同链接更新核对旧副本，移除暂存后复核字节，外来链接及本地副本得到保留，结果未知沿同一安装操作恢复。

Windows 使用目录句柄和文件身份执行排他重命名。更新先移入原操作的旧版暂存，再发布核对后的新版。恢复时若新版已经发布且可核对，则补齐原回执。若旧版已移走、目标仍为空且新版尚未发布，则先固定恢复决定，再排他恢复原目录。原目录及原字节核对通过后返回 `restored`，恢复时发现的本地编辑返回 `conflict` 并保留编辑。目标已出现新内容或暂存身份异常时保留待核对状态。Claude 位置优先使用目录联接。归档中的执行位继续留在安装清单，Windows 文件按系统执行规则处理。

`members` 按固定 Bot 读取有效授予。`revoke` 以原申请标识为操作标识，网站用独立撤回记录保留撤回时间及历史决定。已撤回的原申请继续可读，旧确认返回同一撤回事实。Core 在原 Bot 下写入对应撤回回执，入站投递资格须同时核对当前网站授予、本机原授予、账号和作品。

Slack 专用 App 安装固定河图账号、Bot、Slack 工作区、App 和 OAuth Client。网站为原连接保存 Slack Bot 用户及加密安装凭据。工作区、应用身份、授权范围或发起设备失效时终止结算。原连接与成员授予继续使用已有标识。连接目录只返回工作区、可安装项及连接状态。

`slack_setup` 固定原 Bot 与操作标识，首次提交配置刷新令牌。网站通过 Slack 轮换回执确定工作区，先创建专用 App，再沿同一 App ID 配置签名 Events。未知创建结果保持原状态；配置可沿原操作续接。网站仅向 Core 投影工作区和状态，安装复用原 Slack OAuth 及执行宿主签名。

`slack_disconnect` 以原 `bot_id`、`connector_id` 和 `connection_key` 固定断开。网站事务保存断开时间、撤回相关成员、清除待领取正文并释放安装凭据与宿主绑定。已开始的回复尝试保留原回执。Core 沿同一连接键查询断开，重连后旧操作仅返回原回执。重新授权保留连接标识并签发新连接键，断开前启动的安装流程无法恢复旧连接。

Linear 分别登记本人工作区、管理员安装和启用的 Bot。网站从 Linear GraphQL 的 `viewer` 与 `organization` 回读身份。本人使用 `actor=user` 和 `read`，安装使用 `actor=app` 及提及和委派 scope。作者设备和原操作键固定 OAuth 状态，回调换码前认领原流程。管理员安装必须回到原已关联工作区。网站保管加密安装凭据，桌面仅收工作区、成员、安装及原操作状态。

私有 `bot_access` 的 `github_list`、`github_connect` 和 `github_confirm` 读取目录、准备本人授权和确认原身份。授权固定账号、发起设备、Bot、应用和操作键。回调以 PKCE 换码，使用 GitHub 用户 API 获取数字标识，并以当前应用及该用户可见安装核对范围。作者设备提交操作键及确切用户 ID 后，以同一事务保存本人关联和原回执。目录中的安装及仓库范围带核对时间。安装页回跳参数不授予权限，重新核对取得此时能访问的安装。

`github_unlink` 固定本人关联的数字用户标识、当前修订与操作键。在同一事务中保存解除回执、移出该身份的安装目录并登记序列水位。早于解除的未确认授权在换码或确认时失效，新授权使用新的序列。

`github_repositories` 固定已确认关联、安装、核对修订及分页位置。网站在同次用户授权中获取 GitHub 返回的逐仓库名单，加密保存到安装快照。目录返回数量，展开时按同一修订读取名称。先前保存的安装及名单获取失败保留待核对状态。

`github_policy` 固定原 Bot、执行宿主签名、当前设置修订和操作键。启用覆盖本人关联可见的安装，移除与加回按安装 ID 保存例外。移除最后一个可用安装关闭当前 Bot 的 GitHub。网站原子登记操作及修订，早期回执可查询。

`github_default` 按河图账号和 GitHub 数字用户 ID 保存本人默认 Bot。设置请求固定原关联修订、当前默认修订、操作键与本机签名，目标 Bot 须与该账号有可用的共同安装。停用、移除适用范围或解除关联时清除已失效的选择并推进修订。原操作回执继续可读。

`github_members` 返回当前 Bot 与安装的成员，按确切 GitHub 用户名查询可授权身份。`github_member` 固定原 Bot 设置、安装、数字用户 ID、操作键及执行宿主证据。授权再次核对用户名的账号 ID，撤回固定原成员修订。安装退出有效范围时同一事务撤回对应成员，重新启用需重新授权。

GitHub 评论回调校验原字节签名，仅接收主动提及 App 的新工单评论、PR 普通评论和行内评论。网站用限制在原仓库的 App 安装令牌回读仓库与确切评论，复核原线程、作者、正文和时间。明确 Bot、本人默认与唯一获权候选按该顺序确定投递。按 App、仓库、事件类别及评论 ID 消重，正文加密限时保存，入队时再次核对原授权修订。

没有唯一匹配且存在 2 至 2,020 个获权 Bot 时，河图在同一 GitHub 讨论中发布候选和选择用的评论文本。每条候选评论正文预算为 32,000 UTF-8 字节，超出时续发一条并使用连续序号。稳定提及名称从 GitHub App、Client、河图账号和 Bot 派生。候选可使用该名称，重名时它与自定义名称一同显示。候选快照固定原评论、原安装、讨论、发言人、Bot、候选所在评论和授权修订。原发言人发表选择评论后，网站核验原问题、该候选所在评论的回执和候选权限，将原问题派发给所选 Bot 一次。每条候选提示和 Bot 回复各有发布回执，未知结果沿各自的原标记核对。

GitHub 回复明确返回限流时，网站按原安装保存允许再提交的时间。冷却结束后，重投原请求可继续同一发布尝试，最多继续三次。发布结果未知时仍查询原回复标记。

私有 `bot_github_delivery` 及网站 `/github-deliveries` 固定当前河图账号、原执行宿主公钥及评论身份。目录只投影原投递和仓库信息。Core 先保存正文到本机原回执，再确认收到。网站同步清除远端待取正文并保留原时间，桌面重启沿原投递恢复。执行前分别核对当前授权、作品归属和本机 auto 模式，失效的正文不进入 Agent。

桌面将原评论交给固定 Bot 的受限 Codex 会话。普通评论按安装、仓库、工单或 PR、发言人及其授权修订接续。行内评论另固定同一 PR 的顶层评论 ID，同一发言人在该行内线程继续原会话。缺行内线程或授权修订的已领取记录单独恢复。每条评论对应一个原生轮次，待核对时沿原输入回读。

`reply` 和 `reply-status` 固定原投递及回复摘要。网站取得限原仓库的安装令牌后，在原会话保存一次发布尝试。GitHub 行内回复指向已核验的顶层评论，旧投递可在首次发布前补核目标。已有尝试使用原目标，回包未知时按原回复标记核对。Core 取得已发布或明确拒绝的回执后清除本机待处理正文。

工单和 PR 普通评论共用 GitHub Issues comments API，可使用单独的 Issues 或 Pull requests 权限。令牌发行拒绝初选权限时，可在同一原仓库请求 API 支持的另一项权限。行内评论仅使用 Pull requests 权限。首次发布请求写权限，核对已存在的发布尝试只请求读权限。

`linear_policy` 固定账号、工作区、Bot、操作键和预期工作区修订。Bot 需对当前 Linear 应用身份启用，才可被本人选为默认。移除只影响当前 Bot 的启用，若它是默认 Bot 则在同一事务清除设置。网站以同一事务保存原回执和新修订，旧操作重放只返回原回执。

`linear_members` 使用当前工作区安装凭据分页查询活动成员，回读 App 用户和组织。授权固定实际成员 UUID、工作区、Bot 和原修订，撤回仍使用原成员 UUID。本人解除关联在同一事务清除该工作区的账号关联、Bot、默认值和成员授权，使用持久序号拒绝解除之前发起的旧 OAuth。管理员的工作区 App 安装独立管理。

Linear 签名事件验证请求原字节、HMAC、时间及 OAuth Client。本人用默认 Bot 开启 Agent Session 时，网站固定工作区、App 用户、原会话及 Bot 启用代次。之后从 `agentActivity.userId` 核对发言者，匹配原会话后才接受提示或停止信号。队列以原会话及活动 UUID 去重，正文加密限时保存。撤回成员、移除 Bot 或解除关联时在原事务清除相应的待处理正文。

启用工作区的 Bot 时，可信宿主以本机 Ed25519 密钥绑定原启用代次。已有未绑定的启用配置可从设置绑定此设备。网站投递目录只返回原标识。私有 `bot_linear_delivery` 领取后核对本机 Bot 的作品范围，持久保存正文及原会话再确认收到。响应丢失可按原投递查询接收结果。执行前单独核对绑定、授权与期限。

Slack Events 回调先校验签名，再核对 App、工作区、Bot 用户和原成员授予。私聊及提及事件按 Slack 原事件标识去重，投递资格在事件产生五分钟后失效，入站批处理清理过期记录。消息正文加密，记录绑定原连接、授予、频道及线程。原成员被撤回时，待投递正文与撤回决定在同一事务处理。

Slack 专用安装绑定原执行宿主公钥。私有 `bot_slack_delivery` 通过当前账号及本机签名读取投递目录，目录只返回领取所需的身份。Core 核对本机原授予后固定投递标识领取，把消息写入原宿主回执并确认收到。网站分别保存领取和确认时间，断线沿原投递回读。

宿主按账号及站点保存 Ed25519 密钥。签名固定操作、投递标识、时间和单次随机值。领取前核对网站当前安装与成员授权。收到确认可在待投递消息到期清理后沿原标识回读，结果包含本机原消息和确认时间。已收到状态只证明本机持久保存，执行与回复继续核对各自的原回执。

领取时网站从签名原消息固定回复频道和线程，生命周期独立于待投递正文。原已收到投递可提交签名答复。网站在发送前核对当前 App、宿主及成员授予，并保存原投递和答复摘要。结果分别为 `posted`、`refused` 或 `unknown`。原宿主沿同一投递查询提供方消息标识，提供方回执未知时保留原尝试。

`authorize` 在原轮次启动前读取当前授予和投递截止时间。原线程答复使用同一尝试标识及独立于待投递正文的回复路由。Slack 签名的 `message_metadata_posted` 回报须匹配原 App、消息作者、频道与尝试，成功后补记原 Slack 消息标识。

桌面通过 `pending` 恢复已保存的 Slack 本机投递，沿原答复回执用 `finish` 结算。当前 Codex 运行键由账号、Bot、原 App／工作区、成员授予、频道、线程及作品范围确定。桌面复用本机固定的受限结构化会话，启动前再次核对授权及原 Bot 配置。每条入站消息使用自己的原投递身份，只有原模型轮次完成的答复进入原 Slack 线程。模型权限限制为文本回复，外部成员的授权来自原 Slack 连接。

后台计划在释放原时段的同一事务内为符合条件的原运行保存 `failure_notice`。`first_failure` 表示本段连续失败中首次确认原生轮次失败，`turned_off` 表示原计划达到自动停用阈值。桌面按 Bot、运行类型及原运行标识记录提交，再使用当前通知偏好投递。点击回读 `memory_run_read` 或 `look_run_read` 的原 Bot 和原运行。桌面转交的详情只包含结算类型、完成时间和经协议投影的失败信息。

记忆整理准备时检查同一 Bot 的主聊天与旁支状态。后台阶段收到原宿主确认尚未启动或发送的忙碌回执时，Core 在同一事务保留原阶段、固定输入，并登记本次 `hetu.workspace_busy` 回执。相同操作键读取原拒绝。聊天空闲后沿最新的原运行引用推进，启动与发送继续使用原宿主阶段键。回执未知时继续查询原操作。

私有Bot设置的`computer`只接受`bot_id`，读取当前Bot及Core登记的原主聊天身份、固定角色和执行选择。桌面主进程据此读取受管会话记录，核对原身份后展示实际工作目录；本机资料路径、主机与账户不进入公共`hetu.bots.request`。没有原聊天或记录时不启动宿主，不把资料目录当作执行目录，也不替换为新默认引擎。

`hetu.bots.request` 的 `session_worker_history` 按原客户端、作品及固定 Bot 聊天角色核验。请求固定 `session_id`、`generation`、`parent_thread_id` 和 `child_thread_id`，可附上一页返回的 `cursor`。原宿主核对已登记子代理和原生父子关系后返回按时间正序排列的一页轮次与 `next_cursor`。桌面入口同时验证原窗格。读取直通共享会话协议。

`session_worker_interrupt` 在上述原会话身份之外固定 `turn_id` 和 `operation_key`。原宿主只向确切子线程和运行轮次发送中断，随后回读原生终态。待定结果沿 `operation` 的原键查询，终态在 `result.interrupt_state` 返回。

`session_worker_requests` 沿固定 Bot 会话和父子线程回读挂起请求，返回当前执行端的待答令牌。 `session_worker_respond` 携带该令牌、答复和原操作键，由原宿主核对原生请求并使用当前连接投递。机器宿主回执中的 `response_state=checking` 表示答复已交给原连接，原生确认以待答状态回读为准。恢复记录只保存输入摘要和回执。

`session_background_commands` 按固定 Bot 聊天及父线程读取后台命令。提供 `child_thread_id` 时核对原生父子归属。`session_background_command_stop` 另固定 `process_id`、`item_id` 和 `operation_key`。以原目录核对停止结果，待定时沿 `operation` 的原键查询，终态在 `result.command_stop_state` 返回。

`session_account_usage` 使用原 `session_id`、`generation` 和 `thread_id`。已连接时由原 Codex App Server 读取。离线时使用仅限查询的临时 App Server，读取前后核对持久会话与原账号、配置位置和渠道，查询结束后关闭。桌面请求同时核对原窗格。返回可展示的计划、用量窗口和重置时间，以及原生报告的 `reset_credits` 剩余次数和最近到期时间。离线、登录、身份变化、账号类型、版本和读取失败各有明确状态。读取无需操作键，响应省略账号资料、额度凭证标识和登录凭据。

固定只读运行的MCP使用`hetu-mcp --client <client> --collaboration-dir <directory> --read-only-bot <bot_id>`，有作品时同时绑定`--work-ref <JSON>`。Bot身份和WorkRef必须与Core登记一致，停用、归档或撤权时拒绝后续读取。工具发现只提供读取及必要发现入口；直接调用隐藏写工具、借`hetu_call_action`包装写入、传入其他管理引用／目录、打开MCP App或使用作者桥接同样拒绝，不到达业务写入账本。已获权作品读取沿原Core动作及原固定修订，无作品的Bot不由同客户端的其他连接推导作品范围。该限制只收窄当前机器连接，不修改本机auto/confirm或普通聊天权限。

巡视沿`hetu.bots.request`提供`look_read/look_prepare/look_run_read/look_run_advance/look_run_stop/look_decide`。读取使用原Bot，准备使用当前`expected_ref`、确切本机时段、时区偏移及原操作键；阶段使用`expected_run_ref`，未知时沿原运行回读。`look_decide`固定建议目录修订、建议身份及`start|dismiss`，返回原决定；start提供原主聊天与未发送的原`ask`，由宿主核对草稿版本后放入，不能调用send。设置宿主的立即巡视和停止仍走这些相同用例，后台MCP连接不拥有上述写入或决定权。

Core固定阶段意图后，宿主回执可能尚未落盘；会话`operation`对此返回`state=unknown/recorded=false`，不新建记录、不判为拒绝，也不补发请求。后续只查询原键，读到实际回执后更新原阶段；损坏或不匹配的已有记录继续报错，不能当作暂无回执。

Bot执行事项复用`hetu.bots.request`的`items_list/items_get/items_events/items_text/items_links/items_add/items_set/items_comment`。写入固定`bot_id`、已登记`session_id`、当前输入`generation`及原操作键；修改另带`expected_item_ref={bot_id,item_id,revision,sha256}`。Core核对原Bot、WorkRef、聊天快照、实际宿主及引擎客户端，普通Agent事件记录真实`client`与原聊天来源，不接受调用者自报作者身份或伪称原生Bot发言。原默认配置变化不重写旧聊天来源，停用／归档保留事项阅读，新的Agent写入按原生命周期拒绝。

`items_add`固定标题、说明、完成标准及开放状态；`items_set.patch`修改字段或明确关闭／重新打开。等待状态必须给出`wait`，需要作者状态必须给出`question`；关闭项先明确重新打开为计划中或进行中才能修改字段。评论可在任何事项状态保存，保持原状态与关闭时间；作者取消的事项不能由Agent自行恢复执行。事项完成不采纳或定稿。`items_comment`保存Agent评论及事件，返回`sent=false`，不能据存储回执宣称已向模型投递。事项、稳定序号、事件、目录修订及原回执在同一事务提交；同键异参、跨Bot／作品／来源聊天及旧版本修改拒绝。

可信作者的`local_settings/host`以独立`method=bot_items`装配原事项读取、字段／状态决定、评论、`items_snooze`、`items_seen`和确切原操作查询，不扩展配置专用的`method=bots`。延后与已读决定不向普通机器Schema开放。列表按固定目录修订分页并明确`next_offset`；详情和事件超出传输预算时提供固定`items_text`读取，Unicode按字符分页、摘要保持，不能截断长评论。MCP App拒绝该私有执行工作面，普通Agent仍通过公开机器身份操作已获权范围。

作者在事项中回复使用私有`items_reply`：固定事项版本、原评论及操作键，Core核对原Bot、来源聊天、输入代次与作品范围，将评论和投递意图一次保存，再向原执行端派发。当前已连接且空闲的受管Codex聊天提供此能力，GUI与TUI保持原表面和双方草稿，派发期间原终端不得并发写线程；其他适配器按实际能力明确阻止投递。`operation`只查询原宿主键并更新送达，不重发、不自动创建或启动替代聊天。评论已保存、执行端受理及模型回复分别呈现，确定拒绝可继续查看原评论，未知继续保留原恢复项。

`items_get.chat_target`核对原来源是否仍有已发布聊天记录。存在时保持该记录，即使执行端已停止；确证来源记录缺失后可指向同Bot、WorkRef及原客户端的当前主聊天，缺少主聊天返回null。读取错误和角色／客户端冲突不触发回退。`items_reply`消费同一解析规则，在投递意图提交前再次核对目标没有变化；回执固定此次目标的线程及宿主键，后续主聊天变化不重新派发。此投影不提供删除聊天动作，不改变原事项来源或作品决定。

`items_set_many`固定`bot_id`、`expected_item_refs`及共同`patch`，修改状态及其`wait/question/close_note`；普通机器身份另带原`session_id/generation`，每个事项都须属于该来源。可信作者的`items_snooze_many`固定相同引用数组及`until_ms`，不向普通机器入口开放。每批一至一百项，引用不得重复；原闭项、作者取消及字段要求继续逐项核验。全部变更、原事件、目录修订与一个父回执在同一事务提交，任何错误全部不写；父键重放返回首次全部结果，未知查询不拆成逐项新请求。状态或延后均不自动发起模型轮次、停止执行端或代替作品决定。

自定义延后复用`items_snooze`／`items_snooze_many`，本机月历及十五分钟时段转换成同一个`until_ms`，不新增时区字段、定时任务或执行端。Core继续核验未来365天及固定事项引用；打开弹窗不写入，未知只恢复首次固定的时刻与单项／父键。

结构化问题复用`items_add`与`items_set.patch.ask`；`ask={context?,questions:[{prompt,options:[{label,detail?}],recommended?,multi?}]}`，一至五题、每题零至八项，问题最长五百字、标签一百五十字、详情五百字，推荐索引须属于原选项，问题及选项标签分别唯一。该输入只用于`needs_you`，Core生成普通`question`文本并固定`ask_event_id`，正文与选项不分两次提交；明确替换问题建立新事件，离开需要作者状态清除当前问题身份，原事件保留。

私有`items_reply`可带`reply_to={question_event_id,answers,skipped}`，答案数组逐题对应，跳过索引准确覆盖本次仍未回答的题目；普通评论不冒充结构化答案。Core核验原问题事件、固定事项版本、未答范围及同一普通回复文本，答案与评论、原投递意图一次事务保存。已答或仍未知的同题不能另键重发，明确拒绝不显示为已答；已受理答案按原事件投影。选择及手写草稿由可信桌面按Bot／事项／问题事件保存，不能经公共Agent入口获得作者回复权或将草稿当模型受理。

结构化合并回复的`draft_text`固定本次共同编辑器实际提供的文字，null表示卡片提交而不消费独立评论草稿；宿主仅清除与原提交相同的手写文字，另一窗口的新稿保留。该字段不改变评论、答案或作者身份，仍随同一原操作恢复。未确认勾选、其他文字、已选答案和手写目标使用独立本机草稿修订及CAS，原问题替换后保留可恢复副本。

可信作者明确点击回复可在`auto|confirm`下发送，仍核对Bots启用、原作品权限和引擎审批；不能把机器执行模式当作禁止作者操作的开关。独立事项评论草稿通过私有`items_draft_get/items_draft_put`按原Bot、事项和草稿修订保存；同键异文和迟到旧稿拒绝，尚未提交的意见不覆盖主聊天草稿，也不作为已回复事件。

宿主取得原回复意图或受理回执后，先核对并清除该事项的同文草稿，再交付回执；查询和确认原回执也完成相同清稿。不同的新文字保持，草稿写入失败保留原恢复项，不让已发送文字在关闭重开后重新成为可直接提交的新稿。

未完成的开始决定由`look_read.pending_starts`回读原`start_request`，重试使用原输入及操作键。`look_decide.decision=placed`额外固定`start_operation_key`，只确认宿主已保存的草稿交接并移除待放入标记，不发送请求。`session_draft.expected_draft_version`可选；提供时必须与原会话当前稿相同，和输入代次一起在草稿写入前核验。宿主在异步返回后仍核对当前Bot、主聊天和本地稿，不能用迟到回执覆盖新输入。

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
| `hetu.work_links.create` | 两端固定修订、关系类型、operation_key | 目标工作区保存关系及修订链。跨工作区在固定方案准备请求上另传来源的 `related_management_ref` |
| `hetu.work_links.get` | work_ref、link_id，可选 revision；稳定 CLI/MCP 可另传 related_management_ref | link、sha256、current_link_ref、另一端可读性与固定资料；单端精确授权只返回关系元数据，两端分别获权后才读取确切关联作品 |
| `hetu.work_links.list` | work_ref、分页及归档筛选。稳定 CLI/MCP 可另传另一工作区的目标授权 `related_management_ref`，或用 `related_management_refs` 比较最多 16 个获权目标 | 附加授权将列表限定为当前来源被选定目标引用的关系。批量查询支持同工作区和不同工作区，返回已核对的 `checked_target_work_refs`。详情用相同两端授权及 link_id |
| `hetu.work_links.update_source` | 目标 work_ref、当前 link_ref、同一来源的 source_ref、目标当前 target_ref、operation_key | 追加关系修订。跨工作区使用相同的来源授权合同，并保留各版固定资料 |
| `hetu.work_links.set_archived` | 目标 work_ref、当前 link_ref、archived、operation_key | true 解除、false 恢复；目标单对象授权可准备方案，来源授权不能替下游管理；恢复拒绝重复有效关系 |

详情交接使用 `view_kind=related_works`，object_ref 包含 work_ref、link_id 和可选 link_revision，fixed_refs 返回对应历史的摘要及固定两端。旧版交接仍指旧版，不把更新依据当作替换历史。另一端读取失败返回 unavailable 与错误，当前性为 null；缺权限返回 requires_authorization，不探测另一端当前状态。固定作品资料不等于章节、设定或媒体快照；跨根来源继续遵循必要快照与分别获权合同。

稳定入口在同一客户端下分别核验 `management_ref` 与 `related_management_ref`。读取时核对另一端的确切对象和固定修订。工作区间准备关联时，主要授权归目标，附加授权归来源。Core 先在来源读事务中固定作品资料，再进入目标事务。方案绑定原授权修订，执行时复核该授权。已提交的关系保存快照摘要，目标端可信工作台离线回读显示 `snapshot`，当前性为 null。资料范围为 `work_profile`，章节、设定和媒体需要各自的固定依据。关系及公开回执仅载证据引用，附加授权留在私有方案记录。错误对象、撤权及再授权后的旧引用返回 forbidden。机器调用以稳定入口公布的 Schema 为准。

批量反查使用来源作品的 `management_ref` 和目标作品的 `related_management_refs`。按已授权范围列出各目标当前登记的传出关系，按 `next_cursor` 续读。任一授权不可用时整次查询失败，分页游标随实际授权修订、筛选和关系列表校验。目标授权的传入顺序不影响续页。可先以小说为来源定位改编关系，再以所选剧本为来源定位制作关系。

改编关系的建立和显式更新接受可选 `passage_mappings`。每项固定小说文稿及原文 UTF-8 字节区间，以及剧本文稿及完整 Fountain 场次区间。Core 分别向两端核对归属、修订、摘要和边界，从实际源稿截取核验过的原句，并与关系修订共同固定。更新关系时省略映射沿用已有固定依据，提交空数组解除本版映射。历史按关系修订回读。目标作者工作面可离线查看已固定原句，在线机器读取须出示实际另一端授权。

同一改编关系也接受可选 `canon_mappings`，登记小说人物或地点的固定设定引用与完整 Fountain 场次。Core 在来源作品核对设定身份、修订、摘要及实体，在目标作品核对场次范围。关系修订保存固定引用。更新时省略字段沿用本版登记，提交空数组解除本版登记。影响查询在 `canon_source=registered_scene` 时优先查阅该关系内与所选实体匹配的场次。若只匹配同实体的其他设定修订，则提示设定修订变化并显示原登记的场次。文本相同的名称不用于匹配。

从小说选区执行影响查询时，可用 `related_management_refs` 指定另一个工作区的改编作品。查询从目标工作区读取其关联修订，按已登记原句的固定修订和实际重叠范围定位场次。方案沿原场次摘要读取详情。确认及执行重新取得关联依据，目标头或关系有变化时按原基线拒绝提交。

小说选区、资料用法、设定实体及视频区间的影响查询均可携带 `scene_candidates`。每项含候选剧本的 `work_ref`、固定 `document_ref`、完整场次 `range` 和 Agent 给出的 `reason`。可与已登记的改编或制作来源一起审阅，也可只提供候选和固定起点。视频只提供候选时，`media_origin` 可省略 `production_link_id`，方案仍可播放所选固定区间。候选必须有各自的精确剧本读取范围。Core 核验起点、场次归属、摘要和边界，将候选、理由及当前修订纳入同一基线。设定沿资料用法展开成多行时，候选在该设定的第一行呈现一次。方案通过 `impact_scene.candidate_index` 读取候选自己的固定原文。相关剧本升版后，原方案显示基线变化，历史场次仍可按固定修订查看。候选仅作审阅依据，正式登记沿改编或制作关系用例办理。

采用了已登记剧本场次的媒体，也可沿制作关系和改编映射反查固定原句。反查请求须提供剧本和小说的精确授权，分别核对原场次范围、原句文稿摘要及当前修订。

独立桌面与 MCP App 的可信作者宿主通过私有 stdio 读取确切管理方案所需的外部作品，再按创作库已有登记定位。Core 核对当前作品、方案摘要、外部作品完整集合和目录中的作品身份。详情、决定及回执恢复沿原管理方案，媒体预览从固定方案的区间选择解析出确切素材。工作台读取已有方案时沿用当前有效的 Agent 授权修订。Agent 的稳定入口逐请求使用各端管理授权。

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
| `hetu.plugins.capabilities` | management_ref、work_ref、plugin_id、package_sha256，可选 `action_id` | 活动包的当前能力目录及 `capabilities_sha256`。指定 `action_id` 时返回同一目录的完整专业后端动作声明，未知 ID 返回 `hetu.capability_unavailable` |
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

专业输入缺必填字段或字段类型不符时，宿主可指出声明中的字段名、输入位置及期望类型。嵌套必填字段使用安全长度内的 JSON Pointer，例如 `/edit/id`。诊断仅包含有界的字段路径及标准 JSON 类型名，调用方可按当前动作 Schema 修正后重试。

已知专业后端动作 ID 时可在原作品和包绑定上直接传 `action_id`。回包的 `action.input_schema` 来自当前完整目录，沿回包的能力摘要准备调用。声明过大时按标准结果投影续读 `/action/input_schema`。当动作声明为 `managed_write` 且宿主支持成组候选时，单动作回包附 `candidate_request`，固定作品、插件、包与能力摘要、动作及 `prepare_work_change`。调用方在 `input.arguments` 按当前 Schema 提供对象修订、业务参数和所需操作键，使用当前作品连接执行。查询只返回请求模板，提交时继续校验授权、包与能力摘要、原对象和业务参数。包更新或停用后旧绑定失败。

## 固定媒体的插件公共读取

`hetu.extensions.sources.read_blob` 为只读数据动作，通过既有稳定插件发现／调用入口使用；接受固定asset来源、offset及有界max_bytes，不接受路径。当前作品、资产修订、记录与文件摘要逐次核验，返回Base64及完整／分块摘要。调用方重组后核对完整文件，不将素材元数据当格式解码结果。具体Schema归extensions动作合同，SDK分层及边界归[插件27](plugin/27-开放宿主SDK与核心能力审计.md#固定媒体字节的公共读取)。

已安装的专业后端可通过 `hetu.plugins.invoke` 的 `prepare_work_change` 模式为已有对象准备成组候选。宿主只接收原专业动作验证后的单次对象保存，候选沿原操作键回读。预览绑定候选摘要、包和对象修订，正式提交在同一工作区事务中写入作品变更、专业对象修订与候选使用回执。源素材记录变化、插件无法装配或专业对象已更新时重新比较原方案。

对于以完整 Schema 保存作为领域规则的专业类型，包可在该类型的 `work_change_candidate_mode` 声明 `schema`。此时能力目录的 `types` 即可发现 `hetu.extensions.objects.save` 支持 `prepare_work_change`。使用同一保存参数及原修订，Core 校验 Schema、固定来源和当前素材登记并准备候选，随后走相同预览、提交和撤销。候选只支持已有对象，未声明该模式的类型继续经专业后端准备。`calculate` 的输出可作为保存参数，执行时另附原操作键。

需要核对完整专业内容时，沿 `hetu.extensions.operations.get` 提供原操作键和 `candidate: {sha256, side, offset?}` 分页读取固定前版或已核验候选。逆向候选须以原后置修订为基线，经插件验证后恢复原专业内容。原插件保留已经渲染或执行的历史时，继续使用该专业流程提供的补偿操作。

作者方案用 `agent_operations.get` 的 `source.plugin_change`，变更历史用 `work_changes.review` 的 `plugin_change`。两者以固定方案或变更记录和候选摘要分页读取全部变更字段。字段分页偏移 `offset` 按行计数。传 `field: {index, side, offset?}` 时按 UTF-8 字节读取该字段的一侧。待审方案核验候选原回执和原工程修订，历史核验实际的两个修订。读取复用当前作品范围，随着插件停用仍可核查原记录。

同一选择器可传 `snapshot: {side, offset?}`，分页读取一侧的专业内容、固定来源及 Schema 版本。分页摘要绑定同一序列化内容。视听审阅用已声明的专业结构呈现时间线，素材预览沿原固定资产引用读取，剪辑的业务校验继续由原插件执行。

视听制作插件通过活动包发现工程包回执能力。对已经生成的工程包，沿原专业修订和 ZIP 摘要回查，使用新包更正并追加关系。宿主提供同一工作区的修订条件和原键回读。选定文件的当前许可由原插件在生成交付清单时核验。包完整性、对外送达及收件方是否换用新版分别沿原本机工具或原渠道回执核对。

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

## 固定交接与成果回传接口

首期复用已存在的任务读取、提交和操作恢复动作。下表规定各步骤使用的字段及判定方式。工具及参数的完整输入以运行时发现的 Schema 为准。

| 步骤 | 接口及必要上下文 | 结果与判定 |
| --- | --- | --- |
| 准备交接 | 在作品审阅面核对原 `TaskRef`、固定原文及选区、公开 `FeedbackRef`，从允许动作和输出合同生成交接内容 | 宿主递送同一交接，按实际能力发送、放入草稿或复制。已有返工任务沿原任务定位。请求基线或范围改变沿原请求修订用例 |
| 打开并读取 | 稳定入口使用 `hetu_open_collaboration_task` 或对应 `hetu.collaboration.open`，读取时使用 `hetu_read_creative_task` 或对应 `hetu.creative_tasks.get`。原文及公开意见按需使用既有上下文与反馈动作 | 完整任务引用、目标、请求摘要、获权来源、选区、意见和输出要求。具体创作方法按任务读取 Skill |
| 提交 | `hetu.creative_tasks.submit_result`，经实际发现的稳定工具或公开 CLI 调用。携带固定任务和请求摘要、原选区补丁或固定工作副本、`feedback_refs`、完整性声明及原 `operation_key` | Core 按当前权限和执行模式核验，返回 `submission_ref`、候选引用和提交状态。部分结果保留缺项。作者采纳沿原采纳动作 |
| 发现新批次 | 桌面沿已有 `hetu.creative_tasks.list` 读取当前作品有界任务目录，再按精确任务读取。MCP App 沿宿主绑定的任务读取。任务详情使用 `detail: "review"` 或摘要投影核对 `observation.submission_refs` | 目录计数用于发现变化。发现引用后以指定 `submission_id` 回读，核对所属作品、任务、请求及批次摘要后显示可打开成果。已打开历史批次仍按自身固定引用读取 |
| 恢复结果未知 | `hetu_read_task_operation` 或 CLI 对应原操作查询，输入原任务、动作及原键 | 成功回读同一提交。未查明时显示待核对。确知未提交并需继续时按原操作合同处理 |

作品提示优先复用现有界面桥接。会话工具通知、MCP App 宿主事件及前台检查只触发读。收到提示后以本端可信身份回读，按固定引用去重。跨请求修订发现的提交保留在其原请求下，可明确打开历史。切换读取目标后重建观察基线，事务故障、过期权限及迟到回包按各自状态处理。重新读到原批次只更新可用性，作者明确选中时才切换审阅对象。重新打开工作面沿原任务补读可审阅批次，作品目录和任务继续使用有界分页。

小说与剧本的选区返工共用 `revision` 任务。剧本场次内的行动和对白使用对应 Fountain 作者稿修订的 UTF-8 区间。交回的补丁沿任务原范围及原格式校验，结果按同一分集打开确切批次。

视频意见沿视频成果继续返工。在 `hetu.handoffs.get` 的视频对象中传入原 `media_ref` 与 `video_feedback_ref`，核对意见归属与摘要后返回公开意见及原流时基。Agent 可带同一引用调用 `hetu.video.feedback.list` 精确读回。交回时在 `hetu.video.media.save` 固定 `previous_media_ref` 与 `revision_source.feedback_ref`。有可核验落点时填写 `revision_source.output_range`。使用 `hetu.video.media.list` 的 `feedback_ref` 分页查找关联成果，详情与基础交付回读两端区间。有对应区间时才能定位播放器。

跨进程提交、可读成果和作者决定分别有确切证据。复用现有 CLI、MCP 和私有工作面合同，首期无需新增公开工具、后台服务或对话完成动作。架构见[39](39-Electron与插件优先重构架构.md#固定任务交接与成果回传)，数据见[29](29-数据字典与Schema设计.md#固定交接与成果回传的数据设计)。

## 剧本改动影响的任务合同

`hetu.creative_tasks.preview_prompt` 和 `prepare` 支持 `drama_change_impact`。以当前剧本的作者稿作为 `target_ref`，并将它和纳入比较的其他同作品剧本固定在 `input_refs`。完整批次通过 `submit_result` 提交两份 Markdown 大纲候选，并通过 `source_ref_indices` 标记引用依据。部分批次列出具体缺口，媒体用途及复用建议按实际制作版本说明。

从选段开始时，预览和保存接收 `focus_range`，包含 `byte_start`、`byte_end` 和 `quote`。Core 按 `target_ref` 验证非空选段的 UTF-8 半开字节范围及原句。选段只用于定位比较起点。独立 MCP 可打开原任务并从 `request.focus_range` 读回。整集比较和没有此字段的历史任务沿原格式读取。

方案可附加 `impact_costs.estimated` 和 `impact_costs.incurred`，分别记录预计新增支出与据提交凭证报告的已发生费用。每项填写十进制字符串 `amount`、币种代码 `currency`、说明 `basis` 和任务来源下标 `source_ref_index`。下标必须出现在该方案的 `source_ref_indices` 中。缺报价或费用凭证时省略对应字段，原有批次仍可读取。方案沿固定成果批次回读。模型费用批准、提供方任务与实际支付依据由各自入口管理。

作者工作台的「比较改动影响」走可信作者入口固定当前分集及逐项选择的其他来源，再为当前客户端登记任务连接。工作台重试沿原任务标识和操作键，核对目标、起始选段、比较意图、来源及客户端。任务持有具体的剧本和片段引用，Agent 可沿任务读取片段的定位元数据。后续制作若需读取素材字节，使用视频作品已有的素材授权。

新比较在预览和保存时由 Core 核对所有选中分集的当前修订。起始分集或对照分集已变化时返回 `revision_conflict`，作者刷新后可重新选择。已经保存的比较仍沿原任务回读。相同保存操作的重试返回原回执，已有候选继续引用当时的原文。

作者可通过可信本机入口在 `input_refs` 逐项附加 `video_clip`。每项保存媒体所属 `work_ref`、完整 `media_ref`、`start_tick` 和 `end_tick`，区间沿媒体时基。当前分集、对照分集与片段合计受任务来源总量限制。Core 核对作品归属、媒体摘要与半开区间。任务会话从 `hetu.task_context.list` 和 `read` 回读固定片段元数据，再由候选的 `source_ref_indices` 引用。作者审阅面从该任务的 `context_ref` 回读媒体，沿受管媒体接口播放区间，返回方案后继续使用原有选择和草稿。

已有剧本场次依据的镜头可在 `hetu.video.media.save` 提供 `script_scene`，使用 `documents.scene_index` 返回的剧本作品、文稿修订及摘要、完整场次的字节区间。同工作区作者调用沿原校验。两个独立工作区通过 `agent_operations.prepare` 固定登记方案，`management_ref` 绑定视频作品，`related_management_ref` 绑定剧本。Core 从剧本核验固定场次，原来源授权修订在批准和提交时再次校验。已完成操作沿原键回读，分析链路沿视频作品所持的制作关系追溯。任务读取片段返回 `scene_dependency`。任务已纳入原剧本修订时，返回核验过的场次标题、原文范围和本任务来源序号。缺少登记或原修订未纳入任务时，分别返回 `unregistered` 或 `outside_scope`。仅获权视频作品的连接读取媒体或清单时，场次引用留在原记录中。

读取任务返回 `impact_sources` 标记剧本依据的当前性，按任务来源序号定位。任务详情的 `impact_clip_time_bases` 以来源序号为键，提供经核验片段的有理数时基，供同名片段按区间显示。读取片段信息时再按原 `context_ref` 返回登记状态或错误。通过原局部选择动作保存单个方案和理由，通过原公开意见动作保存返工范围并交接。Core 在保存选择或带有选择的继续意见时重核剧本基线。定稿、采用素材、外部付费和实际制作仍沿各自领域入口。 [流程与时序](23-业务流程与MCP时序.md#65-比较改动影响与接续返工)

作品内的作者审阅面可在 `hetu.task_feedback.save` 的单方案偏好中提交 `future_constraint.scope` 与 `future_constraint.rule`。Core 重核作者身份、方案所属任务与各剧本依据，在同一事务保存公开意见和当前剧本的资料草稿。草稿来源说明保留固定候选和意见标识。任务连接通过 `hetu.task_feedback.list` 回读理由、作者当时填写的适用范围及约束，以及对应的 `future_resource_ref`。后续修订通过作品资料入口获权读取，正式采用走资料原入口。回执丢失按原意见操作键恢复。

单方案的继续意见可携带 `reuse_clips`，逐条固定作者在该方案中勾选的原片版本和区间。完整引用须属于所选候选，意见及固定片段沿同一操作保存和回读。空列表表示本次只交接剧本返工。

同一继续意见可在 `target_refs` 加入一种或多种剧本原文选区，使用既有的 `context` 意见目标及原句。Core 核对 UTF-8 字节范围和原句，并确认选区所属分集的原稿修订已被该候选引用。所选方案继续以 `selected_refs` 登记。

处理含原文选区的继续意见时，沿原 `submit_result` 引用该条意见。每个准备交回的分集提交一份 `text` 候选，使用原稿格式、单个原稿来源序号和 `patches`。Core 按各自分集的固定修订合成参考稿，校验每条补丁包含于作者所选范围，完整批次覆盖意见涉及的分集。原比较批次仍按原引用读取。

用 `hetu.creative_tasks.list` 按 `target_document_id` 查找成果时，起始分集沿原任务入口回读。其他分集只有实际交回改稿后才命中，结果的 `episode_revision` 给出该分集、原稿修订及最近一次包含本集改稿的固定批次。后续部分批次可以只交部分分集，各分集仍能定位最近一次实际交回的稿件。

跨集补丁参考稿沿 `hetu.drafts.preview_adoption` 和 `hetu.drafts.adopt` 采纳。两步都核对草稿绑定的本集原稿修订与目标当前修订。本集正文已变化时返回 `revision_conflict`，原参考稿仍可读取。各分集的采纳和定稿分别确认。

制作工具导出文件后，先用 `hetu.assets.import` 固定字节，再经 `hetu.video.media.save` 登记成果。需要关联剧本方案时，在明确连接整个工作区的执行入口附上 `impact_handoff.candidate_ref` 与 `feedback_ref`，并提供场次依据 `script_scene`、镜头映射 `clip_mappings` 或两者。Core 核对原意见明确选择该候选、剧本依据仍有效。场次须属于任务剧本及候选引用的原稿修订，且与该条继续意见至少一处选区相交。镜头映射按固定媒体修订和两端范围校验。意见带 `reuse_clips` 时，每条映射须落在该意见所选区间内。旧意见省略字段时沿既有候选映射规则核验。已有成果可以继续回读，基线发生变化后的新制作须重核。同键重试返回原保存回执。

`hetu.video.media.get` 和 `hetu.video.delivery.preview` 返回来源标题、固定媒体引用及两端时基和范围。整工作区连接可在交付项回读已登记的场次引用。交付预览重核本版文件、字幕及登记来源的当前交付权利。再次从中间版本剪取时，所剪区间与其中的复用区间相交，便沿该映射登记的整段来源继续查找。半开区间仅相邻时仍可独立交付。区间内的局部时间变换随剪辑工程核验。历史审阅可继续回读原版本和登记来源。字段见[视频审阅 Schema](../contracts/schemas/video-review.schema.json)。
