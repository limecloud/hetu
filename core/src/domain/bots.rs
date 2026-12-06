//! Bot配置只固定角色与外部执行选择，不持有作品权限或提供方凭据。
use super::{Error, Result, digest, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Execution {
    pub provider_id: String,
    pub surface: String,
    pub model_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "present")]
    pub service_tier: Option<Option<String>>,
}

// 缺省沿原生默认，显式null固定标准速度；两者不能在恢复时合并。
fn present<'de, D: serde::Deserializer<'de>, T: Deserialize<'de>>(value: D) -> std::result::Result<Option<T>, D::Error> {
    T::deserialize(value).map(Some)
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MemoryUpkeep {
    pub enabled:bool,
    pub every:String,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub since_ms:Option<u64>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LookAround {
    pub enabled: bool,
    pub every: String,
    pub weekdays_only: bool,
    pub focus: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub since_ms: Option<u64>,
}
impl Default for LookAround {
    fn default() -> Self { Self { enabled:true,every:"every-4h".into(),weekdays_only:true,focus:String::new(),since_ms:None } }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Notifications {
    #[serde(default)]
    pub muted: bool,
    pub needs_permission: bool,
    pub task_complete: bool,
    pub could_not_finish: bool,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub name: String,
    pub purpose: String,
    pub execution: Execution,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub permission_mode: Option<String>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub memory_upkeep:Option<MemoryUpkeep>,
    #[serde(default,skip_serializing_if="Option::is_none")]
    pub look_around:Option<LookAround>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub notifications: Option<Notifications>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Bot {
    pub bot_id: String,
    pub revision: u64,
    pub status: String,
    pub work_ref: Value,
    pub config: Config,
}

impl Config {
    pub fn parse(value: Value) -> Result<Self> {
        let config: Self = serde_json::from_value(value)?;
        for (text, max, multiline) in [
            (&config.name, 100, false),
            (&config.purpose, 8000, true),
            (&config.execution.provider_id, 80, false),
            (&config.execution.model_id, 255, false),
        ].into_iter()
            .chain(config.execution.reasoning_effort.as_ref().map(|text| (text, 80, false)))
            .chain(config.execution.service_tier.as_ref().and_then(Option::as_ref).map(|text| (text, 80, false))) {
            ensure(
                !text.trim().is_empty()
                    && text.chars().count() <= max
                    && !text.chars().any(|character| {
                        character.is_control() && !(multiline && matches!(character, '\n' | '\r' | '\t'))
                    }),
                "invalid_input",
                "Bot配置为空、超出预算或包含控制字符。",
            )?;
        }
        ensure(
            matches!(config.execution.surface.as_str(), "gui" | "tui"),
            "invalid_input",
            "Bot会话表面无效。",
        )?;
        ensure(config.permission_mode.as_ref().is_none_or(|mode| {
            let profiles: Value = serde_json::from_str(include_str!("../../../contracts/agent-permissions.json")).expect("agent permission profiles");
            profiles.as_object().unwrap().values().any(|profile| profile.get(mode).is_some())
        }), "invalid_input", "Bot权限模式无效。")?;
        ensure(config.memory_upkeep.as_ref().is_none_or(|setting|matches!(setting.every.as_str(),"night"|"week")&&setting.since_ms.is_none_or(|time|time>0&&time<=9007199254740991)),"invalid_input","记忆计划频率或启用时间无效。")?;
        ensure(config.look_around.as_ref().is_none_or(|setting|
            matches!(setting.every.as_str(),"every-4h"|"every-2h"|"twice-daily"|"mornings")
            && setting.focus.chars().count()<=500
            && !setting.focus.chars().any(|c|c.is_control()&&!matches!(c,'\n'|'\r'|'\t'))
            && setting.since_ms.is_none_or(|time|time>0&&time<=9007199254740991)),"invalid_input","巡视频率、重点或启用时间无效。")?;
        Ok(config)
    }
    /// 起点属于Core；频率更新不扩大启用前的资料范围。
    pub fn stamp_memory_upkeep(&mut self,previous:Option<&Self>,now_ms:u64){
        if let Some(setting)=&mut self.memory_upkeep{
            let old=previous.and_then(|config|config.memory_upkeep.as_ref());
            setting.since_ms=if setting.enabled{Some(old.filter(|old|old.enabled).and_then(|old|old.since_ms).unwrap_or(now_ms))}else{old.and_then(|old|old.since_ms)};
        }
    }
    pub fn look_setting(&self) -> LookAround { self.look_around.clone().unwrap_or_default() }
    pub fn stamp_look(&mut self,previous:Option<&Self>,now_ms:u64){
        if let Some(setting)=&mut self.look_around {
            let old=previous.map(Self::look_setting);
            setting.since_ms=if setting.enabled&&old.as_ref().is_some_and(|old|!old.enabled){Some(now_ms)}
                else {old.and_then(|old|old.since_ms)};
        }
    }
}
impl Bot {
    pub fn context(&self) -> Result<Value> {
        let mut value = json!({"bot_ref":self.reference()?,"name":self.config.name,"purpose":self.config.purpose});
        if let Some(mode) = &self.config.permission_mode { value["permission_mode"] = json!(mode); }
        Ok(value)
    }
    pub fn reference(&self) -> Result<Value> {
        Ok(
            json!({"bot_id":self.bot_id,"revision":self.revision,"sha256":digest(serde_json_canonicalizer::to_vec(self)?)}),
        )
    }
    pub fn validate(&self) -> Result<()> {
        super::checked_id(&self.bot_id, "bot")?;
        ensure(
            self.revision > 0 && matches!(self.status.as_str(), "active" | "paused" | "archived"),
            "hetu.integrity_failure",
            "Bot身份、修订或生命周期无效。",
        )?;
        Config::parse(serde_json::to_value(&self.config)?)?;
        ensure(self.config.memory_upkeep.as_ref().is_none_or(|setting|!setting.enabled||setting.since_ms.is_some()),"hetu.integrity_failure","已启用的记忆计划缺少Core固定起点。")?;
        Ok(())
    }
    pub fn transition(&mut self, method: &str) -> Result<()> {
        self.status = match (method, self.status.as_str()) {
            ("pause", "active") => "paused",
            ("resume", "paused") => "active",
            ("archive", "active" | "paused") => "archived",
            ("restore", "archived") => "paused",
            _ => {
                return Err(Error::new(
                    "revision_conflict",
                    "Bot当前生命周期不接受此转换。",
                ));
            }
        }
        .into();
        Ok(())
    }
    /// 默认配置用于新聊天；原聊天按固定快照接续，当前生命周期和作品范围仍须有效。
    pub fn check_session_continuation(&self, fixed: &Bot) -> Result<()> {
        ensure(
            self.status == "active"
                && fixed.status == "active"
                && self.bot_id == fixed.bot_id
                && self.work_ref == fixed.work_ref
                && self.revision >= fixed.revision,
            "revision_conflict",
            "Bot已停用、归档或原范围已变化；原会话仍可读取与停止。",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upkeep_legacy_is_off_and_only_reenabling_changes_the_core_start(){
        let old=json!({"name":"助手","purpose":"保留原稿","execution":{"provider_id":"codex","surface":"gui","model_id":"fixed"}});
        let mut previous=Config::parse(old.clone()).unwrap();previous.stamp_memory_upkeep(None,100);assert_eq!(serde_json::to_value(&previous).unwrap(),old);
        let mut enabled=Config::parse(json!({"name":"助手","purpose":"保留原稿","execution":{"provider_id":"codex","surface":"gui","model_id":"fixed"},"memory_upkeep":{"enabled":true,"every":"night"}})).unwrap();enabled.stamp_memory_upkeep(Some(&previous),101);assert_eq!(enabled.memory_upkeep.as_ref().unwrap().since_ms,Some(101));
        let mut weekly=enabled.clone();weekly.memory_upkeep.as_mut().unwrap().every="week".into();weekly.stamp_memory_upkeep(Some(&enabled),202);assert_eq!(weekly.memory_upkeep.as_ref().unwrap().since_ms,Some(101));
        let mut off=weekly.clone();off.memory_upkeep.as_mut().unwrap().enabled=false;off.stamp_memory_upkeep(Some(&weekly),303);
        let mut again=off.clone();again.memory_upkeep.as_mut().unwrap().enabled=true;again.stamp_memory_upkeep(Some(&off),404);assert_eq!(again.memory_upkeep.as_ref().unwrap().since_ms,Some(404));
        let mut invalid=old;invalid["memory_upkeep"]=json!({"enabled":true,"every":"hour"});assert!(Config::parse(invalid).is_err());
    }
    #[test]
    fn existing_chat_keeps_fixed_config_but_checks_current_lifecycle_scope_and_revision() {
        let fixed=Bot{bot_id:super::super::id("bot"),revision:2,status:"active".into(),work_ref:json!({"workspace_id":"workspace_00000000-0000-4000-8000-000000000001","kind":"novel","object_id":"book_00000000-0000-4000-8000-000000000001"}),config:Config::parse(json!({"name":"原身份","purpose":"保留原配置","permission_mode":"ask","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}})).unwrap()};
        let original=fixed.context().unwrap();
        let mut current=fixed.clone();current.revision=3;current.config=Config::parse(json!({"name":"新默认身份","purpose":"新默认角色","permission_mode":"full-access","execution":{"provider_id":"claude-code","surface":"gui","model_id":"new-model"}})).unwrap();
        current.check_session_continuation(&fixed).unwrap();assert_eq!(fixed.context().unwrap(),original);
        for status in ["paused","archived"] {let mut denied=current.clone();denied.status=status.into();assert!(denied.check_session_continuation(&fixed).is_err());}
        let mut other=current.clone();other.bot_id=super::super::id("bot");assert!(other.check_session_continuation(&fixed).is_err());
        let mut other=current.clone();other.work_ref["object_id"]=json!("book_00000000-0000-4000-8000-000000000002");assert!(other.check_session_continuation(&fixed).is_err());
        let mut rollback=current.clone();rollback.revision=1;assert!(rollback.check_session_continuation(&fixed).is_err());
        current.transition("pause").unwrap();assert!(current.check_session_continuation(&fixed).is_err());current.revision+=1;current.transition("resume").unwrap();current.check_session_continuation(&fixed).unwrap();
    }
    #[test]
    fn permission_selection_is_optional_bounded_and_does_not_rewrite_legacy_bytes() {
        let old=json!({"name":"助手","purpose":"保留原稿","execution":{"provider_id":"codex","surface":"gui","model_id":"fixed"}});
        assert_eq!(serde_json::to_value(Config::parse(old.clone()).unwrap()).unwrap(),old);
        for mode in ["ask","accept-edits","auto","full-access"] {
            let mut value=old.clone();value["permission_mode"]=json!(mode);
            assert_eq!(serde_json::to_value(Config::parse(value.clone()).unwrap()).unwrap(),value);
        }
        let mut inherit=old.clone();inherit["permission_mode"]=Value::Null;
        assert_eq!(serde_json::to_value(Config::parse(inherit).unwrap()).unwrap(),old);
        for value in [json!("never"),json!({"sandbox":"danger-full-access"}),json!(true),json!("")] {
            let mut invalid=old.clone();invalid["permission_mode"]=value;assert!(Config::parse(invalid).is_err());
        }
    }
    #[test]
    fn fixed_options_keep_explicit_standard_and_old_reference_bytes() {
        let original=json!({"name":"审阅助手","purpose":"保留原稿","execution":{"provider_id":"codex","surface":"gui","model_id":"gpt-6.1-sol"}});
        let parsed=Config::parse(original.clone()).unwrap();
        assert_eq!(serde_json_canonicalizer::to_vec(&parsed).unwrap(),serde_json_canonicalizer::to_vec(&original).unwrap());
        let mut selected=original.clone();selected["execution"]["reasoning_effort"]=json!("xhigh");selected["execution"]["service_tier"]=Value::Null;
        let parsed=Config::parse(selected.clone()).unwrap();assert_eq!(parsed.execution.service_tier,Some(None));assert_eq!(serde_json::to_value(parsed).unwrap(),selected);
        selected["execution"]["service_tier"]=json!("fast");assert_eq!(serde_json::to_value(Config::parse(selected.clone()).unwrap()).unwrap(),selected);
        for field in ["reasoning_effort","service_tier"] {
            for invalid in [json!(""),json!("x\n"),json!("x".repeat(81)),json!(true)] { let mut bad=original.clone();bad["execution"][field]=invalid;assert!(Config::parse(bad).is_err()); }
        }
        let mut bad=original;bad["execution"]["reasoning_effort"]=Value::Null;assert!(Config::parse(bad).is_err());
    }
    #[test]
    fn config_rejects_credentials_and_restore_does_not_resume() {
        let mut config = json!({"name":"审阅助手","purpose":"核对固定章节\n保留作者意见","execution":{"provider_id":"codex","surface":"gui","model_id":"fixed-model"}});
        config["execution"]["api_key"] = json!("forbidden");
        assert!(Config::parse(config.clone()).is_err());
        config["execution"]
            .as_object_mut()
            .unwrap()
            .remove("api_key");
        let mut bot = Bot {
            bot_id: super::super::id("bot"),
            revision: 1,
            status: "active".into(),
            work_ref: Value::Null,
            config: Config::parse(config).unwrap(),
        };
        bot.transition("archive").unwrap();
        bot.transition("restore").unwrap();
        assert_eq!(bot.status, "paused");
        assert!(bot.transition("restore").is_err());
        bot.transition("resume").unwrap();
        assert_eq!(bot.status, "active");
    }
}
