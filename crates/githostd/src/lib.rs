//! githostd: githost's local runner. See `main.rs` for what it does and the program's
//! projects/runner/notebooks/local-runner.md for why.

pub mod api;
pub mod cause;
pub mod claude_login;
pub mod clones;
pub mod config;
pub mod devcontainer;
pub mod disk;
pub mod ended;
pub mod harness;
pub mod helper;
pub mod kit;
pub mod machine_door;
pub mod memory;
pub mod plugin;
pub mod runner;
pub mod secrets;
pub mod session_env;
pub mod socket;
pub mod sweep;
pub mod trust;
pub mod tunnel;
pub mod tunnel_grpc;
pub mod tunnel_sshd;
pub mod util;
pub mod walls;
pub mod web_door;
