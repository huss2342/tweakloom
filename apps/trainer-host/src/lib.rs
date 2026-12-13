//! Private typed Rust/Lua engine core. No game I/O or entitlement verification.
#[cfg(panic = "abort")]
compile_error!("The Lua host requires panic=unwind for its error boundary");

pub mod broker;
pub mod broker_service;
pub mod claims;
pub mod declare;
pub mod durable_model;
pub mod engine;
pub mod locations;
pub mod migrate;
pub mod model;
#[cfg(windows)]
pub mod owner_host;
#[cfg(windows)]
pub mod owner_target;
#[cfg(windows)]
pub mod pipe_relay;
pub mod profile_custodian;
pub mod profile_custody;
#[cfg(windows)]
pub mod rain_world;
#[cfg(windows)]
pub mod runner;
pub mod runtime_owner;
mod storage_custody;
pub mod windows_lua_job;
#[cfg(windows)]
pub mod windows_target;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostError {
    InvalidProgram,
    InvalidState,
    InvalidControl,
    AccessDenied,
    ScriptFailed,
    BudgetExceeded,
}

impl HostError {
    pub const fn code(self) -> &'static str {
        match self {
            Self::InvalidProgram => "invalid_program",
            Self::InvalidState => "invalid_state",
            Self::InvalidControl => "invalid_control",
            Self::AccessDenied => "access_denied",
            Self::ScriptFailed => "script_failed",
            Self::BudgetExceeded => "budget_exceeded",
        }
    }
}

impl std::fmt::Display for HostError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(self.code())
    }
}

impl std::error::Error for HostError {}
