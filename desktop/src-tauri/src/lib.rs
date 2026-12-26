use std::fs::{self, OpenOptions};
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use serde::Deserialize;
use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;

const ALICE_PORT: u16 = 50100;
const ALICE_CONSOLE_URL: &str = "http://127.0.0.1:50100/";
const ALICE_ARMORY_URL: &str = "http://127.0.0.1:50100/#armory";
const APP_VERSION: &str = env!("CARGO_PKG_VERSION");
const MAX_PROBE_BYTES: u64 = 16 * 1024;
const MAX_CRASH_LOG_BYTES: u64 = 2 * 1024 * 1024;
const SHUTDOWN_DRAIN_MS: u64 = 3000;
const WATCHDOG_MAX_RESTARTS: usize = 5;
const WATCHDOG_WINDOW_SECS: u64 = 300;
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[derive(Debug, Clone, Deserialize)]
struct AliveInfo {
    #[serde(default)]
    ok: bool,
    #[serde(default)]
    service: String,
    #[serde(default)]
    version: String,
    #[serde(default)]
    pid: u32,
    #[serde(default)]
    active: Option<u32>,
    #[serde(default)]
    name: String,
}

#[derive(Debug, Clone)]
enum CoreProbe {
    Absent,
    ForeignListener,
    LegacyAlice(AliveInfo),
    VerifiedAlice(AliveInfo),
}

#[derive(Debug, Clone)]
struct RuntimeSpec {
    program: PathBuf,
    args_prefix: Vec<String>,
    mode: &'static str,
}

#[cfg(target_os = "windows")]
mod win_job {
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::null;

    pub const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;
    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: i32 = 9;
    const PROCESS_SET_QUOTA: u32 = 0x0100;
    const PROCESS_TERMINATE: u32 = 0x0001;

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    #[allow(non_snake_case, non_camel_case_types)]
    pub struct JOBOBJECT_BASIC_LIMIT_INFORMATION {
        pub PerProcessUserTimeLimit: i64,
        pub PerJobUserTimeLimit: i64,
        pub LimitFlags: u32,
        pub MinimumWorkingSetSize: usize,
        pub MaximumWorkingSetSize: usize,
        pub ActiveProcessLimit: u32,
        pub Affinity: usize,
        pub PriorityClass: u32,
        pub SchedulingClass: u32,
    }

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    #[allow(non_snake_case, non_camel_case_types)]
    pub struct IO_COUNTERS {
        pub ReadOperationCount: u64,
        pub WriteOperationCount: u64,
        pub OtherOperationCount: u64,
        pub ReadTransferCount: u64,
        pub WriteTransferCount: u64,
        pub OtherTransferCount: u64,
    }

    #[repr(C)]
    #[derive(Default, Copy, Clone)]
    #[allow(non_snake_case, non_camel_case_types)]
    pub struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION {
        pub BasicLimitInformation: JOBOBJECT_BASIC_LIMIT_INFORMATION,
        pub IoInfo: IO_COUNTERS,
        pub ProcessMemoryLimit: usize,
        pub JobMemoryLimit: usize,
        pub PeakProcessMemoryUsed: usize,
        pub PeakJobMemoryUsed: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lpJobAttributes: *const c_void, lpName: *const u16) -> isize;
        fn SetInformationJobObject(
            hJob: isize,
            JobObjectInformationClass: i32,
            lpJobObjectInformation: *const c_void,
            cbJobObjectInformationLength: u32,
        ) -> i32;
        fn AssignProcessToJobObject(hJob: isize, hProcess: isize) -> i32;
        fn OpenProcess(dwDesiredAccess: u32, bInheritHandle: i32, dwProcessId: u32) -> isize;
        fn CloseHandle(hObject: isize) -> i32;
    }

    pub struct SidecarJob {
        handle: isize,
    }

    unsafe impl Send for SidecarJob {}
    unsafe impl Sync for SidecarJob {}

    impl SidecarJob {
        pub fn create_kill_on_close() -> Option<Self> {
            unsafe {
                let handle = CreateJobObjectW(null(), null());
                if handle == 0 {
                    return None;
                }
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                let ok = SetInformationJobObject(
                    handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                if ok == 0 {
                    let _ = CloseHandle(handle);
                    return None;
                }
                Some(Self { handle })
            }
        }

        pub fn assign_pid(&self, pid: u32) -> bool {
            if self.handle == 0 || pid == 0 {
                return false;
            }
            unsafe {
                let proc_handle = OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE, 0, pid);
                if proc_handle == 0 || proc_handle == -1isize {
                    return false;
                }
                let ok = AssignProcessToJobObject(self.handle, proc_handle);
                let _ = CloseHandle(proc_handle);
                ok != 0
            }
        }

        pub fn disarm_kill_on_close(&self) -> bool {
            if self.handle == 0 {
                return false;
            }
            unsafe {
                let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
                info.BasicLimitInformation.LimitFlags = 0;
                let ok = SetInformationJobObject(
                    self.handle,
                    JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                    (&mut info as *mut JOBOBJECT_EXTENDED_LIMIT_INFORMATION).cast::<c_void>(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                );
                ok != 0
            }
        }
    }

    impl Drop for SidecarJob {
        fn drop(&mut self) {
            if self.handle != 0 {
                unsafe {
                    let _ = CloseHandle(self.handle);
                }
                self.handle = 0;
            }
        }
    }
}

#[cfg(not(target_os = "windows"))]
mod win_job {
    pub struct SidecarJob;

    impl SidecarJob {
        pub fn create_kill_on_close() -> Option<Self> {
            None
        }

        pub fn assign_pid(&self, _pid: u32) -> bool {
            false
        }

        pub fn disarm_kill_on_close(&self) -> bool {
            false
        }
    }
}

use win_job::SidecarJob;

struct CoreState {
    child: Option<Child>,
    spawned_by_us: bool,
    root_dir: PathBuf,
    data_dir: PathBuf,
    runtime: Option<RuntimeSpec>,
    job: Option<SidecarJob>,
}

fn should_send_shutdown(active: Option<u32>) -> bool {
    active == Some(0)
}

fn semver_lt(a: &str, b: &str) -> bool {
    let parse = |s: &str| -> [u32; 3] {
        let mut out = [0u32; 3];
        for (i, part) in s.trim_start_matches('v').split('.').take(3).enumerate() {
            out[i] = part.parse::<u32>().unwrap_or(0);
        }
        out
    };
    parse(a) < parse(b)
}

fn resolve_data_dir(app: &AppHandle) -> PathBuf {
    if let Ok(env_dir) = std::env::var("ALICE_DATA_DIR") {
        if !env_dir.trim().is_empty() {
            return PathBuf::from(env_dir);
        }
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        return dir;
    }
    #[cfg(debug_assertions)]
    {
        return std::env::temp_dir().join("THZH-Alice");
    }
    #[cfg(not(debug_assertions))]
    {
        std::env::current_exe()
            .ok()
            .and_then(|p| p.parent().map(|d| d.join("data")))
            .unwrap_or_else(|| std::env::temp_dir().join("THZH-Alice"))
    }
}

fn resolve_root_dir(app: &AppHandle) -> PathBuf {
    if let Ok(env_root) = std::env::var("ALICE_ROOT") {
        let p = PathBuf::from(env_root);
        if p.join("assets").join("alice-frame.txt").exists() {
            return p;
        }
    }
    if let Ok(res_dir) = app.path().resource_dir() {
        let nested = res_dir.join("resources");
        if nested.join("assets").join("alice-frame.txt").exists() {
            return nested;
        }
        if res_dir.join("assets").join("alice-frame.txt").exists() {
            return res_dir;
        }
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            for candidate in [dir.join("resources"), dir.to_path_buf()] {
                if candidate.join("assets").join("alice-frame.txt").exists() {
                    return candidate;
                }
            }
            #[cfg(debug_assertions)]
            {
                for dev_candidate in [
                    dir.join("..").join("..").join(".."),
                    dir.join("..").join("..").join("..").join(".."),
                ] {
                    if dev_candidate.join("assets").join("alice-frame.txt").exists() {
                        return dev_candidate;
                    }
                }
            }
        }
    }
    #[cfg(debug_assertions)]
    {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
    }
    #[cfg(not(debug_assertions))]
    {
        app.path().resource_dir().unwrap_or_else(|_| PathBuf::from("."))
    }
}

fn resolve_sidecar_bin() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    #[cfg(target_os = "windows")]
    let names = ["alice-core.exe", "alice-core-x86_64-pc-windows-msvc.exe"];
    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    let names = ["alice-core", "alice-core-aarch64-apple-darwin"];
    #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
    let names = ["alice-core", "alice-core-x86_64-apple-darwin"];
    #[cfg(all(not(target_os = "windows"), not(target_os = "macos")))]
    let names = ["alice-core", "alice-core-x86_64-unknown-linux-gnu"];

    for name in names {
        let p = dir.join(name);
        if p.exists() {
            return Some(p);
        }
        #[cfg(debug_assertions)]
        {
            let dev_p = dir.join("..").join("..").join("binaries").join(name);
            if dev_p.exists() {
                return Some(dev_p);
            }
        }
    }
    None
}

fn check_node_version_ge_18(node_bin: &Path) -> bool {
    let mut cmd = Command::new(node_bin);
    cmd.arg("-v").stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    if let Ok(out) = cmd.output() {
        if out.status.success() {
            let txt = String::from_utf8_lossy(&out.stdout);
            let major = txt.trim().trim_start_matches('v').split('.').next().and_then(|s| s.parse::<u32>().ok()).unwrap_or(0);
            return major >= 18;
        }
    }
    false
}

fn find_trusted_node_binary() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    let candidates: Vec<PathBuf> = {
        let mut v = vec![
            PathBuf::from(r"C:\Program Files\nodejs\node.exe"),
            PathBuf::from(r"C:\Program Files (x86)\nodejs\node.exe"),
        ];
        if let Ok(local) = std::env::var("LOCALAPPDATA") {
            v.push(PathBuf::from(&local).join("Programs").join("nodejs").join("node.exe"));
        }
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let c = dir.join("node.exe");
                if c.exists() {
                    v.push(c);
                }
            }
        }
        v
    };
    #[cfg(not(target_os = "windows"))]
    let candidates: Vec<PathBuf> = {
        let mut v = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ];
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let c = dir.join("node");
                if c.exists() {
                    v.push(c);
                }
            }
        }
        v
    };
    for c in candidates {
        if c.exists() && check_node_version_ge_18(&c) {
            return Some(c);
        }
    }
    None
}

/// 统一解析核心运行时：优先内置免 Node `standalone` Sidecar；Lite 发行版自动切换本机 Node (>=18) + ~220KB 单文件 Bundle
fn resolve_runtime_spec(root_dir: &Path) -> Option<RuntimeSpec> {
    if let Some(bin) = resolve_sidecar_bin() {
        return Some(RuntimeSpec {
            program: bin,
            args_prefix: Vec::new(),
            mode: "standalone",
        });
    }
    let bundle_candidates = [
        root_dir.join("alice-core.bundle.mjs"),
        root_dir.join("src").join("sidecar-entry.mjs"),
    ];
    for entry in bundle_candidates {
        if entry.exists() {
            if let Some(node) = find_trusted_node_binary() {
                return Some(RuntimeSpec {
                    program: node,
                    args_prefix: vec![entry.to_string_lossy().to_string()],
                    mode: "lite-node",
                });
            }
        }
    }
    None
}

enum EndpointProbe {
    Absent,
    Fallback,
    ForeignListener,
    Alice(AliveInfo),
}

fn probe_alice_endpoint(port: u16, path: &str, allow_service_field: bool) -> EndpointProbe {
    let addr: SocketAddr = match format!("127.0.0.1:{}", port).parse() {
        Ok(a) => a,
        Err(_) => return EndpointProbe::Absent,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(350)) {
        Ok(s) => s,
        Err(_) => return EndpointProbe::Absent,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(700)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        path, port
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return EndpointProbe::ForeignListener;
    }
    let mut raw = Vec::new();
    let _ = stream.take(MAX_PROBE_BYTES).read_to_end(&mut raw);
    let txt = String::from_utf8_lossy(&raw);
    if !(txt.starts_with("HTTP/1.1 200") || txt.starts_with("HTTP/1.0 200")) {
        return if allow_service_field {
            EndpointProbe::Fallback
        } else {
            EndpointProbe::ForeignListener
        };
    }
    let body = match txt.split_once("\r\n\r\n") {
        Some((_, b)) => b.trim(),
        None => return EndpointProbe::ForeignListener,
    };
    match serde_json::from_str::<AliveInfo>(body) {
        Ok(info)
            if info.ok
                && (info.name.contains("爱丽丝")
                    || (allow_service_field
                        && (info.service.eq_ignore_ascii_case("thzh-alice")
                            || info.service.to_ascii_lowercase().contains("alice")))) =>
        {
            EndpointProbe::Alice(info)
        }
        _ => {
            if allow_service_field {
                EndpointProbe::Fallback
            } else {
                EndpointProbe::ForeignListener
            }
        }
    }
}

fn probe_alice_core(port: u16) -> CoreProbe {
    let outcome = match probe_alice_endpoint(port, "/__alice/healthz", true) {
        EndpointProbe::Fallback => probe_alice_endpoint(port, "/__alice/alive", false),
        other => other,
    };
    match outcome {
        EndpointProbe::Absent => CoreProbe::Absent,
        EndpointProbe::Alice(info) => {
            if semver_lt(&info.version, APP_VERSION) {
                CoreProbe::LegacyAlice(info)
            } else {
                CoreProbe::VerifiedAlice(info)
            }
        }
        EndpointProbe::Fallback | EndpointProbe::ForeignListener => CoreProbe::ForeignListener,
    }
}

/// 读取当前用户私有数据目录中的 IPC Token；打包发布态绝不读只读资源目录，防止凭据误投
fn read_primary_ipc_token(data_dir: &Path, _root_dir: &Path) -> String {
    let tok_path = data_dir.join("state").join("alice-ipc.token");
    if let Ok(txt) = fs::read_to_string(&tok_path) {
        let trimmed = txt.trim().to_string();
        if !trimmed.is_empty() {
            return trimmed;
        }
    }
    #[cfg(debug_assertions)]
    {
        let dev_path = _root_dir.join("state").join("alice-ipc.token");
        if let Ok(txt) = fs::read_to_string(&dev_path) {
            let trimmed = txt.trim().to_string();
            if !trimmed.is_empty() {
                return trimmed;
            }
        }
    }
    String::new()
}

/// 仅用于向已通过身份验证的旧版 Alice Core 请求平滑升级停机，兼容历史安装目录中的旧 token
fn read_legacy_upgrade_tokens(data_dir: &Path, root_dir: &Path) -> Vec<String> {
    let mut out = Vec::new();
    let mut push_file = |p: PathBuf| {
        if let Ok(txt) = fs::read_to_string(&p) {
            let t = txt.trim().to_string();
            if !t.is_empty() && !out.contains(&t) {
                out.push(t);
            }
        }
    };
    push_file(data_dir.join("state").join("alice-ipc.token"));
    #[cfg(debug_assertions)]
    push_file(root_dir.join("state").join("alice-ipc.token"));
    let _ = root_dir;
    out
}

fn post_alice_ipc(port: u16, path: &str, token: &str) -> bool {
    if token.is_empty() {
        return false;
    }
    let addr: SocketAddr = match format!("127.0.0.1:{}", port).parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    let mut stream = match TcpStream::connect_timeout(&addr, Duration::from_millis(600)) {
        Ok(s) => s,
        Err(_) => return false,
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(1200)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(600)));
    let req = format!(
        "POST {} HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nx-alice-token: {}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{{}}",
        path, port, token
    );
    if stream.write_all(req.as_bytes()).is_err() {
        return false;
    }
    let mut raw = Vec::new();
    let _ = stream.take(4096).read_to_end(&mut raw);
    let txt = String::from_utf8_lossy(&raw);
    txt.starts_with("HTTP/1.1 200") || txt.starts_with("HTTP/1.0 200")
}

fn open_crash_log_stdio(data_dir: &Path) -> Stdio {
    let log_dir = data_dir.join("logs");
    if fs::create_dir_all(&log_dir).is_err() {
        return Stdio::null();
    }
    let log_path = log_dir.join("core-crash.log");
    let bak_path = log_dir.join("core-crash.log.1");
    if let Ok(meta) = fs::metadata(&log_path) {
        if meta.len() > MAX_CRASH_LOG_BYTES {
            let _ = fs::remove_file(&bak_path);
            if fs::rename(&log_path, &bak_path).is_err() {
                let _ = fs::write(&log_path, b"");
            }
        }
    }
    match OpenOptions::new().create(true).append(true).open(&log_path) {
        Ok(f) => Stdio::from(f),
        Err(_) => Stdio::null(),
    }
}

fn spawn_runtime(rt: &RuntimeSpec, root_dir: &Path, data_dir: &Path, extra_args: &[&str]) -> std::io::Result<Child> {
    let _ = fs::create_dir_all(data_dir);
    let stderr_stdio = open_crash_log_stdio(data_dir);
    let mut cmd = Command::new(&rt.program);
    cmd.args(&rt.args_prefix)
        .args(extra_args)
        .env("ALICE_ROOT", root_dir)
        .env("ALICE_DATA_DIR", data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(stderr_stdio);
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.spawn()
}

fn run_runtime_install(rt: &RuntimeSpec, root_dir: &Path, data_dir: &Path) -> i32 {
    let _ = fs::create_dir_all(data_dir);
    let mut cmd = Command::new(&rt.program);
    cmd.args(&rt.args_prefix)
        .args(["--install"])
        .env("ALICE_ROOT", root_dir)
        .env("ALICE_DATA_DIR", data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    match cmd.output() {
        Ok(out) => out.status.code().unwrap_or(1),
        Err(_) => 1,
    }
}

fn ensure_core_running(state: &Arc<Mutex<CoreState>>) -> CoreProbe {
    match probe_alice_core(ALICE_PORT) {
        // 陌生服务占用 50100：严禁发 token、严禁强杀、严禁抢端口！
        CoreProbe::ForeignListener => return CoreProbe::ForeignListener,
        // 同版本或更高版本已在线：安全无感附着
        CoreProbe::VerifiedAlice(info) => return CoreProbe::VerifiedAlice(info),
        // 旧版本在线：仅当明确确认无活跃流 (active == Some(0)) 且持有合法 token 时优雅停机并平滑升级
        // 缺字段 (None) 或未知活性绝不误判空闲！
        CoreProbe::LegacyAlice(info) => {
            if info.active != Some(0) {
                return CoreProbe::LegacyAlice(info);
            }
            let tokens = if let Ok(g) = state.lock() {
                read_legacy_upgrade_tokens(&g.data_dir, &g.root_dir)
            } else {
                Vec::new()
            };
            let mut stopped = false;
            for tok in tokens {
                if post_alice_ipc(ALICE_PORT, "/__alice/shutdown", &tok) {
                    stopped = true;
                    break;
                }
            }
            if !stopped {
                // 无法优雅关闭旧实例（如跨目录独立运行）：保留旧版可用，不强杀、不破坏用户当前连接
                return CoreProbe::LegacyAlice(info);
            }
            // 等待旧端口释放最多 1.5s
            for _ in 0..10 {
                std::thread::sleep(Duration::from_millis(150));
                if matches!(probe_alice_core(ALICE_PORT), CoreProbe::Absent) {
                    break;
                }
            }
        }
        CoreProbe::Absent => {}
    }

    let mut guard = match state.lock() {
        Ok(g) => g,
        Err(_) => return CoreProbe::Absent,
    };
    if let Some(ref mut child) = guard.child {
        if let Ok(None) = child.try_wait() {
            return probe_alice_core(ALICE_PORT);
        }
    }
    if let Some(ref rt) = guard.runtime {
        let port_str = ALICE_PORT.to_string();
        if let Ok(child) = spawn_runtime(
            rt,
            &guard.root_dir,
            &guard.data_dir,
            &["--supervisor", "--port", &port_str],
        ) {
            if let Some(ref job) = guard.job {
                let _ = job.assign_pid(child.id());
            }
            guard.child = Some(child);
            guard.spawned_by_us = true;
        }
    }
    drop(guard);
    std::thread::sleep(Duration::from_millis(350));
    probe_alice_core(ALICE_PORT)
}

fn shutdown_owned_core(state: &Arc<Mutex<CoreState>>) {
    let mut guard = match state.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if !guard.spawned_by_us {
        return;
    }
    // 发送 token 前先确认端口仍是已验证的 Alice Core；若有在途活跃流或活性未知 (None)，绝不强杀、绝不发 /shutdown！
    match probe_alice_core(ALICE_PORT) {
        CoreProbe::VerifiedAlice(ref info) | CoreProbe::LegacyAlice(ref info) => {
            if !should_send_shutdown(info.active) {
                if let Some(ref job) = guard.job {
                    let _ = job.disarm_kill_on_close();
                }
                guard.child = None;
                guard.spawned_by_us = false;
                return;
            }
            let token = read_primary_ipc_token(&guard.data_dir, &guard.root_dir);
            if !token.is_empty() {
                let _ = post_alice_ipc(ALICE_PORT, "/__alice/shutdown", &token);
            }
        }
        _ => {}
    }
    if let Some(ref mut child) = guard.child {
        let deadline = Instant::now() + Duration::from_millis(SHUTDOWN_DRAIN_MS);
        let mut exited = false;
        while Instant::now() < deadline {
            match child.try_wait() {
                Ok(Some(_)) => {
                    exited = true;
                    break;
                }
                Ok(None) => std::thread::sleep(Duration::from_millis(100)),
                Err(_) => break,
            }
        }
        if !exited {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
    guard.child = None;
    guard.spawned_by_us = false;
}

fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.unminimize();
        let _ = win.show();
        let _ = win.set_focus();
    }
}

fn format_probe_status(probe: &CoreProbe) -> (String, String) {
    match probe {
        CoreProbe::VerifiedAlice(info) => {
            let act = info.active.map(|n| n.to_string()).unwrap_or_else(|| "?".to_string());
            (
                format!("● 内核在线 v{} · {} 活跃流 (PID {})", info.version, act, info.pid),
                format!("THZH：上吧爱丽丝！ v{} · 代理在线 (:50100)", info.version),
            )
        }
        CoreProbe::LegacyAlice(info) => (
            format!("◐ 旧版内核 v{} 运行中 (待空闲升级 v{})", info.version, APP_VERSION),
            format!("THZH：上吧爱丽丝！ · 附着旧核 v{} (:50100)", info.version),
        ),
        CoreProbe::ForeignListener => (
            "⚠ 端口 :50100 被其他程序占用".to_string(),
            "THZH：上吧爱丽丝！ · 端口 :50100 冲突".to_string(),
        ),
        CoreProbe::Absent => (
            "○ 本地内核未运行（点击重启）".to_string(),
            "THZH：上吧爱丽丝！ · 内核未就绪 (:50100)".to_string(),
        ),
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let start_minimized = std::env::args().any(|a| a == "--minimized");

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            show_main_window(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--minimized"]),
        ))
        .plugin(tauri_plugin_opener::init())
        .setup(move |app| {
            let handle = app.handle().clone();
            let root_dir = resolve_root_dir(&handle);
            let data_dir = resolve_data_dir(&handle);
            let runtime = resolve_runtime_spec(&root_dir);
            let runtime_mode = runtime.as_ref().map(|r| r.mode).unwrap_or("missing");

            let core_state = Arc::new(Mutex::new(CoreState {
                child: None,
                spawned_by_us: false,
                root_dir,
                data_dir,
                runtime,
                job: SidecarJob::create_kill_on_close(),
            }));
            app.manage(core_state.clone());

            // 仅在非 --minimized 模式下显式展示窗口（配合 tauri.conf.json visible:false 彻底消除开机自启黑闪！）
            if !start_minimized {
                show_main_window(&handle);
            }

            // 构建原生系统托盘菜单（带实时状态行 + 运行轨标注 + Q 版爱丽丝图标）
            let status_item = MenuItem::with_id(
                app,
                "status",
                format!("○ 正在连接本地内核 :50100 ({})...", runtime_mode),
                false,
                None::<&str>,
            )?;
            let sep0 = PredefinedMenuItem::separator(app)?;
            let open_item = MenuItem::with_id(app, "open", "打开爱丽丝控制台", true, None::<&str>)?;
            let armory_item = MenuItem::with_id(app, "armory", "打开插件中心 (#armory)", true, None::<&str>)?;
            let browser_item = MenuItem::with_id(app, "browser", "在浏览器中打开 (:50100)", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let wire_all_item = MenuItem::with_id(app, "wire_all", "一键配置本机 Agent 接入 (Anti/Codex/DSH)", true, None::<&str>)?;
            let reload_item = MenuItem::with_id(app, "reload", "热重载内核与低熵帧", true, None::<&str>)?;
            let restart_item = MenuItem::with_id(app, "restart", "重启本地内核 (:50100)", true, None::<&str>)?;
            let inject_item = MenuItem::with_id(app, "inject", "深度注入 Antigravity & Codex (ASAR)", true, None::<&str>)?;
            let plugins_dir_item = MenuItem::with_id(app, "pluginsdir", "打开外部插件目录 (~/.thzh-alice/plugins)", true, None::<&str>)?;
            let data_dir_item = MenuItem::with_id(app, "datadir", "打开数据与日志目录", true, None::<&str>)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let autostart_enabled = app.autolaunch().is_enabled().unwrap_or(false);
            let autostart_item = CheckMenuItem::with_id(
                app,
                "autostart",
                "开机自动启动（静默托盘）",
                true,
                autostart_enabled,
                None::<&str>,
            )?;
            let sep3 = PredefinedMenuItem::separator(app)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出爱丽丝", true, None::<&str>)?;

            let tray_menu = Menu::with_items(
                app,
                &[
                    &status_item,
                    &sep0,
                    &open_item,
                    &armory_item,
                    &browser_item,
                    &sep1,
                    &wire_all_item,
                    &reload_item,
                    &restart_item,
                    &inject_item,
                    &plugins_dir_item,
                    &data_dir_item,
                    &sep2,
                    &autostart_item,
                    &sep3,
                    &quit_item,
                ],
            )?;

            let tray_state = core_state.clone();
            let autostart_item_clone = autostart_item.clone();
            let status_item_menu = status_item.clone();

            let mut tray_builder = TrayIconBuilder::with_id("thzh-alice-tray")
                .menu(&tray_menu)
                .tooltip(format!("THZH：上吧爱丽丝！ v{} · 本地代理在线 (:50100)", APP_VERSION))
                .show_menu_on_left_click(false)
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        let app = tray.app_handle();
                        if let Some(win) = app.get_webview_window("main") {
                            let visible = win.is_visible().unwrap_or(false);
                            let minimized = win.is_minimized().unwrap_or(false);
                            if visible && !minimized {
                                let _ = win.hide();
                            } else {
                                show_main_window(app);
                            }
                        }
                    }
                })
                .on_menu_event(move |app, event| match event.id.as_ref() {
                    "open" => show_main_window(app),
                    "armory" => {
                        show_main_window(app);
                        if let Some(win) = app.get_webview_window("main") {
                            let _ = win.eval("try{window.location.hash='#armory';}catch(_){}");
                        } else {
                            let _ = app.opener().open_url(ALICE_ARMORY_URL, None::<&str>);
                        }
                    }
                    "browser" => {
                        let _ = app.opener().open_url(ALICE_CONSOLE_URL, None::<&str>);
                    }
                    "wire_all" => {
                        let st = tray_state.clone();
                        let s_item = status_item_menu.clone();
                        std::thread::spawn(move || {
                            let _ = s_item.set_text("正在配置本机 Agent 接入 (Antigravity / Codex / DSH)...");
                            let probe = ensure_core_running(&st);
                            if matches!(probe, CoreProbe::VerifiedAlice(_) | CoreProbe::LegacyAlice(_)) {
                                if let Ok(g) = st.lock() {
                                    let tok = read_primary_ipc_token(&g.data_dir, &g.root_dir);
                                    let ok = post_alice_ipc(ALICE_PORT, "/__alice/agents/wire-all", &tok);
                                    let _ = s_item.set_text(if ok {
                                        "● 已完成本机 Agent 接入配置"
                                    } else {
                                        "⚠ 本机 Agent 接入未授权，请打开控制台操作"
                                    });
                                }
                            } else {
                                let (txt, _) = format_probe_status(&probe);
                                let _ = s_item.set_text(txt);
                            }
                        });
                    }
                    "pluginsdir" => {
                        let home_dir = std::env::var("USERPROFILE")
                            .or_else(|_| std::env::var("HOME"))
                            .map(PathBuf::from)
                            .unwrap_or_else(|_| std::env::temp_dir());
                        let pdir = home_dir.join(".thzh-alice").join("plugins");
                        let _ = fs::create_dir_all(&pdir);
                        let _ = app
                            .opener()
                            .open_path(pdir.to_string_lossy().as_ref(), None::<&str>);
                    }
                    "reload" => {
                        let st = tray_state.clone();
                        let s_item = status_item_menu.clone();
                        std::thread::spawn(move || {
                            let probe = ensure_core_running(&st);
                            if matches!(probe, CoreProbe::VerifiedAlice(_) | CoreProbe::LegacyAlice(_)) {
                                if let Ok(g) = st.lock() {
                                    let tok = read_primary_ipc_token(&g.data_dir, &g.root_dir);
                                    let ok = post_alice_ipc(ALICE_PORT, "/__alice/reload", &tok);
                                    let _ = s_item.set_text(if ok { "● 已完成内核热重载" } else { "⚠ 热重载未授权或失败" });
                                }
                            } else {
                                let (txt, _) = format_probe_status(&probe);
                                let _ = s_item.set_text(txt);
                            }
                        });
                    }
                    "restart" => {
                        let st = tray_state.clone();
                        let s_item = status_item_menu.clone();
                        std::thread::spawn(move || {
                            let _ = s_item.set_text("○ 正在重启本地内核...");
                            shutdown_owned_core(&st);
                            let probe = ensure_core_running(&st);
                            let (txt, _) = format_probe_status(&probe);
                            let _ = s_item.set_text(txt);
                        });
                    }
                    "inject" => {
                        let st = tray_state.clone();
                        let s_item = status_item_menu.clone();
                        std::thread::spawn(move || {
                            let _ = s_item.set_text("○ 正在注入 Antigravity & Codex...");
                            let params = st.lock().ok().and_then(|g| {
                                g.runtime.clone().map(|rt| (rt, g.root_dir.clone(), g.data_dir.clone()))
                            });
                            if let Some((rt, root_dir, data_dir)) = params {
                                let code = run_runtime_install(&rt, &root_dir, &data_dir);
                                let msg = match code {
                                    0 => "● 注入成功（Codex & Antigravity 就绪）",
                                    2 => "⚠ Codex 已就绪，请先关闭 Antigravity 后重试注入",
                                    _ => "⚠ 注入失败，请打开日志目录排查",
                                };
                                let _ = s_item.set_text(msg);
                            } else {
                                let _ = s_item.set_text("⚠ 未检测到 alice-core 或本机 Node.js >=18");
                            }
                        });
                    }
                    "datadir" => {
                        if let Ok(g) = tray_state.lock() {
                            let _ = fs::create_dir_all(&g.data_dir);
                            let _ = app
                                .opener()
                                .open_path(g.data_dir.to_string_lossy().as_ref(), None::<&str>);
                        }
                    }
                    "autostart" => {
                        let currently = app.autolaunch().is_enabled().unwrap_or(false);
                        let res = if currently {
                            app.autolaunch().disable()
                        } else {
                            app.autolaunch().enable()
                        };
                        if res.is_ok() {
                            let _ = autostart_item_clone.set_checked(!currently);
                        }
                    }
                    "quit" => {
                        shutdown_owned_core(&tray_state);
                        app.exit(0);
                    }
                    _ => {}
                });

            if let Some(icon) = app.default_window_icon() {
                tray_builder = tray_builder.icon(icon.clone());
            }
            let tray = tray_builder.build(app)?;

            // v23.0 防重启抖动退避 + 熔断 Watchdog：5 分钟内最多自动重启 5 次，超限熔断保护并提示排查 core-crash.log
            let watch_state = core_state.clone();
            let watch_status = status_item.clone();
            std::thread::spawn(move || {
                let first = ensure_core_running(&watch_state);
                let (txt, tip) = format_probe_status(&first);
                let _ = watch_status.set_text(txt);
                let _ = tray.set_tooltip(Some(&tip));
                let mut fail_streak: u32 = 0;
                let mut restart_times: Vec<Instant> = Vec::new();
                let window = Duration::from_secs(WATCHDOG_WINDOW_SECS);

                loop {
                    let sleep_secs = match fail_streak {
                        0 => 10,
                        1 => 16,
                        2 => 28,
                        _ => 45,
                    };
                    std::thread::sleep(Duration::from_secs(sleep_secs));
                    let now = Instant::now();
                    restart_times.retain(|t| now.saturating_duration_since(*t) < window);

                    let probe = probe_alice_core(ALICE_PORT);
                    let final_probe = match probe {
                        CoreProbe::Absent => {
                            if restart_times.len() >= WATCHDOG_MAX_RESTARTS {
                                fail_streak = fail_streak.saturating_add(1);
                                let msg = format!(
                                    "⚠ 内核连续崩溃已熔断 ({}次/{}分)，请查看 logs/core-crash.log",
                                    WATCHDOG_MAX_RESTARTS,
                                    WATCHDOG_WINDOW_SECS / 60
                                );
                                let _ = watch_status.set_text(&msg);
                                let _ = tray.set_tooltip(Some(&msg));
                                continue;
                            }
                            restart_times.push(Instant::now());
                            let p = ensure_core_running(&watch_state);
                            if matches!(p, CoreProbe::Absent | CoreProbe::ForeignListener) {
                                fail_streak = fail_streak.saturating_add(1);
                            } else {
                                fail_streak = 0;
                            }
                            p
                        }
                        CoreProbe::LegacyAlice(ref info) if info.active == Some(0) => {
                            if restart_times.len() >= WATCHDOG_MAX_RESTARTS {
                                CoreProbe::LegacyAlice(info.clone())
                            } else {
                                restart_times.push(Instant::now());
                                let p = ensure_core_running(&watch_state);
                                if matches!(p, CoreProbe::VerifiedAlice(_)) {
                                    fail_streak = 0;
                                }
                                p
                            }
                        }
                        other => {
                            fail_streak = 0;
                            other
                        }
                    };
                    let (t, tp) = format_probe_status(&final_probe);
                    let _ = watch_status.set_text(t);
                    let _ = tray.set_tooltip(Some(&tp));
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            // 关闭窗口自动最小化到系统托盘，绝不中断后台 :50100 代理！
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build THZH Alice desktop application");

    app.run(|app_handle, event| {
        if let RunEvent::ExitRequested { .. } | RunEvent::Exit = event {
            if let Some(state) = app_handle.try_state::<Arc<Mutex<CoreState>>>() {
                shutdown_owned_core(&state);
            }
        }
    });
}

#[cfg(all(test, target_os = "windows"))]
mod tests {
    use super::win_job::{
        SidecarJob, IO_COUNTERS, JOBOBJECT_BASIC_LIMIT_INFORMATION,
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
    };
    use std::mem::size_of;

    #[test]
    fn job_object_struct_sizes_match_win64_abi() {
        assert_eq!(size_of::<JOBOBJECT_BASIC_LIMIT_INFORMATION>(), 64);
        assert_eq!(size_of::<IO_COUNTERS>(), 48);
        assert_eq!(size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>(), 144);
    }

    #[test]
    fn sidecar_job_creates_and_drops_cleanly() {
        let job = SidecarJob::create_kill_on_close();
        assert!(job.is_some());
        assert!(job.unwrap().disarm_kill_on_close());
    }

    #[test]
    fn should_send_shutdown_requires_explicit_zero() {
        assert!(!super::should_send_shutdown(None));
        assert!(!super::should_send_shutdown(Some(1)));
        assert!(!super::should_send_shutdown(Some(14)));
        assert!(super::should_send_shutdown(Some(0)));
    }

    #[test]
    fn alive_info_missing_active_is_none_not_zero() {
        let missing: super::AliveInfo = serde_json::from_str(r#"{"ok":true,"version":"22.1.0","pid":123}"#).unwrap();
        assert_eq!(missing.active, None);

        let idle: super::AliveInfo = serde_json::from_str(r#"{"ok":true,"version":"24.0.0","pid":123,"active":0}"#).unwrap();
        assert_eq!(idle.active, Some(0));

        let busy: super::AliveInfo = serde_json::from_str(r#"{"ok":true,"version":"24.0.0","pid":123,"active":61}"#).unwrap();
        assert_eq!(busy.active, Some(61));
    }
}
