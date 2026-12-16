//! The executor that runs workspace tools on this machine.

use std::{sync::Arc, time::Duration};

use anyhow::Result;
use devspace_executor::{Config, Executor};
use futures_util::future::BoxFuture;
use serde_json::Value;
use tokio_util::sync::CancellationToken;

use crate::{
    ExecutionTarget, TargetError, phone,
    role_config::absolute,
    settings::{Settings, positive, process_env, strings},
};

/// The local executor's configuration for `devspace serve`.
pub fn executor_config(settings: &Settings) -> Result<Config> {
    config_for(settings, &settings.machine)
}

/// The configuration of one local machine, with the settings that
/// `config.json` can hold beside it. The environment wins over the file.
pub(crate) fn config_for(settings: &Settings, machine: &Value) -> Result<Config> {
    let mut config = Config::from_machine(machine, &settings.secret_names)?;
    let file = &settings.file;
    let unset = |name: &str| process_env(name).is_none_or(|value| value.is_empty());

    config.skills_enabled = settings.skills_enabled;
    if unset("DEVSPACE_AUTOLOAD_SKILLS") {
        config.auto_load_skills = strings(&file["autoLoadSkills"], "autoLoadSkills")?;
    }
    if unset("DEVSPACE_SKILL_PATHS") && !file["skillPaths"].is_null() {
        config.skill_paths = strings(&file["skillPaths"], "skillPaths")?
            .iter()
            .map(|path| absolute(path))
            .collect::<Result<_>>()?;
        config
            .skill_paths
            .push(settings.sky_cua_root.join("skills"));
    }
    if let Some(path) = file["agentDir"]
        .as_str()
        .filter(|_| unset("DEVSPACE_AGENT_DIR"))
    {
        config.agent_dir = absolute(path)?;
    }
    if let Some(path) = file["globalInstructionsFile"]
        .as_str()
        .filter(|_| unset("DEVSPACE_GLOBAL_INSTRUCTIONS_FILE"))
    {
        config.global_instructions_file = absolute(path)?;
    }

    let seconds = |name: &str, key: &str, default: u64| {
        positive(&process_env, name, &file["maintenance"][key], default)
    };
    config.maintenance_interval_seconds = seconds(
        "DEVSPACE_MAINTENANCE_INTERVAL_SECONDS",
        "intervalSeconds",
        config.maintenance_interval_seconds,
    )?;
    for (name, key, value) in [
        (
            "DEVSPACE_CLOSED_SESSION_TTL_SECONDS",
            "closedSessionTtlSeconds",
            &mut config.closed_session_ttl_seconds,
        ),
        (
            "DEVSPACE_CHECKOUT_IDLE_TTL_SECONDS",
            "checkoutIdleTtlSeconds",
            &mut config.checkout_idle_ttl_seconds,
        ),
        (
            "DEVSPACE_ISOLATED_IDLE_TTL_SECONDS",
            "isolatedIdleTtlSeconds",
            &mut config.isolated_idle_ttl_seconds,
        ),
    ] {
        *value = seconds(name, key, (*value).try_into()?)?.try_into()?;
    }

    Ok(config)
}

impl ExecutionTarget for Executor {
    fn execute<'a>(
        &'a self,
        tool: &'a str,
        args: Value,
        request_id: &'a str,
        cancel: &'a CancellationToken,
    ) -> BoxFuture<'a, Result<Value, TargetError>> {
        Box::pin(async move {
            let result = Executor::execute(self, tool, args, request_id, cancel.clone()).await;
            result.map_err(|error| {
                if cancel.is_cancelled() {
                    TargetError::Cancelled
                } else {
                    TargetError::Failed(error.to_string())
                }
            })
        })
    }

    fn stop(&self, limit: Duration) -> BoxFuture<'_, ()> {
        Box::pin(Executor::stop(self, limit))
    }
}

/// A skill whose full text goes into the server instructions.
pub struct LoadedSkill {
    pub name: String,
    pub path: String,
    pub text: String,
}

/// Reads the skills configured for loading, without Sky CUA's when the session
/// turned it off. Read again for each session, so edits apply to the next one.
pub async fn loaded_skills(
    config: &Arc<Config>,
    settings: &Settings,
    without_sky_cua: bool,
) -> Vec<LoadedSkill> {
    let config = config.clone();
    let skills = tokio::task::spawn_blocking(move || devspace_executor::autoload_skills(&config))
        .await
        .unwrap_or_default();
    skills
        .into_iter()
        .map(|(name, path, text)| LoadedSkill { name, path, text })
        .filter(|skill| {
            !(without_sky_cua
                && phone::is_sky_skill(&settings.sky_cua_root, &skill.name, &skill.path))
        })
        .collect()
}
