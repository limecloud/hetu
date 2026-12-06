use super::{JSON_LIMIT, ModelService, text};
use crate::{Error, Result, domain::ensure};
use serde_json::Value;
use std::{io::Read, time::Duration};

impl ModelService {
    pub(crate) fn read_skill_share(&self, url: &url::Url, endpoint: &str) -> Result<Value> {
        let origin = {
            let _lock = self.store.read_lock()?;
            text(&self.settings()?, "origin")?.to_owned()
        };
        ensure(url.origin().ascii_serialization() == origin, "invalid_input", "请使用当前河图服务的技能分享链接。")?;
        let response = Self::site_response("GET", endpoint, None, None, &origin, Duration::from_secs(15))?;
        match response.status().as_u16() {
            200 => {},
            404 => return Err(Error::new("not_found", "技能分享已停止或链接无效。")),
            409 => return Err(Error::new("revision_conflict", "技能分享版本已变化，请重新查看。")),
            _ => return Err(Error::new("hetu.site_unavailable", "暂时无法读取技能分享。")),
        }
        let mut bytes = Vec::new();
        response.take(JSON_LIMIT + 1).read_to_end(&mut bytes)?;
        ensure(bytes.len() as u64 <= JSON_LIMIT, "hetu.budget_exceeded", "技能分享回执超过容量。")?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub(crate) fn read_bot_share(&self, link: &url::Url, share_id: &str, version: Option<&str>) -> Result<Value> {
        let origin = {
            let _lock = self.store.read_lock()?;
            text(&self.settings()?, "origin")?.to_owned()
        };
        ensure(link.origin().ascii_serialization() == origin, "invalid_input", "请使用当前河图服务的分享链接。")?;
        let version_query = version.map_or(String::new(), |value| format!("?version={value}"));
        let response = Self::site_response("GET", &format!("/bot-shares/{share_id}{version_query}"),
            None, None, &origin, Duration::from_secs(15))?;
        match response.status().as_u16() {
            200 => {},
            404 => return Err(Error::new("not_found", "分享链接已停止或无法找到。")),
            409 => return Err(Error::new("revision_conflict", "分享链接已更新，请重新查看。")),
            _ => return Err(Error::new("hetu.site_unavailable", "暂时无法读取分享链接。")),
        }
        const RESPONSE_LIMIT: u64 = 768 * 1024;
        let mut bytes = Vec::new();
        response.take(RESPONSE_LIMIT + 1).read_to_end(&mut bytes)?;
        ensure(bytes.len() as u64 <= RESPONSE_LIMIT, "hetu.budget_exceeded", "分享内容超过读取预算。")?;
        Ok(serde_json::from_slice(&bytes)?)
    }

    pub(crate) fn bot_access_identity(&self) -> Result<Value> {
        let _lock = self.store.read_lock()?;
        Self::settings_identity(&self.settings()?)
    }

    pub(crate) fn bot_access_api(
        &self,
        expected: &Value,
        method: &str,
        path: &str,
        input: Option<&Value>,
    ) -> Result<Value> {
        let settings = {
            let _lock = self.store.read_lock()?;
            self.settings()?
        };
        ensure(Self::settings_identity(&settings)? == *expected, "forbidden", "原河图账号已切换。")?;
        let response = Self::site_response(method, path, input, settings["token"].as_str(),
            text(&settings, "origin")?, Duration::from_secs(15))?;
        let status = response.status().as_u16();
        let mut bytes = Vec::new();
        response.take(JSON_LIMIT + 1).read_to_end(&mut bytes)?;
        ensure(bytes.len() as u64 <= JSON_LIMIT, "hetu.budget_exceeded", "Bot 访问回执超过预算。")?;
        let data: Value = serde_json::from_slice(&bytes)
            .map_err(|_| Error::new("hetu.site_unavailable", "河图服务没有返回可核对的 Bot 访问回执。"))?;
        ensure(self.bot_access_identity()? == *expected, "forbidden", "读取期间河图账号已切换。")?;
        if !(200..300).contains(&status) {
            let (code, message) = match (status, data["error"]["code"].as_str()) {
                (401, _) => ("hetu.model_connection_required", "请重新连接河图账号。"),
                (_, Some("skill_share_missing")) => ("not_found", "找不到这次技能分享。"),
                (_, Some("skill_share_name_taken")) => ("conflict", "该技能包名称已被其他账号使用。"),
                (_, Some("skill_share_version_changed")) => ("revision_conflict", "技能分享链接已更新，请重新查看。"),
                (_, Some("skill_share_operation_conflict" | "skill_share_digest_mismatch")) => ("operation_conflict", "技能分享与已固定的字节或操作不一致。"),
                (_, Some("skill_share_upload_expired")) => ("expired", "这次技能分享上传已过期。"),
                (_, Some("skill_share_upload_closed" | "skill_share_incomplete")) => ("hetu.site_unavailable", "技能分享尚待核对，请查询原上传。"),
                (_, Some("invalid_skill_share")) => ("invalid_input", "技能分享输入无效。"),
                (404, Some("route_not_found")) if path.starts_with("/skill-packages") => ("unsupported_capability", "当前河图服务尚未启用技能分享。"),
                (_, Some("share_operation_conflict" | "share_digest_mismatch")) => ("operation_conflict", "分享内容与原操作不一致。"),
                (_, Some("share_version_changed")) => ("revision_conflict", "原分享链接的版本已变化，请重新核对。"),
                (_, Some("invalid_share_content" | "invalid_input")) if path.ends_with("/share") => ("invalid_input", "分享内容不符合发布格式。"),
                (_, Some("input_too_large")) if path.ends_with("/share") => ("hetu.budget_exceeded", "分享内容超过发布预算。"),
                (_, Some("slack_delivery_unavailable")) => ("not_found", "原 Slack 投递已失效或不可领取。"),
                (_, Some("slack_reply_conflict")) => ("operation_conflict", "原 Slack 投递已经保存了另一份答复。"),
                (403, _) => ("forbidden", "当前设备没有管理此 Bot 访问的权限。"),
                (_, Some("slack_workspace_not_configured")) => ("not_found", "此 Bot 的 Slack 工作区配置已变化，请刷新。"),
                (_, Some("slack_workspace_required")) => ("invalid_input", "请选择要连接的 Slack 工作区。"),
                (_, Some("slack_install_in_progress")) => ("operation_conflict", "此 Slack 工作区正在连接，请回到原授权页或刷新。"),
                (_, Some("slack_connection_changed")) => ("revision_conflict", "原 Slack 连接已变化，请刷新。"),
                (_, Some("slack_setup_conflict")) => ("operation_conflict", "Slack 配置令牌已用于其他操作，请沿原配置核对。"),
                (_, Some("slack_setup_token_required")) => ("invalid_input", "尚未找到原 Slack 配置，请提供新的配置刷新令牌。"),
                (_, Some("linear_unconfigured")) => ("hetu.bot_access_unavailable", "当前河图服务未启用 Linear。"),
                (_, Some("github_unconfigured")) => ("hetu.bot_access_unavailable", "当前河图服务未启用 GitHub。"),
                (_, Some("github_delivery_unavailable")) => ("not_found", "原 GitHub 投递已失效或不可领取。"),
                (_, Some("github_reply_conflict")) => ("operation_conflict", "原 GitHub 投递已有不同的答复。"),
                (_, Some("github_operation_conflict")) => ("operation_conflict", "原 GitHub 授权属于其他连接。"),
                (_, Some("github_identity_changed")) => ("revision_conflict", "原 GitHub 授权已变化，请刷新。"),
                (_, Some("github_policy_changed")) => ("revision_conflict", "GitHub Bot 设置已变化，请刷新。"),
                (_, Some("github_reserved_handle")) => ("invalid_input", "这个提及名称由河图分配，请选择其他名称。"),
                (_, Some("github_default_changed")) => ("revision_conflict", "GitHub 默认 Bot 或账号关联已变化，请刷新。"),
                (_, Some("github_member_changed")) => ("revision_conflict", "GitHub 成员或安装授权已变化，请刷新。"),
                (_, Some("github_user_unavailable")) => ("hetu.site_unavailable", "暂时无法核对 GitHub 用户名，请重试。"),
                (_, Some("github_host_bound")) => ("revision_conflict", "这个 GitHub Bot 已绑定其他执行设备。"),
                (_, Some("github_installation_unavailable")) => ("revision_conflict", "GitHub App 安装当前不可用，请核对安装。"),
                (_, Some("linear_delivery_unavailable")) => ("not_found", "原 Linear 投递已失效或不可领取。"),
                (_, Some("linear_host_bound")) => ("revision_conflict", "此 Linear 工作区的 Bot 已绑定其他执行设备。"),
                (_, Some("linear_workspace_unlinked")) => ("revision_conflict", "请先关联此 Linear 工作区。"),
                (_, Some("linear_operation_conflict")) => ("operation_conflict", "原 Linear 授权属于其他连接。"),
                (_, Some("linear_policy_changed")) => ("revision_conflict", "Linear 工作区设置已变化，请刷新。"),
                (_, Some("linear_handle_taken")) => ("revision_conflict", "此工作区已有 Bot 使用该 Linear 提及名称。"),
                (_, Some("linear_app_not_installed")) => ("revision_conflict", "请先在此工作区安装 Linear 应用。"),
                (_, Some("linear_bot_not_enabled")) => ("revision_conflict", "请先为此 Bot 启用该 Linear 工作区。"),
                (_, Some("linear_member_unavailable")) => ("revision_conflict", "该成员当前无法访问此 Linear 工作区。"),
                (_, Some("linear_installation_expired" | "linear_installation_unavailable")) =>
                    ("hetu.linear_reauthorization_required", "请让管理员重新授权该工作区的 Linear 应用。"),
                (404, Some("route_not_found")) => ("hetu.bot_access_unavailable", "当前河图服务未启用 Bot 访问。"),
                (404, _) => ("not_found", "找不到原访问申请。"),
                (409, Some("access_request_already_decided")) => ("operation_conflict", "原访问申请已有其他决定。"),
                (409, _) => ("revision_conflict", "原访问申请已失效，请重新读取。"),
                (_, Some("slack_unconfigured")) => ("hetu.slack_unconfigured", "当前河图服务尚未配置 Slack。"),
                _ => ("hetu.site_unavailable", "河图服务未返回确定结果，请沿原访问申请查询。"),
            };
            return Err(Error::new(code, message));
        }
        Ok(data)
    }
}
