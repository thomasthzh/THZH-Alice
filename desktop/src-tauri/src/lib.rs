use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::time::Duration;

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

use tauri::menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_opener::OpenerExt;

const ALICE_PORT: u16 = 50100;
const ALICE_CONSOLE_URL: &str = "http://127.0.0.1:50100/";
#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct CoreState {
    child: Option<Child>,
    spawned_by_us: bool,
    root_dir: PathBuf,
    data_dir: PathBuf,
    sidecar_bin: Option<PathBuf>,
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
    std::env::temp_dir().join("THZH-Alice")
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
            for candidate in [
                dir.join("resources"),
                dir.to_path_buf(),
                dir.join("..").join("..").join(".."),
                dir.join("..").join("..").join("..").join(".."),
            ] {
                if candidate.join("assets").join("alice-frame.txt").exists() {
                    return candidate;
                }
            }
        }
    }
    std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."))
}

fn resolve_sidecar_bin() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    #[cfg(target_os = "windows")]
    let names = [
        "alice-core.exe",
        "alice-core-x86_64-pc-windows-msvc.exe",
    ];
    #[cfg(not(target_os = "windows"))]
    let names = [
        "alice-core",
        "alice-core-aarch64-apple-darwin",
        "alice-core-x86_64-apple-darwin",
        "alice-core-x86_64-unknown-linux-gnu",
    ];

    for name in names {
        let p = dir.join(name);
        if p.exists() {
            return Some(p);
        }
        let dev_p = dir.join("..").join("..").join("binaries").join(name);
        if dev_p.exists() {
            return Some(dev_p);
        }
    }
    None
}

fn probe_alice_alive(port: u16) -> Option<String> {
    let addr: SocketAddr = format!("127.0.0.1:{}", port).parse().ok()?;
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(350)).ok()?;
    let _ = stream.set_read_timeout(Some(Duration::from_millis(600)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(400)));
    let req = format!(
        "GET /__alice/alive HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nConnection: close\r\n\r\n",
        port
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    if buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200") {
        Some(buf)
    } else {
        None
    }
}

fn read_ipc_token(data_dir: &Path, root_dir: &Path) -> String {
    for dir in [data_dir, root_dir] {
        let tok_path = dir.join("state").join("alice-ipc.token");
        if let Ok(txt) = fs::read_to_string(&tok_path) {
            let trimmed = txt.trim().to_string();
            if !trimmed.is_empty() {
                return trimmed;
            }
        }
    }
    String::new()
}

fn post_alice_ipc(port: u16, path: &str, token: &str) -> bool {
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
    let mut buf = String::new();
    let _ = stream.read_to_string(&mut buf);
    buf.starts_with("HTTP/1.1 200") || buf.starts_with("HTTP/1.0 200")
}

fn spawn_sidecar(bin: &Path, root_dir: &Path, data_dir: &Path, args: &[&str]) -> std::io::Result<Child> {
    let _ = fs::create_dir_all(data_dir);
    let mut cmd = Command::new(bin);
    cmd.args(args)
        .env("ALICE_ROOT", root_dir)
        .env("ALICE_DATA_DIR", data_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);
    cmd.spawn()
}

fn ensure_core_running(state: &Arc<Mutex<CoreState>>) {
    // 若本机 :50100 已有健康的爱丽丝代理在跑，则直接安全附着，绝不干扰或抢端口！
    if probe_alice_alive(ALICE_PORT).is_some() {
        return;
    }
    let mut guard = match state.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(ref mut child) = guard.child {
        if let Ok(None) = child.try_wait() {
            return;
        }
    }
    if let Some(ref bin) = guard.sidecar_bin {
        let port_str = ALICE_PORT.to_string();
        if let Ok(child) = spawn_sidecar(bin, &guard.root_dir, &guard.data_dir, &["--serve", "--port", &port_str]) {
            guard.child = Some(child);
            guard.spawned_by_us = true;
        }
    }
}

fn shutdown_owned_core(state: &Arc<Mutex<CoreState>>) {
    let mut guard = match state.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if !guard.spawned_by_us {
        return;
    }
    let token = read_ipc_token(&guard.data_dir, &guard.root_dir);
    if !token.is_empty() {
        let _ = post_alice_ipc(ALICE_PORT, "/__alice/shutdown?force=1", &token);
        std::thread::sleep(Duration::from_millis(180));
    }
    if let Some(ref mut child) = guard.child {
        let _ = child.kill();
        let _ = child.wait();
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
            let sidecar_bin = resolve_sidecar_bin();

            let core_state = Arc::new(Mutex::new(CoreState {
                child: None,
                spawned_by_us: false,
                root_dir,
                data_dir,
                sidecar_bin,
            }));
            app.manage(core_state.clone());

            // 后台确保本地 :50100 内核在线（无则静默拉起 Sidecar，有则无感附着）
            let boot_state = core_state.clone();
            std::thread::spawn(move || {
                ensure_core_running(&boot_state);
            });

            // 若以 --minimized（开机自启）启动，保持静默常驻托盘
            if start_minimized {
                if let Some(win) = app.get_webview_window("main") {
                    let _ = win.hide();
                }
            }

            // 构建原生系统托盘菜单（带 Q 版爱丽丝图标）
            let open_item = MenuItem::with_id(app, "open", "打开爱丽丝指挥舱", true, None::<&str>)?;
            let browser_item = MenuItem::with_id(app, "browser", "在浏览器中打开 (:50100)", true, None::<&str>)?;
            let sep1 = PredefinedMenuItem::separator(app)?;
            let reload_item = MenuItem::with_id(app, "reload", "热重载内核与低熵帧", true, None::<&str>)?;
            let inject_item = MenuItem::with_id(app, "inject", "一键注入 Antigravity & Codex", true, None::<&str>)?;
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
                    &open_item,
                    &browser_item,
                    &sep1,
                    &reload_item,
                    &inject_item,
                    &data_dir_item,
                    &sep2,
                    &autostart_item,
                    &sep3,
                    &quit_item,
                ],
            )?;

            let tray_state = core_state.clone();
            let autostart_item_clone = autostart_item.clone();

            let mut tray_builder = TrayIconBuilder::with_id("thzh-alice-tray")
                .menu(&tray_menu)
                .tooltip("THZH：上吧爱丽丝！ · 全链路常开击穿 (:50100)")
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
                    "browser" => {
                        let _ = app.opener().open_url(ALICE_CONSOLE_URL, None::<&str>);
                    }
                    "reload" => {
                        let st = tray_state.clone();
                        std::thread::spawn(move || {
                            ensure_core_running(&st);
                            if let Ok(g) = st.lock() {
                                let tok = read_ipc_token(&g.data_dir, &g.root_dir);
                                let _ = post_alice_ipc(ALICE_PORT, "/__alice/reload", &tok);
                            }
                        });
                    }
                    "inject" => {
                        let st = tray_state.clone();
                        std::thread::spawn(move || {
                            if let Ok(g) = st.lock() {
                                if let Some(ref bin) = g.sidecar_bin {
                                    let _ = spawn_sidecar(bin, &g.root_dir, &g.data_dir, &["--install"]);
                                }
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
            let _tray = tray_builder.build(app)?;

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
