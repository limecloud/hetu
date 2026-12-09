# 作品与本机管理工作法

只读查询得到答案后停止。连续管理沿当前执行模式推进，不为每步重复建计划或让作者转填表单。 统一分流见[任务合同](../task-contract.md#参与程度与停止条件)。

以当前安装版本公布的 Schema 为准。下面是用例导航，不是可跳过发现和授权的固定调用脚本。

## 连接与原操作

稳定连接只固定客户端。新作品沿独立筹备返回的 management_ref；已有作品使用作者在当前页面明确授予的作品引用，逐次携带完整 revision。不得枚举书库、猜目录或使用其他作品引用。页面交接中的对象与固定修订是本次目标，不默认处理全书。

读取原状态、填好领域输入、准备固定方案、返回供作者核对、获批执行、读取同一方案和最终领域对象。每个动作使用原键与原输入恢复。`executing` 表示副作用仍在确认；先回读方案和原操作，不换键重复导入、交付、提交或推送。

同作品的专业工程可纳入成组变更。先发现插件的 `work_change_candidate_version`，用 `plugins.invoke` 的 `prepare_work_change` 模式执行确切的专业写动作，再把返回的 `candidate_ref` 放入整组预览的 `plugin_candidates`。准备候选后读回原专业对象。涉及撤销时先查原变更的工程前后修订，经原插件准备逆向候选，再按 Schema 携带候选预查。作者从历史要求准备撤销方案时，通过 `agent_operations.prepare` 固定 `hetu.work_changes.restore`，交回方案供比较和决定。批准后沿原方案及执行键接续。插件不允许恢复原状态时，按专业流程准备补偿方案。

如果实际能力目录中的专业 `types` 为所选类型声明 `work_change_candidate_mode: schema`，可在 `prepare_work_change` 下使用 `hetu.extensions.objects.save`。按当前对象修订和摘要提交已经计算的完整内容、标题及固定来源。`calculate` 的保存参数另加原操作键即可准备候选；仍由 Core 校验同一保存合同及来源，随后按原成组预览和撤销。没有此声明时沿插件自己的专业写动作准备候选。

专业对象较大时，在 `plugin_objects` 选中对象，并按实际 Schema 使用 `plugin_object_fields` 固定内容的 JSON Pointer。脚本从 `state.plugin_objects[].fields` 读取所选 `path` 与 `value`。声明 Schema 候选模式的对象可返回公共保存参数 `content_patches`，每项包含确切路径、原值和新值。提交或逆向准备前仍固定完整对象修订，程序输出和正式候选使用同一原参数。

跨作品影响路径中的大型专业工程可用 `impact_plugin_fields`。先从 `impact` 找到已匹配工程，再选定其 `work_ref`、`owner_plugin_id`、`object_id` 和字段 `path`。脚本从 `state.impact_plugin_details[].fields` 读取所选字段，并用对应 `object_ref` 核对完整修订。局部字段与全文展开互斥，继续携带原路径各端的精确授权。

需要按条件挑选专业结果时，将备选引用放入基线的 `selection.plugin_candidates`。脚本从 `state.plugin_candidates` 读取差异与引用，并在输出的 `plugin_candidates` 给出所选引用。每个专业对象最多选一个结果。差异标记为缩略时，用候选的原操作定位完整内容，再核对选择依据。

用外部工具处理视频时，先用 `hetu.assets.read_blob` 下载所选固定素材，核对各页引用及最终字节摘要。在当前环境处理并解码检查输出后，通过原素材导入方案提交 `inline_source` 和 `derivation`。来源填入实际使用的固定 `asset_refs`，并记录工具和方法摘要。基线同时选择当前 `media_ids` 和新 `derived_asset_refs`，在 `media_changes` 提交选中的 `replacement_asset_ref`。剪短、改速或重排时填写 `replacement_timing` 和按新时间坐标组织的镜头映射及字幕。原版已定位的返工意见也要提供新落点或标明未定位。让作者播放前后版本，并沿同一整组方案决定。

大媒体使用同一连接的 `assets.upload_begin` 固定文件名、总字节和完整摘要，confirm 先按固定管理方案执行开始。按返回的 `chunk_bytes` 计算每块原始字节摘要，用 `assets.upload_append` 携带固定 `upload_ref`、字节偏移和原操作键。断开后用 `assets.upload_get` 确认已持久化偏移。状态为 `ready` 后用 `staged_source: upload_ref` 代替 `inline_source` 预览和导入，保留原 `derivation`。取得正式回执后可释放暂存。后续试算继续引用正式素材修订。

处理当前素材时，在当版 Schema 支持的情况下随派生导入设置 `require_current_sources: true`。冲突后核对实际编入处理的原素材与当前修订，再决定重新处理或按历史来源提出候选。尾块校验取消后先回读原偏移，有需要时用原键与原字节恢复。确认放弃本次处理时，用原 `upload_ref` 释放对应暂存。

核对小说到剧本、视频的影响时，稳定连接使用当前小说的 `management_ref`，并按当前动作 Schema 传入实际关联终点的 `related_management_refs`。在试算、准备、审阅、按真实会话指令记录决定、执行与回读原回执时都提供当前有效的关联授权。基线和方案记录仅保留固定的业务依据。回执过大时按返回的原操作键或分页继续，关联授权从本次请求补齐。

跨独立作品返工时，为各作品准备固定提交或撤销方案。沿 `hetu.work_changes.review_group` 按顺序交回各确切方案、审核状态及已提交的变更引用。结果未知先查原组及原方案。遇到过期项时，根据已经生效的变化重新选基线，准备后续方案或独立撤销，并保留历史回执。

## 按目标发现动作

| 目标 | 读取与准备 |
| --- | --- |
| 书名、简介、卷章与大纲 | 读取 novels、documents、outlines，准备资料、结构、空章节或大纲方案。空章节不能夹带正文，正文改用创作任务。 |
| 人物、地点、规则 | 读取固定设定与引用，准备 typed_changes；锁定时请作者作解锁决定，不自动解锁。 |
| 剧情和短剧 | 读取固定剧情、骨架、场次和原著映射，准备剧情校正、骨架修改、项目、分集或空剧本。台词和动作走独立参考稿。 |
| 关联作品 | list／get 读取固定关系和历史，按使用依据的目标作品准备更新、解除或恢复方案；关联不授予另一端读取权。 |
| 资料与图片 | 资料维护走获权 resource_organize 任务；关联、素材权利声明及文件导入走固定方案。先 inspect，再固定摘要；不能把参考许可猜成可再分发。 |
| 问题意见 | 读取确切报告和 finding_id，可提交 findings.suggest；建议不改变正式处置；作者在会话作出取舍后，通过固定 `findings.disposition` 方案执行。 |
| 原稿导入 | 先 preview_import，解释可观察的格式损失，准备完整导入方案。执行使用审阅时固定的原文件字节，不替换为后来变化的外部文件。 |
| 导出交付 | 读取选定修订，preview_export 或 bundles.preview，准备完整方案；正式交付只用有效定稿。作者批准后执行并回读、校验产物。 |
| 快照 | 读取 HEAD 和变更，填写身份、说明及选集，按已有 snapshot 准备、独立批准和执行合同继续。 |
| 文稿版本 | 精确作品调用 git.status、diff、snapshot、log、read_version 时显式携带 work_ref。prepare 固定作品版本头、所选路径及提交身份，在当前对话展示完整差异及提交身份，作者决定后用 `git.record_snapshot_decision` 登记，再，用原 snapshot_id 和执行键提交；同根其他作品与旧工作区历史不可读。 |
| 工作区版本线与同步 | 仅在实际发现且具有对应工作区授权时读取 git.references、read_version 和 merge_preview，准备分支、合并或远端方案。fetch 固定远端提交；pull 合并已拉取的确切提交；push 只推送固定提交，不强制覆盖。精确作品授权不扩大为整仓权限。 |

版本线切换及合并组织 Git 版本记录，保留当前正文、领域修订和未保存稿。作者要恢复历史内容时先读取确切 commit_id 与有界文件，比较后通过参考稿流程交付，不把历史 checkout 直接覆盖作品。远端仅用不含凭据的 HTTPS、SSH 或明确本地路径；私密信息和凭据不进入普通回读。

长文版本先发现是否支持分页：`git.read_version` 固定 `commit_id,path,max_bytes`，沿返回的 `next_offset_bytes` 继续；`git.diff/snapshot_diff` 分别沿两侧返回的下一偏移读取，不把同一个偏移套到不同文本。偏移按 UTF-8 字节边界，不按中文字数或 JavaScript 字符数计算。每页核对完整文件摘要；固定快照变化时重新准备，不把缺页、截断或前几段当作整篇。未支持分页的旧入口超限时说明能力缺口，不扩大授权或直接读内核文件。

文件导入使用 `inline_source: {filename, base64, sha256}`：在当前 Agent 宿主已授权的文件范围内取得字节，再提交给河图；作品授权不会让河图代读任意本机 `file_path`。先检查或预览，再把相同内容交给固定方案。单文件原字节至多 8 MiB，方案和预览另受审阅传输预算约束；超出时拆分原稿或压缩参考图，不换成路径绕过限制。作者手动选择文件仍使用原生文件选择器。

导入与交付显式携带当前精确 `work_ref`。小说单章导入的 `novel_expected` 和批量导入的 `expected` 固定审阅时目录修订／摘要；剧本导入的 `drama_project_ref` 固定项目身份、修订和摘要，由 Core 原子建立正文和分集。导入预览也固定同一作品，不能把小说预览改投剧本，或创建未归属游离稿。批量条目保留原顺序、同名和原字节，执行后逐篇回读来源与正文。

文稿导出固定同作品 `revision_refs`；作品包固定本作品设定、正文、素材与线索。没有作品归属的历史报告／骨架／比较不能借同目录加入包内；视频工程不使用文稿包替代。整书导入按[导入工作法](import.md)在当前 Agent 会话登记真实指令和固定范围，范围内连续执行，不要求进入桌面批准；交付仍按各自决定合同审阅确切正文、格式损失和选集。实际结果保留路径和摘要，包核验携带同一 `work_ref,bundle_id`；核验不等于版权确认或作者认可。旧包没有作品归属时据实说明，不换整根授权绕过。

## 作品与设定归属

先用当前获权 WorkRef 读取 `hetu.blueprints.get`，不要省略对象后读到旧根设定。新剧本／视频自带空设定；旧项目返回 `initialized=false` 时，发现并准备 `hetu.blueprints.initialize` 固定方案，供作者审阅。建立自身设定不授权读取原著，也不自动复制任何事实。

设定变更的 expected 使用回读的 `blueprint_id,revision,sha256`；人物或地点 ID 和修订号不能在不同作品间替换。任务的输入设定固定 `kind=blueprint,work_ref,blueprint_id,revision,sha256`，同时明确任务 work_ref 和目标文档。角色图片的 subject_refs 固定同一作品与设定身份，不能仅凭角色姓名关联。查询文档、参考稿和任务时使用 work_ref，沿已有目标恢复旧任务，不因列表缺项重建。

读取资料中的历史设定关联时，同时使用其 `blueprint_revision` 和 `blueprint_sha256`，交给 `hetu.blueprints.get` 的 `revision,sha256` 精确解析；不能只按修订号查当前设定。已知作品归属时一并传 work_ref，摘要不匹配则停止。精确授权无法读取旧关联时说明缺少的范围，不省略 work_ref 绕过授权。人物跨修订的身份以同一设定和实体 ID 判断，不能把其他作品中的同号人物合并。

同根权限仍按授权合同解释；精确单作品授权遇到其他来源或尚未支持对象范围的资料时，说明缺少的具体范围和能力，不改用整根引用绕过。作者稿、旧候选和报告保持原设定修订，更新设定只产生新的当前性判断，不重写历史。

## 同组修改正文、目录和设定

从稳定 CLI 或 MCP 使用 `hetu.collaboration.inspect` 按动作发现当前 Schema，沿描述中的 `method_resource` 读取该版本随包工作法。分段读取保留原摘要。先用 `baseline` 固定选定的依据，再用 `state` 读取实际投影和摘要。按本次任务选择各项输入，核对基线的覆盖及影响返回的缺项。

需要从问题定位章节或分集时，先发现 `hetu.documents.find_passages`。按当前作品提交人物、事件或原词变体，沿 `next_cursor` 读取后续页，直到覆盖目标范围。用上下文判断哪些命中与目标有关。将确认命中的 `range` 放入 `selection.document_ranges`，同时把文稿 ID 放入 `selection.document_ids`。保持命中的 `document_ref`，发生修订冲突时重新定位原句。

通过当前工作区的 `hetu.capabilities.get` 或运行时能力目录核对 `hetu.work_changes.preview` 的合同修订。以下示例使用合同修订 `1`。用 `hetu.work_changes.baseline` 固定参与推导的文稿、资料和媒体，并取得作品目录和设定修订。逐篇用固定引用回读已保存正文。另一个作品的证据沿相应授权读取，并明确标注未覆盖范围。

下列 Python 函数用 UTF-8 字节计算一处补丁。输入传入已固定版本的正文和一处可唯一定位的引句。相同引句出现多次时，从已核对的场次或段落另取一段唯一文字。

```python
def manuscript_patch(content, quote, replacement):
    original = content.encode("utf-8")
    exact_quote = quote.encode("utf-8")
    if not exact_quote or original.count(exact_quote) != 1:
        raise ValueError("引句须在固定文稿中唯一出现")
    start = original.index(exact_quote)
    return {
        "byte_start": start,
        "byte_end": start + len(exact_quote),
        "quote": quote,
        "replacement": replacement,
    }
```

将每篇的 `document_ref` 与按原文字节顺序排列的 `patches` 放进 `documents`。目录变化使用完整身份顺序，设定变化使用固定 `expected` 和原领域的 `typed_changes`。通过 `hetu.work_changes.preview` 核对原句、替换内容、目录顺序和设定实体的前后值。随后按当前执行模式，用相同输入和返回的 `preview_sha256` 执行 `apply`。保存 `change_ref` 后用 `get` 回读全部新修订。可从 `list` 按作品和文稿找回原变更与撤销引用。要撤销时，确认原组各项仍为提交后的当前修订，使用原 `change_ref` 和本次撤销键。来源或目标变化时重新评估整组差异。

调整小说卷章时，按实际合同构造 `structure.novel` 的最终卷章目录，为移出章节附上固定文稿引用。剧本和视频分集调整时，选择 `include_episode_directory: true`，从固定分集目录逐项取 `episode_id`、`revision`、`sha256`，加上目标 `archived` 组成完整 `structure.episodes`。需要新增时，在目标位置加入 `new_episode`，提交时回读实际身份。剧本分集的归档状态变动还要带上其 `document_ref`，同篇正文补丁另行处理。脚本可从 `state.episode_directory` 获取已有分集依据。撤销会保留新增分集的归档记录。

正文改动会改变资料引用位置时，同组返回 `resource_usages`。先固定文稿、资料及已有用法，归档用法可由 `resource_usage_ids` 明确选入。为改完的文稿填入结果正文的字节坐标、引句及 `result_sha256`，Rhai 可用 `sha256(result_text)` 计算 UTF-8 摘要。

资料条目需要与正文共同生效时，在 `resource_changes` 中为每项填写组内唯一的 `key`。新建填完整 `content`，更新再加原 `resource_ref`，归档填原 `resource_ref` 和 `archive: true`。资料用法可以用 `resource_ref: {result_key: "组内资料键"}` 指向同组新建或更新后的资料。从预览核对资料前后状态，提交后从原回执和资料用法目录核对实际新修订。撤销新增资料前会核对组外活动用法。

调整视频成果登记时，将目标媒体放入 `selection.media_ids`，在 `media_changes` 填入固定 `media_ref` 及要变更的名称、字幕轨或镜头来源映射。数组填写完整目标，空数组表示清空。字幕轨使用同作品的 WebVTT 固定素材，来源与本版区间使用各自的原时基。提交或撤销后用回执中的新 `media_ref` 回读，前版的意见和认可沿原引用读取。可编辑剪辑工程继续通过原制作工具处理。

转换需要当前作品的专业成果时，先通过 `hetu.plugin_results.list` 核对对象和 Owner。在基线的 `plugin_objects` 选择确切对象，转换可读 `state.plugin_objects` 中的固定内容。对象升版后先核对新依据再试算。

需要准备新的专业结果时，用 `hetu.plugins.inspect` 核对本机活动包和摘要，再按该专业对象所属作品的精确授权调用 `hetu.plugins.capabilities`。从当前包返回的动作合同准备候选，把固定候选引用放入 `selection.plugin_candidates`。已保留对象的内容可独立回读。候选缺失、所属包停用及跨作品只读影响都须在方案中标出。视听结果的素材字节另沿固定素材引用读取。

需要为本次目标编写转换时，发现 `hetu.work_changes.transform` 和它的实际合同。输入包括前一步固定的 `baseline`、`method: {runtime: "rhai-1.27.0/1", source}` 及 `parameters`。脚本读取所选文稿、当前目录与设定。若需要资料正文、文稿中的已登记资料用法或固定媒体时基，将 `include_source_details: true` 加到基线的 `selection`。分别读取 `state.resource_details`、`state.resource_usages` 和 `state.media_details`。标为过期的用法保留原修订，需要重新核对位置。示例将同一句话在获权的多篇已保存正文中作一致替换。每篇要求原句只出现一次。

编写脚本前可用 `hetu.work_changes.state` 读取同一 `work_ref` 与 `baseline` 的实际投影。大结果按返回的原请求与只读分页说明，逐项读取 `/state` 下的固定字段。把 `state_sha256` 作为试算的 `expected_state_sha256`，由 Core 核对实际输入。

大型设定集可用 `selection.canon_fields: {expected, paths}` 读取指定字段。从 `blueprints.get` 取得 `binding.blueprint_ref` 填入 `expected`，核对位置和身份后选取 JSON Pointer，例如 `/locations/0/name`。转换从 `state.canon.fields` 读取字段。只需保留设定修订时将 `paths` 设为空数组。提交仍核对整份设定修订。

专业工程的新剪法可通过 `hetu.work_changes.calculate` 计算。先发现插件确切动作 Schema，固定当前工程及素材引用，读取 `state.plugin_objects`。Rhai 从实际片段、源区间和时基生成动作参数，回包的 `output` 供 Agent 检查并交给 `hetu.plugins.invoke`。按插件合同填写原对象修订、摘要和原操作键，以 `prepare_work_change: true` 准备候选。涉及渲染时沿固定素材读取、实际解码检查和派生资产登记处理。用原插件候选重新固定整组试算基线，交回最终差异。

如作者选择留存专业剪法，在候选仍可提交时调用 `methods.record_use`。按实际 Schema 带原计算输入、专业候选、整组试算输入及摘要，从当前执行模式登记成功试算及留存方法。插件动作参数取自原计算输出，另加操作键。采用后以原成功试算和正式变更登记应用。用 `methods.replay` 复验原计算，用 `methods.preview` 在新工程重算，再发现本次可用的插件动作并准备候选。

作者希望等实际使用后再选方法时，将原计算、候选和结果摘要作为 `professional_calculation` 随成组预览及提交固定。以后从原变更历史交接，按 `methods.record_use` 的 `applied` 合同提供该 `change_ref` 和留存标题。使用原确切授权复验。确认后继续回读固定方法，准备分发时只带方法及新工程所需参数。

同组有多项专业计算时，按已发现的合同使用 `professional_calculations` 数组，分别绑定各自的候选。历史的 `method_calculations` 返回原方法与候选依据。按作者所选在 `methods.record_use` 另传 `method_candidate_ref`，留存并复验这一项。

将专业剪法封装为插件动作后，调用回包的 `professional` 可用于发现原插件动作，`transform` 可连同新候选和输出摘要进入 `professional_calculation`。在目标作品核对活动插件和当前 Schema，按输出准备候选，再交回整组预览。准备分发材料时先核对方法源码中嵌入的示例和常量。

长章只需改动局部时，在 `selection.document_ids` 选中目标，再以 `selection.document_ranges` 指定各处绝对 UTF-8 字节坐标。具体字段以当前 Schema 为准。同篇范围分开登记，选入草稿时按草稿正文定位。脚本从 `state.documents[].ranges` 取得 `byte_start`、`byte_end` 和 `content`，将片段内偏移加到该段的 `byte_start` 生成补丁。试算、结构化预览和正式提交都核对每条补丁是否落入所选范围。没有指定局部选区的已选文稿仍读取全文。

作者从正文菜单交接选区时，`fixed_refs` 中的 `work_change_baseline` 已绑定所选范围、正式修订以及可选草稿。先用其中的 `work_ref` 和 `baseline` 调用 `work_changes.state`，读取选区并按同一状态摘要试算。基线过期时请作者重新选区。

试算失败时读取 `error.transform_diagnostic`。编译和运行问题按 `reason`、行和列修正，输出和领域预览问题核对相应合同。依据发生变化时先取得新基线。若作者选择保留失败，用 `methods.record_use` 提交原试算和实际错误码，Core 复验后保存诊断。

核对从小说到剧本和视频的影响时，按照当前 `baseline` 合同加入 `selection.impact`。从原文起步时，填写固定文稿与原文区间并选入该文稿。从已知用法起步时，填写 `resource_usage_id` 并选入用法、所属资料及文稿。从小说设定起步时，先用 `hetu.blueprints.get` 核对当前设定，填入 `canon_entity_ref`，查找该设定通过固定资料登记的原文用法。必要时以资料或文稿缩小范围。发现的原文需要写入时，显式选入该文稿。

从原文起步且已知目标作品时，传入 `registered_targets` 的剧本引用、可选视频引用和各自当前精确授权。核对找到的关系、已匹配场次与素材，以及关系缺失的阶段。同一对作品有多条活动关系时，先用现有关系读取选定确切关系，再按其 ID 固定。

用已登记关联固定改编和制作路径。选定下游剧本、媒体及专业成果，或在单部下游作品成果较少时用 `discover_plugin_objects: true` 核对其成果目录。读取 `state.impact` 中已核对的场次、区间和缺项。设定、资料、原著修订变化及已归档用法分别提示，重新核对后再使用对应路径。语义判断另列为 Agent 推断。缺少跨作品读取范围时通过原授权入口核对来源。

同一场次登记了关系原句和骨架来源时，从该场次的 `source_ranges` 核对全部原文区间。从视频反查时从 `novel_sources` 核对固定原句。若同一原句匹配多场，逐场核对实际剧本修订和原句范围。

向下核对选定视频时，用 `include_media_coverage: true` 读取视频时基下的 `untraced_ranges`。沿复用分支查看 `source_untraced_ranges` 和原时基。局部复用仍需在原剪辑工程核对变速及逐帧位置。

转换确需已匹配工程的内容时，在固定影响路径的同一个 `selection` 中设置 `include_impact_plugin_details: true`。从 `state.impact_plugin_details` 读取固定内容，通过 `object_ref` 核对与影响路径的对象及修订一致。工程升版后重新固定输入，投影超限时明确选择所需工程。专业写入仍使用该工程所属作品的连接和原插件。

转换需要对白和行动原文时，可在同一选择中设置 `include_impact_scene_details: true`。通过 `work_ref`、`document_ref` 和 `range` 将 `state.impact_scene_details` 的原文与 `state.impact` 的场次对应。继续区分已登记映射与提交核对的候选，逐部核对剧本读取范围。

核对改编骨架直接登记的出场人物或场次地点时，为 `canon_entity_ref` 加上同层的 `canon_source: "registered_scene"`。从 `scripts[].scenes` 读取实际场次及 `canon_registration`，并检查骨架固定的 `registered_canon_ref`。资料用法与骨架登记可各选一条路径。骨架设定过期时使用原固定场次回查证据。

从视频反查上游时，在当前视频作品申请基线。用 `media_origin` 固定 `media_ref`、可选的原时基 `range` 和已登记的 `production_link_id`。继续反查小说时填写同层的 `adaptation_link_id`。按确切授权读场次及 `novel_sources`，保留缺映射的段落。复用关系记录本版重叠区间和完整的登记源片区间，变速后逐帧对应沿原剪辑工程核对。

视频与剧本分别存放时，先用剧本的精确授权读取 `documents.scene_index`。以视频授权准备 `hetu.video.media.save`，用 `related_management_ref` 传剧本授权，并在固定输入中登记同一 `script_scene`。按已选结果记录决定并提交。反查时经视频作品持有的制作关系读取场次，并分别提供实际要核对的剧本和小说授权。

```rhai
let documents = [];
for document in state.documents {
    let pieces = document.content.split(parameters.quote);
    if pieces.len() == 2 {
        let start = utf8_len(pieces[0]);
        documents.push(#{
            document_ref: document.document_ref,
            patches: [#{
                byte_start: start,
                byte_end: start + utf8_len(parameters.quote),
                quote: parameters.quote,
                replacement: parameters.replacement
            }]
        });
    }
}
#{documents: documents}
```

参数用 JSON 传入，例如 `{"quote":"旧动机","replacement":"新动机"}`。试算返回 `change_input` 和 `preview`，核对影响范围后用该输入及其 `preview_sha256` 提交。若作者想在工作台比较，使用 `hetu.agent_operations.prepare` 保存同一 `apply` 输入，在「管理方案」继续。作者选择保留方法时，在原基线仍有效时用 `hetu.work_changes.methods.save` 登记，并从来源作品用 `methods.list/get` 发现和回读。随包工作法用 `hetu.methods.list/read` 固定读取。

复用留存方法时，先为目标作品选定新基线和参数，再使用 `hetu.work_changes.methods.preview`，在 `source` 中传来源 `work_ref` 和从目录取得的 `method_ref`。稳定连接跨作品调用时，`management_ref` 是目标作品授权，`method_management_ref` 是来源作品授权。确认返回的 `method_source`、执行摘要和目标差异，再沿目标作品的整组变更入口继续。分页恢复以原请求为准。

通过稳定连接留存方法时使用来源作品的 `management_ref`，带跨作品依据的试算继续提供当前 `related_management_refs`。auto 按作者明确的留存指令直接调用 `methods.save`，confirm 以该动作为固定管理方案目标，复核试算摘要后记录真实决定并执行。结果未知沿原操作键查询，回读原投影复验仍需各关联终点的有效授权。

从「让 AI 调整此方案」收到 `revises` 时，先用 `hetu.agent_operations.get` 回读其中的原方案标识和摘要。核对具体原句时，传 `source: {document_id, byte_start}` 读取原修订的上下文。有 `revises.video_clip` 时，把它传给 `source.plugin_change`，核对原剪辑、输出区间和固定素材。按本次意见和当前基线重新试算，再调用 `hetu.agent_operations.prepare` 并原样传入 `revises`。回读新版及原方案，交给作者审阅。

文稿工作面显式交接一份或多份草稿时，逐项从 `fixed_refs` 取得文稿和草稿引用，用 `hetu.work_changes.drafts.read` 核对固定内容及正式基线。把同批文稿放入 `selection.document_ids`，把草稿引用放入 `selection.draft_refs`。草稿试算的选区和原句按对应稿件的 UTF-8 字节计算，返回 `draft_only`。作者保存其编辑稿后按新的正式修订重设基线，重新运行转换。

核对原试算时，使用来源作品与固定 `method_ref` 调用 `hetu.work_changes.methods.replay`。结果给出原参数、基线和输出的核对摘要。历史试算用于解释原结果，需要应用时按当前作品重新固定基线并试算。旧方法缺少原投影时可继续读取方法，并用新基线和参数试算。

作者明确选择保留使用记录时，发现 `hetu.work_changes.methods.record_use`。成功试算固定原输入与预览摘要，失败固定原输入和实际错误代码。填写作者认可的创作目标，未采用及应用沿原成功试算继承目标。应用同时引用同一预览的正式 `change_ref`。用 `methods.list_uses` 按作品、目标和方法摘要核对原记录，也可按目标查看去重计数。跨作品分别用各自的授权查询，同一方法更改代码后使用新的摘要。

稳定连接使用当前作品的精确授权。auto 按作者指令直接登记，confirm 将 `methods.record_use` 作为固定管理方案目标。跨作品试算及其后续使用记录的登记、决定、执行与恢复使用当前有效的关联授权。

作者同时要求保存成功试算的方法及可复验依据时，在仍有效的原基线提交 `outcome: "trial"` 和 `retain_method_title`。核对回执的 `record.evidence.retained_method.method_ref`，记录应用时沿原试算自动保留该引用。固化交接的代表应用已有此引用时，用该作品和方法引用直接复验。较早的使用记录继续按方法摘要查目录。

比较相似需求时，先回读原有创作目标和凭据，再将作者同意一起核对的确切目标放入 `methods.list_uses` 的 `goals`。用 `group_by_method: true` 比较各方法的去重结果。需要验证某个方法的实际应用时，用同一批目标和方法摘要回查原记录，再通过 `methods.list` 的 `method_sha256` 查找当前来源作品已留存的方法。

作者要寻找可能适合固化的方法时，用所选作品范围、`outcome: "applied"` 和 `group_by_method: true` 查询已有应用。针对一个方法再用 `method_sha256`、`group_by_goal: true` 和 `include_evidence: true` 分页读取原目标和代表应用，沿 `change_ref` 核对实际变更。结合共同的创作意图、适用条件和不适用样本提出候选分组，请作者选择确切目标后继续。每条候选说明所用目标和作品，并保留原目标摘要及实际变更引用。

收到工作台的方法固化交接时，在当前精确授权下使用原作品、目标及 `methods` 中的方法摘要重读。用 `method_sha256s` 一次选入所有待核对方法，设置 `group_by_method: true` 和 `include_evidence: true`。逐一核对 `evidence_sha256` 和各作品的应用引用。任一摘要变化时请作者重新对照。工作台已复验的使用记录可从 `replays` 核对原方法、原预览与执行摘要，需要补验时按固定引用继续。比较各方法的适用条件、参数和验证结果，经作者选择后再打包或安装。缺少已留存的固定方法时，先回查原试算及授权范围内保存的源码和参数。

需要整理或升级留存方法再分发时，可在打包请求中提供 `replacement_method: {runtime, source}`。用 `usage_evidence.replay_refs` 固定所选原应用样例，优先选择不同作品和参数。核对各条 `matches_retained_result`、新方法摘要及入包源码。失败时沿回包指明的使用记录复核原结果，修正后重新试算。

跨作品比较时，用 `comparison_work_refs` 明确列出作者选择的附加作品，并逐部提供 `related_management_refs`。先核对返回的 `work_refs` 和按方法汇总的 `applied_work_count`，再沿原筛选读取每项 `use_ref` 和正式变更。重复试算和已应用的作品数分别向作者说明，供作者决定是否固定成常用方法。

作者要求把已保存的方法装到 Bot 时，调用 `hetu.work_changes.methods.skill_package`，使用来源作品、固定方法引用、技能名和可复用参数说明。审阅返回的 `skill_markdown` 和 `method_file`，包括脚本内的文本与参数示例。沿所选 Bot 的 `skills_list` 读取修订，用 `skills_put` 提交相同文件与包摘要，再核对安装回执和 `skills_list`。引擎实际加载在对应执行端回读。到另一作品执行时，保持包内方法摘要，重新固定作品和参数，先交付试算。

作者明确选择把已验证方法做成河图插件动作时，发现 `hetu.work_changes.methods.plugin_package`。用确定的方法引用、插件和动作身份、适用作品类型及参数 Schema 生成文件。从对照交接继续时，在 `usage_evidence` 带上同一批目标、来源之外的对照作品、所选方法的证据摘要和来源作品的正式应用 `use_ref`。应选应用凭据内所留存的方法引用。每部作品分别使用当前授权，证据变化后重新对照。通过原插件检查核对确切文件及包摘要，由作者决定安装。启用后在目标作品发现实际动作，提交该作品的固定基线及参数。核对原方法摘要和预览，再按原成组变更流程交作者审阅。

需要核对已登记跨作品关系时，从当前作品的 `hetu.work_links.list` 选择关系，将其身份放入 `selection.work_link_ids`。脚本通过 `state.work_links` 读取确切关系和两端固定作品修订。章句、场次和镜头映射随各领域证据核对。另一端材料沿关系详情的原授权读取。

## 素材与线索的固定作品

素材和线索列表使用精确授权的同一 `work_ref`。用 `assets.inspect` 检查内联字节或暂存引用。导入方案固定相同字节、摘要、名称、来源与权利声明，作者审核后沿原方案执行。未知结果回读原方案与原键。来源权利不明时保留 unknown 或 reference_only。

新素材和线索自动按显式WorkRef建立2.0记录，既有归属不能迁移，未归属旧记录也不能直接补写身份。线索的全部正文与素材引用核验同作品、真实修订及摘要；历史引用保持，不跟随最新版漂移。修改素材资料或权利、保存线索走固定管理方案；读取不授予修改或再分发权限。媒体签名及摘要通过不代表完整解码、播放或作者认可。

## 正文读取与已有任务接续

从获权的 `hetu.capabilities.get` 取得本次 WorkRef 及实际 Schema。`hetu.documents.list` 携带该 work_ref，使用 limit 和 next_cursor 分页，不把首屏当成完整目录；空结果与读取失败分别处理。章序以小说目录、集序以剧本项目为准，不按同名标题猜对应关系。

读取正文沿返回的 document_id 和明确 revision_id 调用 `hetu.documents.get`；历史先用 `hetu.documents.history` 分页取得。固定旧版用于比较，不能用新正文配旧坐标。同根其他剧本、未明确归属的旧稿和视频不因文件在同一目录而可读；精确视频授权不提供小说／剧本正文能力。

作者要求复制已保存章节或分集时，发现并使用`hetu.documents.duplicate`：固定当前WorkRef、原文document_id／revision_id／sha256和小说目录或剧本项目的expected修订／摘要。副本在原文之后，保留原卷或分集计划；返回新身份及copy_source_ref后回读正文和目录。沿统一执行模式处理本次写入；不以读出正文再调用create替代来源核验，不复制批注、任务或定稿，不用新操作键恢复结果未知的复制。

作者要求把完整段落移至同作品另一篇文稿时，发现并使用`hetu.documents.move_range`：固定两端document_id／revision_id／sha256、当前WorkRef、来源UTF-8完整行范围及精确quote。Core一次事务移除来源并追加目标，回读两端新修订和move_ref；不分别调用两次save。需要撤销时用`hetu.documents.restore_move`及原move_ref，两端任一有后续改动时保留当前内容并比较，不强行单端恢复。执行模式、固定方案和结果未知的原键恢复继续复用现有合同。需要新章节或新分集时使用`hetu.documents.move_to_new`，同时固定目录或项目expected、标题、来源完整行范围和原文引句；Core在同一事务内建立目标、更新目录、移除来源并登记恢复引用，不能先创建空文稿再分别保存。撤销新目标移动时恢复来源并从目录移除目标，目标文件与历史保留为归档状态。

`hetu.creative_tasks.list` 使用同一 work_ref，可按 target_document_id 与状态缩小范围；沿 task_locator 调用 `hetu_open_collaboration_task`，得到完整 task_ref 后再读取请求、工作稿和公开意见。任务列表只提供查找，不替作者授予任务操作权；未获任务授权时保留原引用并说明确切缺口，不换整根权限、不重建同义任务。游标过期重新查询；撤权和重新授权后不沿用旧引用或旧游标。

## 固定依据与关联历史

关联使用完整 WorkRef；`hetu.work_links.get` 携带当前作品、link_id，查看旧关系另传 revision。回读 link、sha256 和 current_link_ref，先分清正在查看的历史与当前关系。`related_status=requires_authorization` 时不能读取另一端；unavailable 表示读取失败，不能解释为没有新版或没有关联。

分别收到两端的精确授权后，按稳定入口 Schema 使用 `related_management_ref`。读取详情时传所查关系的另一端授权。建立或更新跨工作区关联时，用目标授权准备固定方案，并在准备请求上带来源授权。核对来源资料修订、目标当前修订与关系摘要，展示方案后执行作者的决定。错误对象、撤权及再授权后的旧引用都需要重新核对。

从来源反查另一工作区时，用来源授权作为主授权，在 `work_links.list` 上附带已选目标的精确授权。列表从目标作品的关系修订派生。用同一对授权及确切关联 ID 继续看详情。

已获得多部作品授权但手里没有下游作品 ID 时，在 `work_links.list` 使用来源作品授权和 `related_management_refs`。读完分页，查看 `checked_target_work_refs` 和实际关系。选择原著的改编关系，再以相应剧本为来源核对视频制作关系。用找到的关系 ID 继续固定影响路径。

`hetu.work_links.update_source` 固定当前 link_ref、同一来源的所选 WorkRevisionRef 和目标当前 WorkRevisionRef，经方案审阅后才推进关系。要关联另一作品须新建关系。可信目标工作台可离线查看固定作品资料，`snapshot` 表示当前性未知。名称、简介和目录记录由作品资料覆盖，章节、设定、素材和媒体各自固定。

改编原句用 `passage_mappings` 固定真实章节修订与 UTF-8 选区，并复用 `documents.scene_index` 给出的剧本文稿修订及完整场次区间。准备方案后比较确切映射再执行。更新时省略此字段可沿用已有依据，空数组解除本版映射。核对跨工作区影响时，从原著固定选区起步，以原著授权为主，并在 `related_management_refs` 提供已选改编作品的授权。

改编关系可用 `canon_mappings` 直接登记原著人物或地点。每项填写确切 `entity_ref` 和 `documents.scene_index` 返回的场次文稿修订与完整范围。查找影响时使用 `canon_entity_ref` 与 `canon_source=registered_scene`，并携带各终点的精确授权。作者核对已登记场次及旧版提示后再决定是否调整映射。

从小说选区、资料用法、设定实体或视频区间发现可能关联的场次时，在 `scene_candidates` 中固定候选剧本、`documents.scene_index` 的文稿修订和完整场次范围，并说明判断理由。按需要携带已登记的改编或制作关系供作者对照。只审阅视频区间和候选时，`media_origin` 可省略 `production_link_id`。需要正式登记时，沿改编或制作关系用例准备固定依据供作者决定。

`hetu.work_links.set_archived` 由使用依据的目标作品准备方案：archived=true 解除，false 恢复。两种操作均保留旧关系修订、正文、任务和交付。恢复前核对已有有效关联，不能为绕过重复限制换键重建。旧关系可按 revision 继续回读；筛选已解除关系不会替作者恢复它。

单对象授权可读取本对象的关系元数据、准备解除或恢复；更新同根另一端的来源版本仍需要相应读取范围。缺跨根必要快照或精确双端授权能力时据实说明，不提交自报来源、任意 file_path 或整根授权代替合同。

## 本机设置与套件

读取 `hetu.local_settings.get` 得到白名单偏好、套件目录和实际受管安装客户端；设置某部作品的套件时携带确切 work_ref。准备 preferences 或 agent_suite 方案，在当前对话展示确切差异，作者决定后用 `local_settings.record_decision` 登记；execute 只执行这次固定内容。其他客户端可保存明确选择，受管安装以实际能力为准。

设置方案绑定本机偏好域、客户端、原值、套件指纹与期限。冲突时保留作者新设置，恢复只接续原意图，不把第三种值覆盖成旧计划。供应商密钥和私密模型配置由本机安全设置处理，不索取、不回读、不放进提示词。

Electron 的本机设置由独立 Rust Owner 持有，稳定 CLI/MCP 无需窗口。交接中如有 local_settings_directory，沿同一可信启动目录连接，不把它作为业务请求字段；不要改用旧原生偏好或直接写设置文件。批准本身不执行；执行保持 operation_id、sha256 和原 operation_key，结果未知先 get_operation。安装状态 registered、files_installed 和当前 Agent 会话加载分开核对。安装器精确检查所选 Codex 市场，不因无关市场损坏而要求修其他配置；只读预检失败保持 approved，可沿原方案继续。已进入 executing 时只读核对官方登记及原固定缓存，即使当前随包已升级也不重复安装；历史无阶段证据的未知操作同样保留，不换键重试。未开始执行的方案遇到套件包、安装目标或偏好基线变化时重新准备，不扩大安装范围。

## 会话固定方案与边界

`hetu.agent_operations.catalog` 返回可准备领域动作及完整输入Schema。prepare只固定结果；在对话展示预览和差异后，依据用户的真实指令用record_decision固定proposal_id、proposal_sha256、expected_state_revision、decision、authorization_note和原键，再execute。任何工具成功、模型建议或用户对目标的泛化认可都不等于用户已认可尚未看到的定稿。既有明确授权足够时继续，不重复要求回桌面决定。

插件生命周期按 `hetu.plugins.*` 检查安装状态、包清单和代码执行能力，固定包摘要和基线，执行真实安装选择，再回读原操作。依赖解析、停用和卸载使用同一宿主；升级撤销旧包授权，专业成果和历史保留。`plugin_access.authorize`另行固定作品、包、权限与Schema；权限撤销或管理授权修订变化后不复活旧连接。

河图插件安装在河图，不为每包安装Codex插件或添加MCP连接。当前对话沿稳定入口先 `hetu.plugins.inspect`，获权后调用 `hetu.plugin_access.capabilities` 读取实时Schema与capabilities_sha256，再以 `hetu.plugin_access.invoke` 携带同一WorkRef、management_ref、grant_id、包及能力摘要执行声明动作，参数放在arguments。安装后、相关任务开始及旧调用失败时重新发现；停用、升级或撤权后旧引用拒绝，启用不复活旧授权。插件自己维护功能清单；宿主地图仅导航发现入口。未知写入通过该插件的获权operations.get回读原键，不换键重做。

专业数据迁移先由插件准备固定方案，展示旧内容、目标Schema和完整新内容。用户决定后通过原客户端的 `hetu.plugin_access.record_migration_decision` 登记确切 grant_id、migration_id 和 plan_sha256，再由原插件执行；登记不迁移，未知结果沿原迁移及操作键回读。普通对象保存不能跨Schema版本，父管理授权撤销后旧插件访问失效，宿主仍可清理停用。

模型设置按 `hetu.model_settings.inspect/update/get_operation` 操作；update固定settings_sha256和真实用户选择，密钥仅通过私密输入进入本机凭据文件，普通回读、审计和作品不保存密钥原文。模型登录仍使用实际公开连接流程；渠道设置不授予生成费用。
