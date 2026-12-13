//! Private Windows-only Lua Job owner; no runtime or game selection arguments.
fn main() {
    std::process::exit(tweakloom_trainer_host::windows_lua_job::run());
}
