use std::fs::{self, OpenOptions};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, WindowEvent};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const DEFAULT_PORT: u16 = 18960;

struct BackendGuard(Mutex<Option<Child>>);

impl BackendGuard {
    fn kill_if_owned(&self) {
        if let Ok(mut guard) = self.0.lock() {
            if let Some(mut child) = guard.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
    }
}

fn target_port() -> u16 {
    std::env::var("WARROOM_PORT")
        .ok()
        .and_then(|s| s.trim().parse::<u16>().ok())
        .filter(|p| *p > 0)
        .unwrap_or(DEFAULT_PORT)
}

fn is_port_open(port: u16) -> bool {
    let addr: SocketAddr = format!("127.0.0.1:{port}").parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_millis(350)).is_ok()
}

fn is_warroom_root(dir: &Path) -> bool {
    dir.join("server").join("web-bridge.mjs").is_file()
}

fn resolve_project_root() -> Option<PathBuf> {
    if let Ok(custom) = std::env::var("WARROOM_ROOT") {
        let p = PathBuf::from(custom.trim());
        if is_warroom_root(&p) {
            return Some(p);
        }
    }

    if let Ok(exe) = std::env::current_exe() {
        for ancestor in exe.ancestors() {
            if is_warroom_root(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            if is_warroom_root(ancestor) {
                return Some(ancestor.to_path_buf());
            }
        }
    }

    None
}

fn resolve_node_bin(project_root: &Path) -> PathBuf {
    // 1. 最优先使用便携包内置的 Node.js 运行时（免安装零依赖）
    #[cfg(target_os = "windows")]
    let bundled = project_root.join("runtime").join("node.exe");
    #[cfg(not(target_os = "windows"))]
    let bundled = project_root.join("runtime").join("node");

    if bundled.is_file() {
        return bundled;
    }

    // 2. 其次允许用户通过环境变量显式指定
    if let Ok(custom) = std::env::var("WARROOM_NODE_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return p;
        }
    }

    // 3. 非 Windows 平台在 GUI 启动时兜底探测常见安装位置
    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(path_var) = std::env::var("PATH") {
            for dir in std::env::split_paths(&path_var) {
                let candidate = dir.join("node");
                if candidate.is_file() {
                    return candidate;
                }
            }
        }

        let mut candidates: Vec<PathBuf> = vec![
            PathBuf::from("/opt/homebrew/bin/node"),
            PathBuf::from("/usr/local/bin/node"),
            PathBuf::from("/usr/bin/node"),
        ];

        if let Ok(home) = std::env::var("HOME") {
            let home_path = PathBuf::from(home);
            candidates.push(home_path.join(".volta/bin/node"));
            candidates.push(home_path.join(".fnm/current/bin/node"));
            candidates.push(home_path.join(".asdf/shims/node"));
            candidates.push(home_path.join(".local/share/mise/shims/node"));

            let nvm_dir = home_path.join(".nvm/versions/node");
            if let Ok(entries) = fs::read_dir(&nvm_dir) {
                let mut versions: Vec<PathBuf> = entries
                    .flatten()
                    .map(|e| e.path().join("bin/node"))
                    .filter(|p| p.is_file())
                    .collect();
                versions.sort();
                if let Some(latest) = versions.pop() {
                    candidates.push(latest);
                }
            }
        }

        for candidate in candidates {
            if candidate.is_file() {
                return candidate;
            }
        }
    }

    PathBuf::from("node")
}

fn spawn_backend(project_root: &Path, port: u16) -> Result<Child, String> {
    let log_dir = project_root.join("logs");
    let _ = fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("web-bridge.log");
    let log_file = OpenOptions::new()
        .create(true)
        .append(true)
        .open(&log_path)
        .map_err(|e| format!("无法打开日志文件 {}: {e}", log_path.display()))?;
    let log_file_err = log_file
        .try_clone()
        .map_err(|e| format!("无法复制日志句柄: {e}"))?;

    let script = project_root.join("server").join("web-bridge.mjs");
    let node_bin = resolve_node_bin(project_root);
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .arg("--port")
        .arg(port.to_string())
        .current_dir(project_root)
        .stdin(Stdio::null())
        .stdout(Stdio::from(log_file))
        .stderr(Stdio::from(log_file_err));

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    cmd.spawn().map_err(|e| {
        format!(
            "启动后端失败（未找到可用 Node.js：{}）。请使用完整便携包或安装 Node.js >= 22.5。原始错误: {e}",
            node_bin.display()
        )
    })
}

fn open_in_browser(url: &str) {
    #[cfg(target_os = "windows")]
    {
        let mut cmd = Command::new("cmd.exe");
        cmd.args(["/c", "start", "", url])
            .creation_flags(CREATE_NO_WINDOW);
        let _ = cmd.spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn show_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn setup_tray(app: &AppHandle, url: String) -> tauri::Result<()> {
    let show_item = MenuItem::with_id(app, "show", "打开人机工作室", true, None::<&str>)?;
    let browser_item = MenuItem::with_id(app, "browser", "在浏览器中打开", true, None::<&str>)?;
    let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&show_item, &browser_item, &quit_item])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("人机工作室（Human-AI Studio）")
        .show_menu_on_left_click(false)
        .on_menu_event(move |app, event| match event.id.as_ref() {
            "show" => show_main_window(app),
            "browser" => open_in_browser(&url),
            "quit" => {
                if let Some(state) = app.try_state::<BackendGuard>() {
                    state.kill_if_owned();
                }
                app.exit(0);
            }
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                show_main_window(tray.app_handle());
            }
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }

    let _ = builder.build(app)?;
    Ok(())
}

fn encode_data_url_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => {
                out.push_str(&format!("%{b:02X}"));
            }
        }
    }
    out
}

fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn show_error_page(app: &AppHandle, detail: &str, port: u16) {
    let safe_detail = escape_html(detail);
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>人机工作室启动异常</title>\
        <style>body{{font-family:system-ui,-apple-system,sans-serif;background:#f8f7f4;color:#222;margin:0;padding:48px 24px;}}\
        .card{{max-width:640px;margin:0 auto;background:#fff;border:1px solid #e5e2dc;border-radius:14px;padding:28px 32px;box-shadow:0 4px 20px rgba(0,0,0,.05);}}\
        h1{{margin:0 0 12px;font-size:20px;color:#b91c1c;}}p{{line-height:1.6;margin:10px 0;font-size:14px;}}\
        pre{{background:#f3f2ef;padding:12px 14px;border-radius:8px;white-space:pre-wrap;word-break:break-all;font-size:13px;}}\
        ul{{padding-left:20px;line-height:1.7;font-size:14px;}}</style></head><body><div class=\"card\">\
        <h1>人机工作室后端未能启动（端口 {port}）</h1>\
        <p>桌面窗口已打开，但本地服务未能就绪，因此未跳转至 <code>127.0.0.1:{port}</code>。</p>\
        <pre>{safe_detail}</pre>\
        <ul><li>请确认已完整解压便携压缩包（包含 <code>server/</code>、<code>web/</code> 与 <code>runtime/</code>），不要在压缩包预览中直接双击运行。</li>\
        <li>如使用源码运行，请确认已安装 <strong>Node.js &gt;= 22.5.0</strong>。</li>\
        <li>详细日志位于项目目录的 <code>logs/web-bridge.log</code>。</li></ul></div></body></html>"
    );
    let data_url = format!(
        "data:text/html;charset=utf-8,{}",
        encode_data_url_component(&html)
    );
    navigate_and_show(app, &data_url);
}

fn navigate_and_show(app: &AppHandle, url: &str) {
    if let Some(window) = app.get_webview_window("main") {
        if let Ok(parsed) = url.parse() {
            let _ = window.navigate(parsed);
        }
        let _ = window.show();
        let _ = window.set_focus();
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let port = target_port();
    let url = format!("http://127.0.0.1:{port}");
    let url_for_tray = url.clone();
    let url_for_setup = url;

    let app = tauri::Builder::default()
        .manage(BackendGuard(Mutex::new(None)))
        .setup(move |app| {
            let handle = app.handle().clone();
            let _ = setup_tray(&handle, url_for_tray.clone());

            let startup_error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

            if !is_port_open(port) {
                match resolve_project_root() {
                    Some(root) => match spawn_backend(&root, port) {
                        Ok(child) => {
                            if let Some(state) = handle.try_state::<BackendGuard>() {
                                if let Ok(mut guard) = state.0.lock() {
                                    *guard = Some(child);
                                }
                            }
                        }
                        Err(err) => {
                            eprintln!("[Tauri] {err}");
                            if let Ok(mut e) = startup_error.lock() {
                                *e = Some(err);
                            }
                        }
                    },
                    None => {
                        let msg = "未在当前目录或父目录找到 server/web-bridge.mjs。请完整解压便携包后再双击运行，或通过 WARROOM_ROOT 指定项目目录。".to_string();
                        eprintln!("[Tauri] {msg}");
                        if let Ok(mut e) = startup_error.lock() {
                            *e = Some(msg);
                        }
                    }
                }
            }

            let wait_handle = handle.clone();
            let target_url = url_for_setup.clone();
            let err_ref = startup_error.clone();
            thread::spawn(move || {
                let immediate_err = err_ref.lock().ok().and_then(|g| g.clone());
                if let Some(err_msg) = immediate_err {
                    show_error_page(&wait_handle, &err_msg, port);
                    return;
                }

                let start = Instant::now();
                let timeout = Duration::from_secs(12);
                let mut ready = false;
                while start.elapsed() < timeout {
                    if is_port_open(port) {
                        ready = true;
                        break;
                    }
                    thread::sleep(Duration::from_millis(150));
                }

                if ready {
                    navigate_and_show(&wait_handle, &target_url);
                } else {
                    show_error_page(
                        &wait_handle,
                        "等待本地服务启动超时（12 秒）。请检查端口是否被占用或查看 logs/web-bridge.log。",
                        port,
                    );
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                // 关闭主窗口时最小化到系统托盘，避免误断正在跑的 Agent 任务
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("启动 Tauri 桌面容器失败");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::ExitRequested { .. } | RunEvent::Exit) {
            if let Some(state) = app_handle.try_state::<BackendGuard>() {
                state.kill_if_owned();
            }
        }
    });
}
