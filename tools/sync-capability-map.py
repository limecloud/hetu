#!/usr/bin/env python3
"""由动作合同、MCP映射、权限路由和Skill源生成同一份人机能力地图。"""
import argparse
import hashlib
import json
import re
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
DOC = ROOT / "docs/40-机器能力地图与Review清单.md"
MAP = ROOT / "contracts/capability-map.json"
SKILL_MAP = ROOT / "tools/hetu-skills/base/references/capability-map.json"

ROUTES = {
    "sessions": ("外部会话与PTY", "hetu-setup"),
    "bots": ("固定助手与会话", "hetu-manage"),
    "computer": ("本机电脑操作", "hetu-manage"),
    "execution": ("统一执行模式与集中确认", "hetu-setup"),
    "capabilities": ("能力导航与Review", "hetu-setup"),
    "baseline": ("随包基础能力", "hetu-setup"),
    "blueprints": ("设定与规则", "hetu-outline"),
    "documents": ("章节、正文与定稿", "hetu-manage"),
    "work_changes": ("作品状态转换", "hetu-manage"),
    "drafts": ("参考稿与采纳", "hetu-draft"),
    "reviews": ("审核与返工", "hetu-revise"),
    "plot": ("剧情与一致性", "hetu-drama"),
    "validation": ("剧情与一致性", "hetu-drama"),
    "findings": ("剧情与一致性", "hetu-drama"),
    "reports": ("剧情与一致性", "hetu-drama"),
    "drama": ("剧本与改编", "hetu-drama"),
    "git": ("文稿版本与协作", "hetu-manage"),
    "assets": ("图片与素材", "hetu-artwork"),
    "cues": ("图片与素材", "hetu-artwork"),
    "image_tasks": ("图片与素材", "hetu-artwork"),
    "novels": ("小说资料与目录", "hetu-book-profile"),
    "creation_projects": ("新建与创作库接纳", "hetu-book-create"),
    "creative_tasks": ("创作任务与接续", "hetu-setup"),
    "collaboration": ("连接与精确授权", "hetu-setup"),
    "working_copies": ("持续参考稿与反馈", "hetu-draft"),
    "task_feedback": ("持续参考稿与反馈", "hetu-revise"),
    "task_checkpoint": ("任务接续与交接", "hetu-setup"),
    "runtime": ("运行与方法诊断", "hetu-setup"),
    "task_context": ("按需上下文", "hetu-setup"),
    "models": ("模型计划与费用", "hetu-setup"),
    "model_tasks": ("模型计划与费用", "hetu-setup"),
    "model_settings": ("模型渠道设置", "hetu-manage"),
    "covers": ("封面", "hetu-cover"),
    "bundles": ("导出与交付", "hetu-manage"),
    "resources": ("资料与来源", "hetu-resources"),
    "resource_usages": ("资料与来源", "hetu-resources"),
    "local_settings": ("本机设置与套件安装", "hetu-manage"),
    "plugin_access": ("插件授权", "hetu-manage"),
    "plugins": ("插件安装与生命周期", "hetu-manage"),
    "plugin_results": ("保留专业成果读取", "hetu-manage"),
    "video": ("视频工程", "hetu-video"),
    "works": ("作品读取与关联", "hetu-manage"),
    "work_links": ("作品读取与关联", "hetu-manage"),
    "import_authorizations": ("整书导入与恢复", "hetu-import"),
    "agent_operations": ("共享固定方案", "hetu-manage"),
    "annotations": ("作者批注", "hetu-revise"),
    "outlines": ("大纲", "hetu-outline"),
    "interactions": ("局部选择", "hetu-setup"),
}

# 只登记已经存在的机器替代合同，宿主内部函数不直接变成Agent权限。
ALTERNATIVES = {
    "hetu.git.approve_snapshot": ["hetu.git.record_snapshot_decision"],
    "hetu.agent_operations.decide": ["hetu.agent_operations.record_decision"],
    "hetu.creative_tasks.inspect_inbox": ["hetu.creative_tasks.submit_result"],
    "hetu.model_tasks.approve": ["hetu.model_tasks.authorize_usage"],
    "hetu.covers.preview_prompt": ["hetu.image_tasks.preview_prompt"],
    "hetu.covers.create_request": ["hetu.image_tasks.prepare"],
    "hetu.covers.list_requests": ["hetu.creative_tasks.list"],
    "hetu.covers.list_candidates": ["hetu.creative_tasks.get", "hetu.assets.list"],
}
HOST_BOUNDARIES = {
    "hetu.work_changes.drafts.capture": "作者在文稿工作面选定一篇或多篇编辑稿，Agent 按固定引用试算。",
    "hetu.annotations.list": "作者私密批注；对外反馈使用hetu.task_feedback.list。",
    "hetu.annotations.save": "作者私密批注；Agent反馈使用hetu.task_feedback.save。",
    "hetu.creative_tasks.mark_copied": "宿主剪贴板状态；机器执行不要求复制提示词。",
    "hetu.collaboration.authorize": "初始任务授权由宿主核验；机器prepare创建的任务自动登记精确task_locator。",
    "hetu.collaboration.revoke": "任务访问撤销属于宿主授权控制；不能从任务内提升权限。",
    "hetu.collaboration.authorize_workspace": "已有作品初始授权由宿主核验；机器新建作品自动接纳精确授权。",
    "hetu.collaboration.workspace_access": "宿主查询初始授权状态；机器以inspect及精确management_ref发现。",
    "hetu.collaboration.revoke_management": "撤销父级管理授权属于宿主授权控制。",
    "hetu.covers.inspect_file": "作者文件选择入口；机器导入固定inline_source后使用hetu.assets.inspect。",
}
WORKFLOWS = [
    {"goal": "导入已有小说", "skill": "hetu-import", "entry": "hetu.import_authorizations.register",
     "path": ["发现能力及精确作品", "核对原稿、完整目录和摘要", "登记真实导入指令", "固定分批方案并执行", "逐篇回读及原键恢复"]},
    {"goal": "整理资料、目录、设定或执行作者取舍", "skill": "hetu-manage", "entry": "hetu.agent_operations.catalog",
     "path": ["读取对象及固定修订", "按领域Schema准备方案", "展示差异并记录真实决定", "原Agent执行", "回读领域结果"]},
    {"goal": "保留、复用及安装已验证的作品转换方法", "skill": "hetu-manage", "entry": "hetu.work_changes.methods.list",
     "path": ["在来源作品试算并按执行模式留存确切方法", "从方法目录取得固定引用", "按来源授权和固定方法引用在目标作品试算", "记录作者选择保留的试算、失败、未采用与正式变更", "审阅固定技能文件", "沿原Bot技能安装并核对包摘要"]},
    {"goal": "对照多部作品的方法记录并准备固化", "skill": "hetu-manage", "entry": "hetu.work_changes.methods.list_uses",
     "path": ["固定所选作品的读取范围", "按方法查应用并按原目标回读代表变更", "提出目标分组供作者选择", "核对去重计数和固定证据", "复验原试算", "交回适用条件、参数和验证项", "沿所选应用凭据打包并核验实际安装"]},
    {"goal": "起草、改稿或整理大纲", "skill": "hetu-setup", "entry": "hetu.creative_tasks.list",
     "path": ["恢复已有任务或准备确切新任务", "按任务类型选择写作Skill", "按需读取固定上下文", "提交参考成果", "阅读反馈并沿原任务继续"]},
    {"goal": "剧本复盘、全剧分集规划与场次创作", "skill": "hetu-drama", "entry": "hetu.drama.projects.get",
     "path": ["新作先独立筹备；已有作品读取确切项目、分集及固定正文", "区分作者稿、候选、旧大纲及原著阅读覆盖", "全剧→分集→场次；专业规划按实际插件能力保存", "固定Fountain任务起草、意见及同任务返工", "分集入口回读正文与来源；采纳后增量更新，完整范围单独验收"]},
    {"goal": "比较短剧跨集改动与镜头复用", "skill": "hetu-drama", "entry": "hetu.creative_tasks.preview_prompt",
     "path": ["用 drama_change_impact 固定起始分集、作者选段及获权来源", "沿原任务回读起始范围，核对制作映射、片段范围与缺项", "同一批次提交两份 Markdown 大纲候选", "回读确切批次、剧本当前性与所选方案", "沿已保存意见及获权范围准备返工，按原键恢复"]},
    {"goal": "短剧视频全季规划、制作与返工交付", "skill": "hetu-video", "entry": "hetu.video.projects.get",
     "path": ["独立筹备或恢复确切项目与原操作", "复盘剧本、已选素材、旧工程及实际观看覆盖", "全季→分集→分镜与资产；专业数据按实际插件合同保存", "按问题预演并固定代表性生成与预算，未知查原提供方任务", "剪辑音画→固定区间意见→局部返工→逐集成片与可恢复工程"]},
    {"goal": "设置偏好或安装所选Skills套件", "skill": "hetu-manage", "entry": "hetu.local_settings.get",
     "path": ["读取本机基线", "准备固定设置方案", "记录真实选择", "精确市场预检后执行；未知沿原键只读恢复", "分别核对安装和本会话加载状态"]},
    {"goal": "查看存储占用与清理缓存、已移除会话", "skill": "hetu-manage", "entry": "hetu.local_settings.inspect_storage",
     "path": ["读取分类与候选快照", "选择确切项目并准备storage_cleanup方案", "展示清单并登记真实清理决定", "原键执行并回读逐文件结果", "变化项保留，未知沿原方案恢复"]},
    {"goal": "配置模型渠道", "skill": "hetu-manage", "entry": "hetu.model_settings.inspect",
     "path": ["读取非敏感设置及摘要", "按真实指令提交固定设置", "凭据仅进入私密存储", "回读非敏感结果；生成与费用另行授权"]},
    {"goal": "安装、启停或卸载插件", "skill": "hetu-manage", "entry": "hetu.plugins.inspect",
     "path": ["核对包内容及摘要", "核对依赖和状态基线", "提交真实安装选择", "回读原操作", "启用后发现公开核心及插件能力"]},
    {"goal": "使用插件及接续数据迁移", "skill": "hetu-manage", "entry": "hetu.plugins.capabilities",
     "path": ["读取活动包与作品连接", "发现核心和专业动作Schema", "固定输入及原键执行", "迁移固定前后内容和CAS", "回读原操作及成果"]},
    {"goal": "发现并按需读取插件Skill", "skill": "hetu-setup", "entry": "hetu.plugins.inspect",
     "path": ["列出活动插件方法摘要", "按精确作品发现skills及resource_actions", "通过invoke的skills.read读取同包方法与引用", "按实际Schema执行并回读；停用或升级后重查"]},
    {"goal": "保存文稿版本", "skill": "hetu-manage", "entry": "hetu.git.status",
     "path": ["读取本作品HEAD", "准备固定文稿快照", "审阅完整差异及提交身份", "记录确切snapshot决定", "执行并沿原snapshot和键回读"]},
    {"goal": "导出文稿或交付包", "skill": "hetu-manage", "entry": "hetu.documents.preview_export",
     "path": ["读取确切修订及交付目标", "准备固定交付方案", "记录真实决定", "执行并核验文件和摘要"]},
]


def read(name):
    return (ROOT / name).read_text()


def rust_list(name, constant):
    source = read(name)
    section = source.split(constant + ": &[&str] = &[", 1)[1].split("];", 1)[0]
    return set(re.findall(r'"(hetu\.[\w.]+)"', section))


def build():
    actions = json.loads(read("contracts/actions.json"))["actions"]
    names = {action["name"] for action in actions}
    references = {a for values in ALTERNATIVES.values() for a in values} | {w["entry"] for w in WORKFLOWS}
    if missing := (references | set(ALTERNATIVES) | set(HOST_BOUNDARIES)) - names:
        raise ValueError(f"地图引用了不存在的动作：{sorted(missing)}")
    tools = json.loads(read("contracts/tools/catalog.json"))["tools"]
    proposals = rust_list("core/src/application/agent_operations.rs", "PROPOSABLE")
    management = set().union(*(rust_list("core/src/collaboration/authoring.rs", name)
                              for name in ["PROJECT_ACTIONS", "WORKSPACE_ACTIONS", "REVIEW_ACTIONS"]))
    tasks = rust_list("core/src/application/creative_tasks.rs", "TASK_ACTIONS")
    inputs = ["contracts/actions.json", "contracts/tools/catalog.json", "integrations/catalog.json",
              "core/src/execution.rs", "core/src/application/mod.rs", "core/src/local_settings.rs",
              "core/src/application/agent_operations.rs", "core/src/collaboration/authoring.rs",
              "core/src/application/creative_tasks.rs", "core/src/application/work_scope.rs",
              "contracts/schemas/media.schema.json", "core/src/application/asset_uploads.rs",
              "contracts/schemas/work-changes.schema.json", "core/src/application/work_changes.rs",
              "core/src/application/work_changes/group.rs",
              "core/src/application/document_passages.rs",
              "core/src/application/work_changes/transform.rs", "core/src/application/work_changes/methods.rs",
              "core/src/application/work_changes/history.rs", "core/src/application/work_changes/drafts.rs",
              "core/src/application/work_changes/impact.rs",
              "core/src/application/work_changes/episode_directory.rs",
              "core/src/application/work_changes/media_changes.rs", "contracts/schemas/video-review.schema.json",
              "core/src/application/extensions/work_change_candidates.rs",
              "core/src/application/work_changes/resource_changes.rs",
              "core/src/application/work_changes/resource_usages.rs", "contracts/schemas/resources.schema.json",
              "core/src/application/work_changes/novel_directory.rs", "core/src/application/work_links.rs",
              "core/src/application/resources.rs", "core/src/application/video_review.rs"]
    evidence_path = "docs/research/evidence/2026-11-16-agent-capabilities.json"
    evidence = json.loads(read(evidence_path)) if (ROOT / evidence_path).exists() else {}
    verified = evidence.get("verified_actions", {})
    installed = set(evidence.get("installed_actions", []))
    entries = []
    for action in actions:
        name = action["name"]
        module = name.split(".")[1]
        group, skill = ROUTES.get(module, ("接入与恢复", "hetu-setup"))
        upload = name.startswith("hetu.assets.upload_")
        if upload:
            skill = "hetu-manage"
        if ".preview_import" in name or ".import" in name:
            skill = "hetu-import"
        mapped = [t for t in tools if t["action"] == name]
        local = "collaboration" in action.get("scopes", [])
        routes = []
        if local:
            routes.append("client_local")
        if name in management:
            routes.append("exact_management_ref")
        if name in tasks and not action["author_only"]:
            routes.append("exact_task_ref")
        if name in proposals:
            routes.append("fixed_proposal")
        if not routes and not action["author_only"] and module != "work_changes":
            routes.append("workspace_agent")
        decision = "按任务或读取范围执行"
        recover = "hetu.operations.get"
        if name in proposals:
            decision = "准备固定方案 → 会话或桌面记录作者决定 → 执行"
        if module == "local_settings":
            decision = "独立本机固定方案；record_decision 后 execute"
            recover = "hetu.local_settings.get_operation"
        elif module == "model_settings":
            decision = "真实会话指令＋设置基线；凭据不回显"
            recover = "hetu.model_settings.get_operation"
        elif name in {"hetu.plugins.capabilities", "hetu.plugins.invoke"}:
            decision = "活动包与精确作品连接；无独立插件授权"
            recover = "领域recover_action及原操作键"
        elif module == "plugins":
            decision = "固定包摘要＋安装状态基线＋真实安装选择"
            recover = "hetu.plugins.get_operation"
        elif name == "hetu.git.record_snapshot_decision":
            decision = "固定 snapshot_id/SHA 和提交身份；登记不提交"
            recover = "hetu.git.get_snapshot"
        elif upload:
            decision = "同作品及原传输连接。confirm 先批准固定传输，再沿原引用继续"
            recover = "hetu.assets.upload_get 或 hetu.operations.get 原键"
        elif module == "import_authorizations":
            decision = "真实导入指令＋完整固定篇目范围"
            recover = "hetu.import_authorizations.get"
        elif module == "model_tasks":
            decision = "独立任务与费用授权；不能用通用方案代替"
            recover = "hetu.model_tasks.get"
        alternatives = ALTERNATIVES.get(name, [])
        boundary = HOST_BOUNDARIES.get(name)
        # 当前工作区执行策略可达旧作者动作；独立替代合同和宿主私密边界保持原分类。
        if (not routes or module == "work_changes" or upload) and not alternatives and not boundary and "workspace" in action.get("scopes", ["workspace"]):
            routes.append("workspace_execution")
            if not upload:
                decision = "当前工作区通过 execution.invoke；auto直接执行，confirm集中准备并确认；执行前发现实际领域Schema"
        exact_method_write = name in {"hetu.work_changes.methods.save", "hetu.work_changes.methods.record_use"} and "exact_management_ref" in routes
        if exact_method_write:
            decision = "来源作品精确授权。auto按留存指令直接执行，confirm准备固定方案后决定及执行。跨作品试算携带当前关联授权"
        if name == "hetu.work_changes.methods.preview":
            decision = "按来源方法固定引用和目标当前基线只读试算。稳定连接跨作品须分别带两个精确授权"
        if name == "hetu.work_changes.methods.list_uses":
            decision = "读取所选作品的使用记录。跨作品须为所有作品提供当前精确授权。按方法或目标分组可读取证据摘要和代表应用"
        if name in {"hetu.work_changes.state", "hetu.work_changes.calculate"}:
            decision = "当前固定基线只读。稳定连接须提供作品及所查关联终点的精确授权"
        if name == "hetu.documents.find_passages":
            decision = "按当前获权小说或剧本只读定位原稿。原稿修订变化时重新检索"
        if name == "hetu.work_changes.review_group":
            decision = "只读汇总所选作品的固定管理方案。稳定连接逐作品核对精确授权"
            recover = "hetu.agent_operations.get 原方案"
        if not routes:
            decision = "仅作者入口；机器路径缺口须逐项处理"
        if alternatives:
            decision = "机器使用独立合同：" + "、".join(alternatives)
        elif boundary:
            decision = boundary
        skill_path = f"tools/hetu-skills/base/skills/{skill}/SKILL.md"
        if not (ROOT / skill_path).is_file():
            raise ValueError(f"missing skill: {skill_path}")
        inputs.append(skill_path)
        entries.append({"action": name, "purpose": action["purpose"], "group": group,
                        "effect": action["effect"], "routes": routes,
                        **({"workspace_execution": {"action": "hetu.execution.invoke", "scope": "workspace", "input_template": {"workspace_path": "<当前工作区绝对路径>", "command": {"action": name, "contract_revision": action["contract_revision"], "input": {}}}, "command_input": "按本动作input_schema填写，不直接执行模板"}} if "workspace_execution" in routes else {}),
                        "cli": "hetu --client <client> call " + (name if exact_method_write or upload else "hetu.execution.invoke" if "workspace_execution" in routes else "hetu.agent_operations.prepare" if name in proposals else name) + " --input -",
                        "proposal_target": name if name in proposals else None,
                        "mcp": [{"name": t["name"], "profiles": t["profiles"]} for t in mapped] + ([{"name":"hetu_call_action","profiles":["stable"]}] if "workspace_execution" in routes or name in {"hetu.work_changes.review_group", "hetu.documents.find_passages"} else []),
                        "mcp_via_proposal": name in proposals,
                        "skill": skill, "skill_source": skill_path,
                        "input_schema": action.get("input_schema", {"$ref": action.get("input_schema_ref")}),
                        "decision": decision, "recover": recover,
                        "equivalent_machine_actions": alternatives, "host_boundary": boundary,
                        "installed_evidence": name in installed,
                        "verification": verified.get(name, []),
                        "status": "verified" if name in verified else "source_wired" if routes else "machine_alternative" if alternatives else "host_boundary" if boundary else "author_only_gap"})
    skills = []
    for name in json.loads(read("integrations/catalog.json"))["skills"]:
        source = f"tools/hetu-skills/base/skills/{name}/SKILL.md"
        content = read(source)
        inputs.append(source)
        description = re.search(r"^description: (.+)$", content, re.M).group(1).strip('"')
        skills.append({"name": name, "description": description, "source": source,
                       "actions": [a["action"] for a in entries if a["skill"] == name]})
    sources = {p: hashlib.sha256((ROOT / p).read_bytes()).hexdigest() for p in sorted(set(inputs))}
    result = {"schema_version": "1.0.0", "generated_by": "tools/sync-capability-map.py",
              "meaning": "source_wired仅表示源码合同和入口已连线；不证明安装、运行、跨平台或端到端通过。执行时先inspect实际能力。",
              "sources": sources, "verification_evidence": evidence_path if evidence else None,
              "skills": skills,
              "workflows": WORKFLOWS,
              "extension_runtime_discovery": "河图插件安装在河图；hetu.plugins.inspect → hetu.plugins.capabilities → hetu.plugins.invoke；活动Skill由同一目录发现并通过skills.read按需读取；启用后公开核心SDK，复用Agent作品连接，无独立插件grant；专业功能由插件维护。",
              "actions": entries}
    lines = ["# 机器能力地图与 Review 清单", "",
             "这份地图供产品逐项审阅，也供 AI 按目标定位 Skills、CLI 和 MCP。它由同一组源码合同生成，不依赖打开桌面。", "",
             "外部会话提供方按 [统一目录](../contracts/external-ai/providers.json) 发现。DeepSeek Harness 聊天使用 `dsh`，终端另需 `dsh-tui` 或 `dst`。DeepSeek Harness 和 Pi 的受管聊天支持原线程历史分页。Qoder CLI China 复用 ACP 与终端，MiniMax Code 使用 `mcode` 终端。实际安装与可用模式通过本机发现及握手核验。独立聊天回复支持数学公式排版，Claude 主轮重试显示原因和剩余等待时间。", "",
             "独立桌面负责引擎筛选、模型目录刷新和历史翻页。历史修订变化时重新读取，Claude 压缩分隔行仅供展示。引擎设置和机器会话读取共用上下文估算，窗口取主模型报告。独立桌面可预约当前 Claude 轮次空闲压缩一次，默认关闭。MCP App 继续使用宿主对话。", "",
             "- 产品原则：先按[01任务分流](01-产品需求PRD.md#14-可以跳过的路径)判断是否需要河图；临时讨论可直接完成，只读不建任务，需要接续时才保存。所有业务有机器路径，作者决定可在当前Agent会话完成。",
             "- 桌面Codex终端：现有窗口内单行会话栏与全高主区，左右栏独立折叠，终端最大化及系统全屏保留原线程并恢复布局；右侧正式作品目录复用文稿与资料读取。固定修订预览、标签菜单、阅读位置、搜索及拖入引用共用当前作品和会话，引用不自动发送。布局、剪贴板和原生PTY属于桌面宿主，业务仍经下列CLI/MCP动作；外部MCP App不获得本机终端控制。源码、实测与视觉对照状态分别见10、19、20和38。",
             "- 独立桌面聊天与终端共享文件定位。当前 Bot 的受管相对路径打开原资料，普通文件由作者选择同名文本只读预览。文件选择仅在桌面进行，正文不自动交给 Agent。",
             "- Codex 主会话的普通自由问题支持逐题附加已上传的文件与图片。普通聊天用 `respond`，Bot 用 `session_respond`，附件归属及原请求校验见[答复合同](30-应用API详细设计.md#工具审批)。",
             "- 原生终端页脚显示当前程序状态、命令状态和工作目录。普通会话和 Bot 复用原会话读取，Shell 分屏以源会话和输入代次取得当前本机目录。参见[会话宿主](39-Electron与插件优先重构架构.md#43-agent-会话宿主)。",
             "- 独立桌面从本机终端设置保存作者的快捷命令。右键按当前作品筛选，通过原窗格的输入权插入或执行。快捷命令设置经桌面私有入口保存。",
             "- 普通聊天与 Bot 聊天输入框的快捷命令沿各自标签栏的会话入口执行。普通会话可用快捷提示词启动新 Codex、Claude Code、OpenCode 或 Pi 终端，原生能力由会话宿主核验。Bot 提示词通过固定引擎打开具名旁支，Shell 命令打开同作品的普通终端。",
             "- 独立桌面重开工作区后恢复原窗格中的文稿、作品资料和 Bot 资料标签。引用按原作品或 Bot 回读，未保存文稿沿本机恢复稿继续编辑。参见[会话交互](10-原生客户端与交互设计.md#gui-消息过程与成果)。",
             "- 执行前发现：`hetu --client codex collaboration inspect`，按返回的真实 Schema、精确 `management_ref` 或 `task_ref` 操作。",
             "- 受管 Codex 聊天通过私有 Crew MCP 查询原派发待审、提交单次审批和读取回报与理由。当前聊天及原生调用身份由受管宿主核验。参见[会话宿主](39-Electron与插件优先重构架构.md#43-agent-会话宿主)。",
             "- 稳定 CLI／MCP 的 `hetu.sessions.request` 通过 `crew_messages` 分页或按消息键读取原收件聊天已保存的消息与送达回执，通过 `crew_acknowledge` 确认原消息。操作固定到原会话、线程、作品和当前代次。参见[应用 API](30-应用API详细设计.md)。",
             "- 无窗口 Crew 可用 `crew_launch` 新建专属执行会话，`worker_client: \"claude-code\"` 选择 Claude 终端。原派发使用 `crew_stop`、`crew_keep_open` 或 `crew_release`，通过 `crew_operation` 和 `crew_resource_status` 回读原回执，通过 `crew_terminal_archive` 读取已确认关闭的终端归档。参见[应用 API](30-应用API详细设计.md)。",
             "- 独立桌面 Crew 可在原协调窗格新建执行会话并派发，启动和回执均沿原操作键查询。参见[会话交互](10-原生客户端与交互设计.md#codex-会话工作面与设置)。",
             "- 普通 Codex 图形聊天和 Bot 的 `/usage` 回读当前会话的用量窗口。Bot 复用 `hetu.bots.request` 的 `session_account_usage`，按原作品、会话和输入代次定位。参见[应用 API](30-应用API详细设计.md)。",
             "- Gemini 与 OpenCode 的结构化 Crew 执行聊天由 `crew_view` 发现，可经 `crew_launch` 创建。原生轮次与执行方回报经 `crew_operation` 回读。参见[应用 API](30-应用API详细设计.md)。",
             "- 受管 Pi 终端的 `hetu.sessions.request` 沿原会话读取工作及待答状态。`interrupt` 向当前活动发送原生取消，`start` 以保存的 Pi 会话身份重接或恢复。独立桌面共用活动收件与通知偏好。参见[会话交互](10-原生客户端与交互设计.md#本机系统通知)。",
             "- 已关闭的 Claude 终端可用 `crew_reopen` 恢复原对话，并用 `crew_reopen_status` 沿原恢复键查询。参见[应用 API](30-应用API详细设计.md)。",
             "- Claude、Gemini 和 OpenCode 的 Crew 派发通过 `crew_note_send` 留言、提问或以 `for_question` 跟进同派发问题。`crew_view` 列出可用问题，`crew_note_status` 按原键查询。收件和回执由原问题派生 `question_summary`。Claude 可用 `interrupt: true` 尝试中断原终端轮次。收件会话复用 `crew_messages` 与 `crew_acknowledge`。参见[应用 API](30-应用API详细设计.md)。",
             "- 独立桌面的 Bot 设置经私有 `bot_access` 读取 GitHub 关联、发起本人授权并确认原身份。选定仓库沿原安装和核对修订分页。Bot 启用、安装设置、提及名称、本人默认与成员授权沿原宿主和操作键读取回执。参见[应用 API](30-应用API详细设计.md)。",
             "- 独立桌面的 Bot 分享按确切 Bot 与候选标识逐项读取。发布、更新和停止使用作者私有 `bot_share` 与固定链接版本，接收创建沿来源摘要和原操作键回读。参见[应用 API](30-应用API详细设计.md)。",
             "- 独立桌面的技能分享通过 `skill_share` 准备候选、发布固定归档、恢复原上传和查看接收版本。macOS、Linux 和 Windows 可向个人或项目共享目录安装，核对并选择已检测引擎的独立技能目录。已安装技能可按记录核对、更新或移除。参见[交互设计](10-原生客户端与交互设计.md)。",
             "- CLI 的 `--input` 文件和标准输入接受 UTF-8 或带 BOM 的 UTF-16LE/BE JSON 对象，原始输入和解码后的 UTF-8 各限 16 MiB。",
             "- 无窗口查询：CLI 使用 `hetu --client codex call hetu.capabilities.map --input -`；MCP 使用 `hetu_get_capability_map`，支持 group、action、skill 筛选与分页。",
             "- AI 完整索引：[contracts/capability-map.json](../contracts/capability-map.json)。其中包含输入 Schema、MCP profile、Skill 源文件和恢复动作。",
             "- 默认产品：小说、剧本及视频基础能力随应用提供，无需额外创作插件；`hetu.baseline.inspect`核对合同，装配、业务及创作品质分别验收。",
             "- 维护边界：本清单只维护宿主能力及插件发现入口；各插件自行维护功能清单和 manifest，AI按安装包继续发现，不在宿主重复登记插件功能。",
             "- 创作库登记：桌面与 MCP App 支持从条目菜单移除指定本机登记或清理缺失目录的登记。机器目录通过 `hetu.collaboration.library` 读取同一登记；移除由作者在工作台确认。",
             "- 改编依据：通过固定管理方案登记原著选区或人物、地点到确切场次，使用 `hetu.work_changes.baseline` 读取获权终点的固定影响。工作台从同一方案展开场次和媒体。参见[关联动作](30-应用API详细设计.md#261-对象来源与授权)。",
             "- 作品状态转换：从 `hetu.collaboration.inspect` 读取实际动作 Schema，沿 `method_resource` 读取随当前运行时交付的固定工作法。参见[作品状态转换接口](30-应用API详细设计.md#作品状态转换接口)。",
             "- 对照试算的审阅和回读复用 `hetu.agent_operations.prepare`、`hetu.agent_operations.get` 与 `hetu.work_changes.get`，按原报告和具体事件核对方案、明确决定和正式变更。参见[对照验收](19-测试策略与验收矩阵.md#作品状态转换验收)。",
             "- 正文选区试算：从阅读或编辑菜单交接，使用 `hetu.handoffs.get` 固定选区与文稿修订，沿 `work_changes.state` 和 `work_changes.transform` 读取并试算。参见[作品状态转换接口](30-应用API详细设计.md#作品状态转换接口)。",
             "- 文稿编排：文字格式、段落上下移动、选区块字母排序、复制块和分组复用同一原文、撤销及`hetu.documents.save`修订写入；桌面与MCP App共用命令，CLI／MCP读取固定修订后按执行模式提交同一写入，不另存界面专用正文。",
             "- 外部写作交接：桌面与MCP App提供写作、扩写润色、续写、章纲、审稿纠错及小说改编提示词预览；复用`hetu.handoffs.get`核验作品、文稿修订与选区。MCP App按能力向当前Agent发送或准备草稿，复制始终保留；Codex也可直接经`hetu_call_action`驱动固定任务。预览不执行Agent，发送受理不代表完成，结果未知不自动重发；实际写入仍经公开机器动作与原任务完成。",
             "- 宿主内容提及：`openai/mentions`连接`hetu_search_mentions`，属于只读App适配，不是新领域写入动作。稳定连接按已有精确作品范围投影名称，固定任务连接只列原任务来源；资源按原修订、摘要及当前权限回读。源码、协议、安装与真实宿主状态分别归27、19和38；不注册任意文件编辑器。",
             "- 插件公共服务：SDK提供受管项目适配、固定来源与原操作恢复；桌面提供固定素材预览、派生Blob媒体播放、Markdown／JSON／HTML固定对象分块导出，以及SRT／VTT／ASS／TXT／LRC派生文件保存。合同见[开放宿主SDK](plugin/27-开放宿主SDK与核心能力审计.md)，专业Schema仍由插件维护；定向机器调用仅核验本包与依赖闭包；已安装包始终核验实际字节摘要。",
             "- 插件选择：[官网插件中心](https://hetu.limeai.run/plugins/)展示来源、发行与包内功能清单；目录不代表本机安装状态，执行仍需重新发现。开发与上架见[插件23](plugin/23-插件发布与上架指南.md)。",
             "- 状态解释：**已验证**有专项证据；**源码已连线**需要运行验收；**机器替代入口**指向独立合同；**宿主边界**保留授权或私密性；**作者入口缺口**需继续处理。安装证据与功能验收分别记录。",
             "- 进度由 [38](38-创作工作台重构执行计划.md) 管理；验收要求见 [19](19-测试策略与验收矩阵.md)，构建和实测证据见 [20](20-实施路线与里程碑.md)。", "",
             "## AI 任务路由", "", "| 用户目标 | Skill | 起点 | 可回读流程 |", "| --- | --- | --- | --- |"]
    for workflow in WORKFLOWS:
        lines.append(f"| {workflow['goal']} | `{workflow['skill']}` | `{workflow['entry']}` | {' → '.join(workflow['path'])} |")
    lines += ["", "## 按领域定位", "", "| 功能领域 | Skill | 动作数 | 作者入口缺口 | 专项已验证 |", "| --- | --- | ---: | ---: | ---: |"]
    groups = {}
    for entry in entries:
        groups.setdefault(entry["group"], []).append(entry)
    for group, items in groups.items():
        group_skills = sorted({item["skill"] for item in items})
        lines.append(f"| {group} | {'、'.join(group_skills)} | {len(items)} | {sum(i['status']=='author_only_gap' for i in items)} | {sum(i['status']=='verified' for i in items)} |")
    lines += ["", "## AI 按需查询", "", "先按目标选择Skill，再窄查动作；只有准备执行时才读取输入Schema，避免每次加载全部动作。", "", "```bash",
              "hetu --client codex call hetu.capabilities.map --input - <<'JSON'",
              '{"skill":"hetu-import","limit":8}', "JSON", "```", "",
              "MCP 对应调用 `hetu_get_capability_map`，参数同上。具体动作查询可传 `action` 和 `include_schema: true`，分页沿返回的 `next_offset`。地图不授予作品权限，执行仍使用实际能力发现返回的精确引用。", "",
              "## Skills 方法入口", "", "| Skill | 适用目标 | 源文件 |", "| --- | --- | --- |"]
    for skill in skills:
        lines.append(f"| `{skill['name']}` | {skill['description']} | [SKILL.md](../{skill['source']}) |")
    lines += ["", "## Review 方法", "",
              "每个领域逐项检查：目标是否可从当前对话开始；实际能力是否可发现；作者是否需要重复填表或进入桌面；决定是否固定结果与版本；执行是否仍为 Agent；成功是否可回读；未知结果是否可沿原键恢复；越权、撤权、冲突是否拒绝。", "",
              "表中 MCP 的“固定方案”表示该领域动作通过共享 prepare／record_decision／execute 工具执行，并非直接暴露作者函数。`workspace` profile 不能等同于稳定连接，也不能等同于获权作品。Skills 是方法层，不凭文件存在获得执行权限。", "",
              "标记`workspace_execution`的旧作者动作经`hetu.execution.invoke`进入当前明确工作区；CLI与稳定MCP使用地图中的包装输入，不能把原领域输入直接交给稳定连接。该路由只证明workspace范围连线，不推导creation_project范围、安装或完整业务已验收；执行模式、真实Agent身份和领域来源核验继续保留。", "",
              "纯视图状态（窗口尺寸、滚动位置、浏览器布局）不作为创作领域业务接口。私密批注和凭据不能因机器可操作而成为普通读取内容。仅作者入口行表示实现缺口或受限旧入口，不能由 Agent 自设作者身份绕过。", "",
              "## 完整动作清单", ""]
    states = {"verified": "已验证", "source_wired": "源码已连线", "machine_alternative": "机器替代入口", "host_boundary": "宿主边界", "author_only_gap": "作者入口缺口"}
    for group, items in groups.items():
        lines += [f"### {group}", "", "| 功能／CLI 动作 | MCP 入口 | Skill | 范围／决定 | 状态 |", "| --- | --- | --- | --- | --- |"]
        for item in items:
            mcp = "<br>".join(f"`{t['name']}` ({'/'.join(t['profiles'])})" for t in item['mcp'])
            if item['mcp_via_proposal']:
                mcp = (mcp + "<br>" if mcp else "") + "固定方案"
            installed_text = "；安装已发现" if item['installed_evidence'] else "；安装待核对"
            lines.append(f"| {item['purpose']}<br>`{item['action']}` | {mcp or '无直接工具映射'} | [{item['skill']}](../{item['skill_source']}) | {item['decision']} | {states[item['status']]}{installed_text} |")
        lines.append("")
    lines += ["## 插件发现入口", "",
              "河图插件安装在河图，不为每包安装Codex插件或新增MCP连接。先用 `hetu.plugins.inspect` 定位固定包及其自有功能清单；复用作品连接通过稳定 `hetu.plugins.capabilities/invoke` 发现和调用实时Schema。插件启用后经公开SDK复用核心领域服务；目录、固定来源、CAS与恢复由Core统一管理，无独立插件授权。同一连接按需重新查询，停用或升级后旧引用拒绝。插件自行维护视图、数据类型、动作与验证信息，宿主不汇总其业务功能。核心格式和热插拔用例见[插件合同](plugin/21-核心格式与动态能力发现.md)。", "",
              "插件界面以独立页面打开；`views[].navigation=integrated` 将返回与插件工具栏合并，默认使用宿主返回栏。`host(close_view,{})` 仅请求关闭当前视图，退出前等待恢复稿；应用菜单与 Alt+Left 提供宿主返回入口。该能力只管理界面，不增加机器业务权限，具体合同见[插件20](plugin/20-首期可执行合同与开发入口.md)。", "",
              "通用二进制导出由`host(save_artifact,...)`核验固定对象、字节预算、摘要与格式后保存到作者选择的文件；不增加Core业务动作或任意路径接口。机器业务从各插件发现固定渲染计划及同包脚本，正常操作无需GUI。具体合同与验收归[插件20](plugin/20-首期可执行合同与开发入口.md)，宿主不维护插件的三维专业清单。", ""]
    lines += ["", "## 维护与检查", "", "```bash", "python3 tools/sync-capability-map.py", "python3 tools/sync-capability-map.py --check", "```", "",
              "新增或修改领域动作、MCP 映射、权限路由或 Skill 时重新生成。功能测试通过后将确切动作与测试证据写入地图引用的 evidence 文件，再生成；生成器不会把合同声明自动算作验收通过。", ""]
    return json.dumps(result, ensure_ascii=False, indent=2) + "\n", "\n".join(lines)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    machine, document = build()
    source = json.loads(machine)
    skill_map = json.dumps({"schema_version":source["schema_version"], "meaning":source["meaning"],
        "discovery":"hetu.collaboration.inspect", "map_action":"hetu.capabilities.map",
        "mcp_map_tool":"hetu_get_capability_map",
        "query":{"filters":["group","action","skill"],"pagination":["offset","limit"],"include_schema":False},
        "workflows":source["workflows"],
        "skills":[{**{k:v for k,v in skill.items() if k != "source"},
                   "entry":"../skills/"+skill["name"]+"/SKILL.md"} for skill in source["skills"]],
        "extension_runtime_discovery":source["extension_runtime_discovery"],
        "restricted_actions":[{key:action[key] for key in ("action","status","decision","equivalent_machine_actions")}
                              for action in source["actions"] if action["status"] in ("author_only_gap","machine_alternative","host_boundary")]},ensure_ascii=False,indent=2)+"\n"
    for path, content in [(MAP, machine), (DOC, document), (SKILL_MAP,skill_map)]:
        if args.check:
            if not path.exists() or path.read_text() != content:
                raise SystemExit(f"能力地图过期：{path.relative_to(ROOT)}；运行 python3 tools/sync-capability-map.py")
        else:
            path.write_text(content)
    print("能力地图一致" if args.check else "已更新人机能力地图")


if __name__ == "__main__":
    main()
