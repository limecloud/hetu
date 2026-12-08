# 故事时间线功能清单

| 功能 | 入口 | 数据 |
| --- | --- | --- |
| 阅读、添加并保存故事事件，按原键恢复 | 视图 main | timeline |
| 保存、历史、检索及导出 | 当前授权的共享专业数据动作 | 本插件、本作品的固定修订 |
| 成组修改与撤销 | `objects.save` 的 `prepare_work_change` | 已有时间线的完整内容及固定修订、候选和正式变更引用 |

机器合同见本包 `plugin.json`。通过 `hetu.plugins.capabilities` 和 `hetu.plugins.invoke` 发现并调用实际安装版本的数据动作。原保存结果经 `hetu.extensions.operations.get` 查询，随后可按固定修订读取。目录暂时不可用时，视图可继续查询原保存结果。

变更功能时同步更新本文件和包清单。运行验证由本插件维护，宿主清单只提供发现入口。
