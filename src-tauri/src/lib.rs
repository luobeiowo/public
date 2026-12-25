mod backend;
mod single_instance;

use std::path::{Path, PathBuf};
use std::process::Command;

use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, RunEvent, State, WindowEvent};

use backend::{show_error_page, BackendManager};
use single_instance::{acquire_or_wake, AcquireOutcome, SingleInstanceGuard};

#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

struct InstanceLockState(#[allow(dead_code)] Option<SingleInstanceGuard>);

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

fn resolve_data_dir(project_root: &Path) -> PathBuf {
    if let Ok(custom) = std::env::var("WARROOM_DATA_DIR") {
        let trimmed = custom.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    project_root.join("data")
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

#[tauri::command]
fn retry_backend(manager: State<'_, BackendManager>) {
    manager.request_manual_retry();
}

fn setup_tray(app: &AppHandle) -> tauri::Result<()> {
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
            "browser" => {
                if let Some(mgr) = app.try_state::<BackendManager>() {
                    match mgr.build_external_browser_url() {
                        Ok(url) => open_in_browser(&url),
                        Err(err) => eprintln!("[Tauri] 无法在浏览器中打开: {err}"),
                    }
                }
            }
            "quit" => {
                if let Some(mgr) = app.try_state::<BackendManager>() {
                    mgr.shutdown_blocking();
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

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let app = tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![retry_backend])
        .setup(move |app| {
            let handle = app.handle().clone();
            let _ = setup_tray(&handle);

            let Some(project_root) = resolve_project_root() else {
                show_error_page(
                    &handle,
                    "未找到项目目录",
                    "未在当前目录或父目录找到 server/web-bridge.mjs。请完整解压便携包后再运行，或通过 WARROOM_ROOT 指定项目目录。",
                    false,
                );
                return Ok(());
            };

            let data_dir = resolve_data_dir(&project_root);
            let _ = std::fs::create_dir_all(&data_dir);

            // Acquire per-(user, app_id, data_dir) single-instance lock BEFORE spawning Node
            let wake_handle = handle.clone();
            match acquire_or_wake(&data_dir, move || {
                show_main_window(&wake_handle);
            }) {
                Ok(AcquireOutcome::AlreadyRunning) => {
                    app.handle().exit(0);
                    return Ok(());
                }
                Ok(AcquireOutcome::Primary(guard)) => {
                    app.manage(InstanceLockState(Some(guard)));
                }
                Err(err) => {
                    eprintln!("[Tauri] 单实例锁初始化警告（将继续依赖后端数据目录锁）: {err}");
                    app.manage(InstanceLockState(None));
                }
            }

            let manager = BackendManager::spawn_manager(handle.clone(), project_root, data_dir);
            app.manage(manager);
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
            if let Some(mgr) = app_handle.try_state::<BackendManager>() {
                mgr.shutdown_blocking();
            }
        }
    });
}
