use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::{AppHandle, Manager};

#[cfg(target_os = "windows")]
use std::os::windows::io::AsRawHandle;
#[cfg(target_os = "windows")]
use std::os::windows::process::CommandExt;

#[cfg(unix)]
use std::os::unix::process::CommandExt;

#[cfg(target_os = "windows")]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const RESTART_EXIT_CODE: i32 = 75;
const SERVICE_NAME: &str = "human-ai-studio";
const STARTUP_TIMEOUT: Duration = Duration::from_secs(15);
const SHUTDOWN_GRACE_TIMEOUT: Duration = Duration::from_millis(2500);
const STABLE_RUNTIME_RESET: Duration = Duration::from_secs(60);
const MAX_CRASH_RETRIES: u32 = 3;
const MAX_LOOPBACK_RESPONSE_BYTES: u64 = 256 * 1024;
const MAX_TRACKED_INTENTIONAL_STOPS: usize = 64;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendPhase {
    Starting,
    Running,
    Restarting,
    Stopping,
    Stopped,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IntentionalStopReason {
    HandshakeTimeout,
    HealthCheckFailed,
    TicketRequestFailed,
    RestartRequested,
    ManualRetryReplace,
    Shutdown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct StartFailure {
    reason: IntentionalStopReason,
    message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum LifecycleEffect {
    Ignore,
    StartGeneration {
        generation: u64,
    },
    ScheduleDelayedRestart {
        generation: u64,
        delay_secs: u64,
    },
    ShowError {
        title: String,
        detail: String,
        allow_retry: bool,
    },
}

struct LifecycleEngine {
    phase: BackendPhase,
    generation: u64,
    crash_retries: u32,
    intentional_stops: HashMap<u64, IntentionalStopReason>,
    #[cfg_attr(not(test), allow(dead_code))]
    last_error: Option<(String, String)>,
}

impl LifecycleEngine {
    fn new() -> Self {
        Self {
            phase: BackendPhase::Starting,
            generation: 0,
            crash_retries: 0,
            intentional_stops: HashMap::new(),
            last_error: None,
        }
    }

    fn mark_intentional_stop(&mut self, generation: u64, reason: IntentionalStopReason) {
        if self.intentional_stops.len() >= MAX_TRACKED_INTENTIONAL_STOPS {
            if let Some(&oldest) = self.intentional_stops.keys().min() {
                self.intentional_stops.remove(&oldest);
            }
        }
        self.intentional_stops.insert(generation, reason);
    }

    fn begin_start_or_retry(&mut self, has_existing_child: bool) -> Option<u64> {
        if self.phase == BackendPhase::Stopping || self.phase == BackendPhase::Stopped {
            return None;
        }
        if has_existing_child {
            self.mark_intentional_stop(self.generation, IntentionalStopReason::ManualRetryReplace);
        }
        self.crash_retries = 0;
        self.generation += 1;
        self.phase = BackendPhase::Starting;
        self.last_error = None;
        Some(self.generation)
    }

    fn on_start_succeeded(&mut self, generation: u64) {
        if generation == self.generation {
            self.phase = BackendPhase::Running;
            self.last_error = None;
        }
    }

    fn on_start_failed(
        &mut self,
        generation: u64,
        reason: IntentionalStopReason,
        title: String,
        detail: String,
        from_crash_recovery: bool,
    ) -> LifecycleEffect {
        self.mark_intentional_stop(generation, reason);
        if !from_crash_recovery {
            self.phase = BackendPhase::Failed;
            self.last_error = Some((title.clone(), detail.clone()));
            return LifecycleEffect::ShowError {
                title,
                detail,
                allow_retry: true,
            };
        }
        if self.crash_retries < MAX_CRASH_RETRIES {
            self.crash_retries += 1;
            let delay_secs = 1u64 << (self.crash_retries - 1);
            self.phase = BackendPhase::Restarting;
            return LifecycleEffect::ScheduleDelayedRestart {
                generation,
                delay_secs,
            };
        }
        self.phase = BackendPhase::Failed;
        self.last_error = Some((title.clone(), detail.clone()));
        LifecycleEffect::ShowError {
            title,
            detail,
            allow_retry: true,
        }
    }

    fn on_child_exited(
        &mut self,
        exited_gen: u64,
        exit_code: Option<i32>,
        uptime: Option<Duration>,
    ) -> LifecycleEffect {
        if self.intentional_stops.remove(&exited_gen).is_some() {
            return LifecycleEffect::Ignore;
        }
        if exited_gen != self.generation {
            return LifecycleEffect::Ignore;
        }
        if self.phase == BackendPhase::Stopping || self.phase == BackendPhase::Stopped {
            self.phase = BackendPhase::Stopped;
            return LifecycleEffect::Ignore;
        }
        if self.phase == BackendPhase::Failed {
            return LifecycleEffect::Ignore;
        }
        if exit_code == Some(RESTART_EXIT_CODE) {
            self.mark_intentional_stop(exited_gen, IntentionalStopReason::RestartRequested);
            self.crash_retries = 0;
            self.generation += 1;
            self.phase = BackendPhase::Restarting;
            return LifecycleEffect::StartGeneration {
                generation: self.generation,
            };
        }
        if exit_code == Some(0) && self.phase == BackendPhase::Running {
            self.phase = BackendPhase::Stopped;
            return LifecycleEffect::Ignore;
        }
        if let Some(elapsed) = uptime {
            if elapsed >= STABLE_RUNTIME_RESET {
                self.crash_retries = 0;
            }
        }
        if self.crash_retries < MAX_CRASH_RETRIES {
            self.crash_retries += 1;
            let delay_secs = 1u64 << (self.crash_retries - 1);
            self.phase = BackendPhase::Restarting;
            LifecycleEffect::ScheduleDelayedRestart {
                generation: exited_gen,
                delay_secs,
            }
        } else {
            let title = "后端服务异常退出且自动恢复已达上限".to_string();
            let detail = format!(
                "本地 Node 后端意外退出（退出码 {:?}），已连续自动重试 {MAX_CRASH_RETRIES} 次均未恢复。请检查 logs/web-bridge.log 后点击下方按钮重试。",
                exit_code
            );
            self.phase = BackendPhase::Failed;
            self.last_error = Some((title.clone(), detail.clone()));
            LifecycleEffect::ShowError {
                title,
                detail,
                allow_retry: true,
            }
        }
    }

    fn on_delayed_crash_restart(&mut self, scheduled_gen: u64) -> Option<u64> {
        if scheduled_gen != self.generation || self.phase != BackendPhase::Restarting {
            return None;
        }
        self.generation += 1;
        Some(self.generation)
    }

    fn on_shutdown(&mut self, has_existing_child: bool) {
        if has_existing_child {
            self.mark_intentional_stop(self.generation, IntentionalStopReason::Shutdown);
        }
        self.phase = BackendPhase::Stopping;
    }

    fn on_shutdown_complete(&mut self) {
        self.phase = BackendPhase::Stopped;
    }
}

#[derive(Debug, Clone, Deserialize)]
struct ReadyEvent {
    event: String,
    service: String,
    version: String,
    mode: String,
    pid: u32,
    port: u16,
    #[serde(rename = "bootId")]
    boot_id: String,
}

#[derive(Debug, Clone, Deserialize)]
struct HealthResponse {
    ok: bool,
    ready: bool,
    service: String,
    version: String,
    mode: String,
    pid: Option<u32>,
    port: u16,
    #[serde(rename = "bootId")]
    boot_id: String,
}

#[derive(Debug, Clone, Deserialize)]
struct TicketResponse {
    ok: bool,
    ticket: Option<String>,
}

#[derive(Debug, Clone)]
pub struct ActiveRuntime {
    pub port: u16,
    pub pid: u32,
    pub boot_id: String,
    pub version: String,
    pub instance_token: String,
    pub started_at: Instant,
}

#[cfg(target_os = "windows")]
struct JobHandle(windows_sys::Win32::Foundation::HANDLE);

#[cfg(target_os = "windows")]
unsafe impl Send for JobHandle {}

#[cfg(target_os = "windows")]
impl JobHandle {
    fn create_kill_on_close() -> Result<Self, String> {
        use std::mem;
        use std::ptr;
        use windows_sys::Win32::System::JobObjects::{
            CreateJobObjectW, JobObjectExtendedLimitInformation, SetInformationJobObject,
            JOBOBJECT_EXTENDED_LIMIT_INFORMATION, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
        };
        unsafe {
            let job = CreateJobObjectW(ptr::null(), ptr::null());
            if job.is_null() {
                return Err("CreateJobObjectW 失败".to_string());
            }
            let mut info: JOBOBJECT_EXTENDED_LIMIT_INFORMATION = mem::zeroed();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = SetInformationJobObject(
                job,
                JobObjectExtendedLimitInformation,
                &info as *const _ as *const _,
                mem::size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
            );
            if ok == 0 {
                windows_sys::Win32::Foundation::CloseHandle(job);
                return Err("SetInformationJobObject 失败".to_string());
            }
            Ok(Self(job))
        }
    }

    fn assign_child(&self, child: &Child) -> Result<(), String> {
        use windows_sys::Win32::System::JobObjects::AssignProcessToJobObject;
        unsafe {
            let proc_handle = child.as_raw_handle() as windows_sys::Win32::Foundation::HANDLE;
            if AssignProcessToJobObject(self.0, proc_handle) == 0 {
                return Err("AssignProcessToJobObject 失败".to_string());
            }
        }
        Ok(())
    }

    fn terminate_tree(&self) {
        use windows_sys::Win32::System::JobObjects::TerminateJobObject;
        unsafe {
            let _ = TerminateJobObject(self.0, 1);
        }
    }
}

#[cfg(target_os = "windows")]
impl Drop for JobHandle {
    fn drop(&mut self) {
        unsafe {
            if !self.0.is_null() {
                let _ = windows_sys::Win32::Foundation::CloseHandle(self.0);
            }
        }
    }
}

struct ManagedChild {
    generation: u64,
    pid: u32,
    stdin: Option<ChildStdin>,
    #[cfg(target_os = "windows")]
    job: Option<JobHandle>,
}

enum BackendCmd {
    StartInitial,
    ManualRetry,
    ChildExited { generation: u64, exit_code: Option<i32> },
    DelayedCrashRestart { generation: u64 },
    Shutdown { ack: Sender<()> },
}

pub struct BackendManager {
    tx: Mutex<Sender<BackendCmd>>,
    shared: Arc<Mutex<SharedSnapshot>>,
}

struct SharedSnapshot {
    phase: BackendPhase,
    active: Option<ActiveRuntime>,
}

impl BackendManager {
    pub fn spawn_manager(app: AppHandle, project_root: PathBuf, data_dir: PathBuf) -> Self {
        let (tx, rx) = mpsc::channel::<BackendCmd>();
        let shared = Arc::new(Mutex::new(SharedSnapshot {
            phase: BackendPhase::Starting,
            active: None,
        }));

        let loop_tx = tx.clone();
        let loop_shared = shared.clone();
        // Long-lived dedicated control thread: serializes all lifecycle transitions
        // and keeps Linux PR_SET_PDEATHSIG anchored to a non-exiting parent thread.
        thread::spawn(move || {
            run_control_loop(app, project_root, data_dir, loop_tx, rx, loop_shared);
        });

        let _ = tx.send(BackendCmd::StartInitial);
        Self {
            tx: Mutex::new(tx),
            shared,
        }
    }

    pub fn request_manual_retry(&self) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(BackendCmd::ManualRetry);
        }
    }

    pub fn shutdown_blocking(&self) {
        let (ack_tx, ack_rx) = mpsc::channel();
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(BackendCmd::Shutdown { ack: ack_tx });
        }
        let _ = ack_rx.recv_timeout(Duration::from_secs(4));
    }

    pub fn build_external_browser_url(&self) -> Result<String, String> {
        let active = self
            .shared
            .lock()
            .ok()
            .and_then(|s| s.active.clone())
            .ok_or_else(|| "后端尚未就绪".to_string())?;
        let ticket = request_desktop_ticket(active.port, &active.instance_token)?;
        Ok(format!("http://127.0.0.1:{}/?ticket={}", active.port, ticket))
    }
}

fn generate_random_hex_token() -> String {
    let mut bytes = [0u8; 32];
    if getrandom::getrandom(&mut bytes).is_err() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        for (i, b) in bytes.iter_mut().enumerate() {
            *b = ((now >> ((i % 16) * 8)) as u8) ^ ((std::process::id() as u8).wrapping_add(i as u8));
        }
    }
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn sanitize_log_line(line: &str, token: &str) -> String {
    let mut out = if !token.is_empty() && line.contains(token) {
        line.replace(token, "[REDACTED_TOKEN]")
    } else {
        line.to_string()
    };
    if out.contains("dtk_") {
        out = redact_prefixed_secret(&out, "dtk_");
    }
    if out.contains("dsess_") {
        out = redact_prefixed_secret(&out, "dsess_");
    }
    out
}

fn redact_prefixed_secret(input: &str, prefix: &str) -> String {
    let mut result = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(idx) = rest.find(prefix) {
        result.push_str(&rest[..idx]);
        result.push_str(prefix);
        result.push_str("[REDACTED]");
        let after = &rest[idx + prefix.len()..];
        let skip = after
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'_' || *b == b'-')
            .count();
        rest = &after[skip..];
    }
    result.push_str(rest);
    result
}

fn resolve_node_bin(project_root: &Path) -> PathBuf {
    #[cfg(target_os = "windows")]
    let bundled = project_root.join("runtime").join("node.exe");
    #[cfg(not(target_os = "windows"))]
    let bundled = project_root.join("runtime").join("node");

    if bundled.is_file() {
        return bundled;
    }

    if let Ok(custom) = std::env::var("WARROOM_NODE_BIN") {
        let p = PathBuf::from(custom.trim());
        if p.is_file() {
            return p;
        }
    }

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

fn format_loopback_ureq_error(
    port: u16,
    path: &str,
    err: ureq::Error,
    instance_token: &str,
) -> String {
    let raw = match err {
        ureq::Error::Timeout(_) => format!("回环接口 {path} 请求超时"),
        ureq::Error::Io(ref io_err)
            if matches!(
                io_err.kind(),
                std::io::ErrorKind::TimedOut | std::io::ErrorKind::WouldBlock
            ) =>
        {
            format!("回环接口 {path} 请求超时")
        }
        ureq::Error::TooManyRedirects | ureq::Error::RedirectFailed => {
            format!("回环接口 {path} 触发禁止的重定向")
        }
        ureq::Error::BodyExceedsLimit(limit) => {
            format!("回环响应体超过安全上限 ({limit} 字节)")
        }
        other => format!("回环请求 127.0.0.1:{port}{path} 失败: {other}"),
    };
    sanitize_log_line(&raw, instance_token)
}

fn loopback_http_json_with_limit(
    port: u16,
    method: &str,
    path: &str,
    instance_token: &str,
    body: Option<&str>,
    timeout: Duration,
    max_response_bytes: u64,
) -> Result<(u16, String), String> {
    let url = format!("http://127.0.0.1:{port}{path}");
    let config = ureq::Agent::config_builder()
        .proxy(None)
        .max_redirects(0)
        .http_status_as_error(false)
        .timeout_connect(Some(timeout))
        .timeout_recv_response(Some(timeout))
        .timeout_recv_body(Some(timeout))
        .timeout_global(Some(timeout))
        .build();
    let agent: ureq::Agent = config.into();

    let call_res = match method {
        "GET" => agent
            .get(&url)
            .header("X-Instance-Token", instance_token)
            .header("Connection", "close")
            .call(),
        "POST" => {
            let req = agent
                .post(&url)
                .header("X-Instance-Token", instance_token)
                .header("Connection", "close");
            if let Some(payload) = body.filter(|s| !s.is_empty()) {
                req.header("Content-Type", "application/json").send(payload)
            } else {
                req.send_empty()
            }
        }
        other => return Err(format!("不支持的回环 HTTP 方法: {other}")),
    };

    let mut resp = call_res.map_err(|err| format_loopback_ureq_error(port, path, err, instance_token))?;
    let status_code = resp.status().as_u16();
    if (300..400).contains(&status_code) {
        return Err(format!(
            "回环接口 {path} 返回禁止的重定向响应 (HTTP {status_code})"
        ));
    }

    let body_text = resp
        .body_mut()
        .with_config()
        .limit(max_response_bytes)
        .read_to_string()
        .map_err(|err| format_loopback_ureq_error(port, path, err, instance_token))?;
    Ok((status_code, body_text))
}

fn loopback_http_json(
    port: u16,
    method: &str,
    path: &str,
    instance_token: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    loopback_http_json_with_limit(
        port,
        method,
        path,
        instance_token,
        body,
        timeout,
        MAX_LOOPBACK_RESPONSE_BYTES,
    )
}

fn verify_backend_health(ready: &ReadyEvent, expected_pid: u32, token: &str) -> Result<(), String> {
    let (status, body) = loopback_http_json(
        ready.port,
        "GET",
        "/api/health",
        token,
        None,
        Duration::from_secs(3),
    )?;
    if status != 200 {
        return Err(format!("健康检查返回异常状态码 HTTP {status}"));
    }
    let parsed: HealthResponse = serde_json::from_str(&body)
        .map_err(|e| sanitize_log_line(&format!("解析 /api/health 响应失败: {e}"), token))?;
    if !parsed.ok || !parsed.ready {
        return Err("后端报告尚未就绪".to_string());
    }
    if parsed.service != SERVICE_NAME {
        return Err(format!("服务身份不匹配: {}", parsed.service));
    }
    if parsed.mode != "desktop" {
        return Err(format!("运行模式不匹配: {}", parsed.mode));
    }
    if parsed.port != ready.port || parsed.boot_id != ready.boot_id {
        return Err("健康检查端口或 bootId 与握手不一致".to_string());
    }
    if parsed.pid != Some(expected_pid) {
        return Err(format!(
            "健康检查 PID 不匹配（期望 {expected_pid}，实际 {:?}）",
            parsed.pid
        ));
    }
    Ok(())
}

fn request_desktop_ticket(port: u16, token: &str) -> Result<String, String> {
    let (status, body) = loopback_http_json(
        port,
        "POST",
        "/api/desktop/ticket",
        token,
        Some("{}"),
        Duration::from_secs(3),
    )?;
    if status != 200 {
        return Err(format!("申请桌面访问票据失败 (HTTP {status})"));
    }
    let parsed: TicketResponse = serde_json::from_str(&body)
        .map_err(|e| sanitize_log_line(&format!("解析票据响应失败: {e}"), token))?;
    if !parsed.ok {
        return Err("后端拒绝签发桌面访问票据".to_string());
    }
    parsed.ticket.ok_or_else(|| "票据字段为空".to_string())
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

fn encode_data_url_component(input: &str) -> String {
    let mut out = String::with_capacity(input.len() * 2);
    for b in input.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char);
            }
            _ => out.push_str(&format!("%{b:02X}")),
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

pub fn show_error_page(app: &AppHandle, title: &str, detail: &str, allow_retry: bool) {
    let safe_title = escape_html(title);
    let safe_detail = escape_html(detail);
    let retry_btn = if allow_retry {
        "<div style=\"margin-top:18px\"><button id=\"retryBtn\" style=\"padding:9px 18px;border:none;border-radius:10px;background:#1c1917;color:#fff;font-size:13px;font-weight:600;cursor:pointer;\">重试启动后端</button></div>\
        <script>document.getElementById('retryBtn').addEventListener('click',function(){var b=this;b.disabled=true;b.textContent='正在重新启动...';if(window.__TAURI_INTERNALS__&&window.__TAURI_INTERNALS__.invoke){window.__TAURI_INTERNALS__.invoke('retry_backend');}});</script>"
    } else {
        ""
    };
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{safe_title}</title>\
        <style>body{{font-family:system-ui,-apple-system,sans-serif;background:#f8f7f4;color:#222;margin:0;padding:48px 24px;}}\
        .card{{max-width:640px;margin:0 auto;background:#fff;border:1px solid #e5e2dc;border-radius:14px;padding:28px 32px;box-shadow:0 4px 20px rgba(0,0,0,.05);}}\
        h1{{margin:0 0 12px;font-size:20px;color:#b91c1c;}}p{{line-height:1.6;margin:10px 0;font-size:14px;}}\
        pre{{background:#f3f2ef;padding:12px 14px;border-radius:8px;white-space:pre-wrap;word-break:break-all;font-size:13px;}}\
        ul{{padding-left:20px;line-height:1.7;font-size:14px;}}</style></head><body><div class=\"card\">\
        <h1>{safe_title}</h1>\
        <pre>{safe_detail}</pre>{retry_btn}\
        <ul><li>请确认已完整解压便携压缩包（包含 <code>server/</code>、<code>web/</code> 与 <code>runtime/</code>）。</li>\
        <li>如存在另一独立 Web 实例占用同一数据目录，请先关闭后重试。</li>\
        <li>详细日志位于项目目录的 <code>logs/web-bridge.log</code>。</li></ul></div></body></html>"
    );
    let data_url = format!(
        "data:text/html;charset=utf-8,{}",
        encode_data_url_component(&html)
    );
    navigate_and_show(app, &data_url);
}

fn spawn_managed_node(
    project_root: &Path,
    data_dir: &Path,
    generation: u64,
    instance_token: &str,
    cmd_tx: Sender<BackendCmd>,
) -> Result<(ManagedChild, Receiver<ReadyEvent>), String> {
    let log_dir = project_root.join("logs");
    let _ = fs::create_dir_all(&log_dir);
    let log_path = log_dir.join("web-bridge.log");
    let log_file = Arc::new(Mutex::new(
        OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
            .map_err(|e| format!("无法打开日志文件 {}: {e}", log_path.display()))?,
    ));

    let script = project_root.join("server").join("web-bridge.mjs");
    let node_bin = resolve_node_bin(project_root);
    let mut cmd = Command::new(&node_bin);
    cmd.arg(&script)
        .arg("--host")
        .arg("127.0.0.1")
        .arg("--port")
        .arg("0")
        .arg("--desktop-mode")
        .arg("--data-dir")
        .arg(data_dir)
        .env("WARROOM_INSTANCE_TOKEN", instance_token)
        .current_dir(project_root)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(target_os = "windows")]
    cmd.creation_flags(CREATE_NO_WINDOW);

    #[cfg(unix)]
    {
        #[cfg(target_os = "linux")]
        let parent_pid = unsafe { libc::getpid() };
        unsafe {
            cmd.pre_exec(move || {
                // Create independent process group so timeout kills the entire subtree
                let _ = libc::setpgid(0, 0);
                #[cfg(target_os = "linux")]
                {
                    let _ = libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM);
                    if libc::getppid() != parent_pid {
                        libc::_exit(1);
                    }
                }
                Ok(())
            });
        }
    }

    let mut child = cmd.spawn().map_err(|e| {
        format!(
            "启动后端失败（未找到可用 Node.js：{}）。请使用完整便携包或安装 Node.js >= 22.5。原始错误: {e}",
            node_bin.display()
        )
    })?;

    #[cfg(target_os = "windows")]
    let job = match JobHandle::create_kill_on_close() {
        Ok(j) => {
            if let Err(err) = j.assign_child(&child) {
                eprintln!("[Tauri] Job Object 绑定警告: {err}");
            }
            Some(j)
        }
        Err(err) => {
            eprintln!("[Tauri] 创建 Job Object 警告: {err}");
            None
        }
    };

    let pid = child.id();
    let stdin = child.stdin.take();
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();

    let (ready_tx, ready_rx) = mpsc::channel::<ReadyEvent>();

    // Continuously drain stdout (never block pipe) + parse first valid ready JSON
    if let Some(out) = stdout {
        let log_ref = log_file.clone();
        let token_owned = instance_token.to_string();
        thread::spawn(move || {
            let mut reader = BufReader::new(out);
            let mut line = String::new();
            let mut ready_sent = false;
            while let Ok(n) = reader.read_line(&mut line) {
                if n == 0 {
                    break;
                }
                let trimmed = line.trim();
                if !ready_sent && trimmed.starts_with('{') {
                    if let Ok(evt) = serde_json::from_str::<ReadyEvent>(trimmed) {
                        if evt.event == "ready"
                            && evt.service == SERVICE_NAME
                            && evt.mode == "desktop"
                            && evt.port > 0
                        {
                            ready_sent = true;
                            let _ = ready_tx.send(evt);
                        }
                    }
                }
                let safe = sanitize_log_line(&line, &token_owned);
                if let Ok(mut f) = log_ref.lock() {
                    let _ = f.write_all(safe.as_bytes());
                }
                line.clear();
            }
        });
    }

    // Continuously drain stderr (never block pipe)
    if let Some(err_stream) = stderr {
        let log_ref = log_file.clone();
        let token_owned = instance_token.to_string();
        thread::spawn(move || {
            let mut reader = BufReader::new(err_stream);
            let mut line = String::new();
            while let Ok(n) = reader.read_line(&mut line) {
                if n == 0 {
                    break;
                }
                let safe = sanitize_log_line(&line, &token_owned);
                if let Ok(mut f) = log_ref.lock() {
                    let _ = f.write_all(safe.as_bytes());
                }
                line.clear();
            }
        });
    }

    // Dedicated waiter thread reports child exit with generation tag
    thread::spawn(move || {
        let exit_code = child.wait().ok().and_then(|s| s.code());
        let _ = cmd_tx.send(BackendCmd::ChildExited {
            generation,
            exit_code,
        });
    });

    Ok((
        ManagedChild {
            generation,
            pid,
            stdin,
            #[cfg(target_os = "windows")]
            job,
        },
        ready_rx,
    ))
}

fn terminate_managed_child(managed: &mut ManagedChild, active: Option<&ActiveRuntime>) {
    if let Some(rt) = active {
        let _ = loopback_http_json(
            rt.port,
            "POST",
            "/api/shutdown",
            &rt.instance_token,
            Some("{}"),
            Duration::from_millis(800),
        );
    }
    // Close stdin write end to trigger Node stdin EOF graceful exit
    let _ = managed.stdin.take();

    let deadline = Instant::now() + SHUTDOWN_GRACE_TIMEOUT;
    while Instant::now() < deadline {
        if !is_pid_alive(managed.pid) {
            return;
        }
        thread::sleep(Duration::from_millis(100));
    }

    // Timeout exceeded: force-kill entire managed process tree
    #[cfg(target_os = "windows")]
    {
        if let Some(job) = managed.job.as_ref() {
            job.terminate_tree();
        } else {
            let mut cmd = Command::new("taskkill");
            cmd.args(["/F", "/T", "/PID", &managed.pid.to_string()])
                .creation_flags(CREATE_NO_WINDOW);
            let _ = cmd.status();
        }
    }

    #[cfg(unix)]
    unsafe {
        let pgid = -(managed.pid as libc::pid_t);
        let _ = libc::kill(pgid, libc::SIGTERM);
        thread::sleep(Duration::from_millis(400));
        if is_pid_alive(managed.pid) {
            let _ = libc::kill(pgid, libc::SIGKILL);
        }
    }
}

fn is_pid_alive(pid: u32) -> bool {
    #[cfg(target_os = "windows")]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, STILL_ACTIVE};
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        unsafe {
            let h = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if h.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(h, &mut code);
            let _ = CloseHandle(h);
            ok != 0 && code == STILL_ACTIVE as u32
        }
    }

    #[cfg(unix)]
    unsafe {
        libc::kill(pid as libc::pid_t, 0) == 0
    }
}

fn start_once(
    project_root: &Path,
    data_dir: &Path,
    next_gen: u64,
    tx: Sender<BackendCmd>,
) -> Result<(ManagedChild, ActiveRuntime, String), StartFailure> {
    let token = generate_random_hex_token();
    let (mut managed, ready_rx) =
        spawn_managed_node(project_root, data_dir, next_gen, &token, tx).map_err(|err| {
            StartFailure {
                reason: IntentionalStopReason::HandshakeTimeout,
                message: sanitize_log_line(&err, &token),
            }
        })?;
    let expected_pid = managed.pid;

    let ready = match ready_rx.recv_timeout(STARTUP_TIMEOUT) {
        Ok(evt) => evt,
        Err(_) => {
            terminate_managed_child(&mut managed, None);
            drop(managed);
            return Err(StartFailure {
                reason: IntentionalStopReason::HandshakeTimeout,
                message: "等待后端握手信号超时（15 秒）。请检查数据目录是否被占用或查看 logs/web-bridge.log。".to_string(),
            });
        }
    };

    if let Err(err) = verify_backend_health(&ready, expected_pid, &token) {
        terminate_managed_child(&mut managed, None);
        drop(managed);
        return Err(StartFailure {
            reason: IntentionalStopReason::HealthCheckFailed,
            message: format!("后端健康核验失败：{}", sanitize_log_line(&err, &token)),
        });
    }

    let ticket = match request_desktop_ticket(ready.port, &token) {
        Ok(t) => t,
        Err(err) => {
            terminate_managed_child(&mut managed, None);
            drop(managed);
            return Err(StartFailure {
                reason: IntentionalStopReason::TicketRequestFailed,
                message: sanitize_log_line(&err, &token),
            });
        }
    };

    let rt = ActiveRuntime {
        port: ready.port,
        pid: ready.pid,
        boot_id: ready.boot_id,
        version: ready.version,
        instance_token: token,
        started_at: Instant::now(),
    };
    let nav_url = format!("http://127.0.0.1:{}/?ticket={}", ready.port, ticket);
    Ok((managed, rt, nav_url))
}

fn schedule_delayed_restart(tx: &Sender<BackendCmd>, expected_gen: u64, delay_secs: u64) {
    let delay_tx = tx.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_secs(delay_secs));
        let _ = delay_tx.send(BackendCmd::DelayedCrashRestart {
            generation: expected_gen,
        });
    });
}

fn run_control_loop(
    app: AppHandle,
    project_root: PathBuf,
    data_dir: PathBuf,
    tx: Sender<BackendCmd>,
    rx: Receiver<BackendCmd>,
    shared: Arc<Mutex<SharedSnapshot>>,
) {
    let mut engine = LifecycleEngine::new();
    let mut current_child: Option<ManagedChild> = None;
    let mut active_rt: Option<ActiveRuntime> = None;

    let sync_shared = |p: BackendPhase, rt: Option<ActiveRuntime>| {
        if let Ok(mut s) = shared.lock() {
            s.phase = p;
            s.active = rt;
        }
    };

    let apply_effect = |effect: LifecycleEffect, app_ref: &AppHandle, tx_ref: &Sender<BackendCmd>| {
        match effect {
            LifecycleEffect::Ignore => {}
            LifecycleEffect::ScheduleDelayedRestart {
                generation: expected_gen,
                delay_secs,
            } => {
                schedule_delayed_restart(tx_ref, expected_gen, delay_secs);
            }
            LifecycleEffect::ShowError {
                title,
                detail,
                allow_retry,
            } => {
                show_error_page(app_ref, &title, &detail, allow_retry);
            }
            LifecycleEffect::StartGeneration { .. } => {}
        }
    };

    for cmd in rx {
        match cmd {
            BackendCmd::StartInitial | BackendCmd::ManualRetry => {
                let has_old = current_child.is_some();
                let Some(next_gen) = engine.begin_start_or_retry(has_old) else {
                    continue;
                };
                if let Some(mut old) = current_child.take() {
                    terminate_managed_child(&mut old, active_rt.as_ref());
                }
                active_rt = None;
                sync_shared(engine.phase, None);
                match start_once(&project_root, &data_dir, next_gen, tx.clone()) {
                    Ok((managed, rt, nav_url)) => {
                        engine.on_start_succeeded(next_gen);
                        current_child = Some(managed);
                        active_rt = Some(rt.clone());
                        sync_shared(engine.phase, Some(rt));
                        navigate_and_show(&app, &nav_url);
                    }
                    Err(failure) => {
                        let effect = engine.on_start_failed(
                            next_gen,
                            failure.reason,
                            "人机工作室后端启动失败".to_string(),
                            failure.message,
                            false,
                        );
                        sync_shared(engine.phase, None);
                        apply_effect(effect, &app, &tx);
                    }
                }
            }

            BackendCmd::ChildExited {
                generation: exited_gen,
                exit_code,
            } => {
                let uptime = if current_child
                    .as_ref()
                    .is_some_and(|c| c.generation == exited_gen)
                {
                    current_child = None;
                    active_rt.take().map(|r| r.started_at.elapsed())
                } else {
                    None
                };

                let effect = engine.on_child_exited(exited_gen, exit_code, uptime);
                match effect {
                    LifecycleEffect::StartGeneration {
                        generation: restart_gen,
                    } => {
                        sync_shared(engine.phase, None);
                        match start_once(&project_root, &data_dir, restart_gen, tx.clone()) {
                            Ok((managed, rt, nav_url)) => {
                                engine.on_start_succeeded(restart_gen);
                                current_child = Some(managed);
                                active_rt = Some(rt.clone());
                                sync_shared(engine.phase, Some(rt));
                                navigate_and_show(&app, &nav_url);
                            }
                            Err(failure) => {
                                let fail_effect = engine.on_start_failed(
                                    restart_gen,
                                    failure.reason,
                                    "后端重启失败".to_string(),
                                    failure.message,
                                    false,
                                );
                                sync_shared(engine.phase, None);
                                apply_effect(fail_effect, &app, &tx);
                            }
                        }
                    }
                    other => {
                        sync_shared(engine.phase, active_rt.clone());
                        apply_effect(other, &app, &tx);
                    }
                }
            }

            BackendCmd::DelayedCrashRestart {
                generation: scheduled_gen,
            } => {
                let Some(next_gen) = engine.on_delayed_crash_restart(scheduled_gen) else {
                    continue;
                };
                match start_once(&project_root, &data_dir, next_gen, tx.clone()) {
                    Ok((managed, rt, nav_url)) => {
                        engine.on_start_succeeded(next_gen);
                        current_child = Some(managed);
                        active_rt = Some(rt.clone());
                        sync_shared(engine.phase, Some(rt));
                        navigate_and_show(&app, &nav_url);
                    }
                    Err(failure) => {
                        let effect = engine.on_start_failed(
                            next_gen,
                            failure.reason,
                            "后端服务重启失败".to_string(),
                            failure.message,
                            true,
                        );
                        sync_shared(engine.phase, None);
                        apply_effect(effect, &app, &tx);
                    }
                }
            }

            BackendCmd::Shutdown { ack } => {
                let has_child = current_child.is_some();
                engine.on_shutdown(has_child);
                sync_shared(engine.phase, None);
                if let Some(mut child) = current_child.take() {
                    terminate_managed_child(&mut child, active_rt.as_ref());
                }
                active_rt = None;
                engine.on_shutdown_complete();
                sync_shared(engine.phase, None);
                let _ = ack.send(());
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;
    use std::net::TcpListener;

    fn spawn_one_shot_http_server<F>(handler: F) -> (u16, thread::JoinHandle<String>)
    where
        F: FnOnce(u16, &mut std::net::TcpStream) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind loopback test server");
        let port = listener.local_addr().expect("local addr").port();
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept client");
            let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
            let mut buf = [0u8; 4096];
            let mut req = String::new();
            loop {
                match stream.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        req.push_str(&String::from_utf8_lossy(&buf[..n]));
                        if req.contains("\r\n\r\n") {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
            handler(port, &mut stream);
            req
        });
        (port, handle)
    }

    fn sample_ready(port: u16, pid: u32, boot_id: &str) -> ReadyEvent {
        ReadyEvent {
            event: "ready".to_string(),
            service: SERVICE_NAME.to_string(),
            version: "0.1.7".to_string(),
            mode: "desktop".to_string(),
            pid,
            port,
            boot_id: boot_id.to_string(),
        }
    }

    #[test]
    fn loopback_http_accepts_content_length_and_sends_instance_token() {
        let token = "tok_test_0123456789abcdef";
        let (port, handle) = spawn_one_shot_http_server(|p, stream| {
            let body = format!(
                r#"{{"ok":true,"ready":true,"service":"{SERVICE_NAME}","version":"0.1.7","mode":"desktop","pid":4242,"port":{p},"bootId":"boot_cl"}}"#
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let ready = sample_ready(port, 4242, "boot_cl");
        verify_backend_health(&ready, 4242, token).expect("content-length health check succeeds");
        let req = handle.join().expect("server thread joined");
        assert!(req.to_ascii_lowercase().contains(&format!("x-instance-token: {token}")));
    }

    #[test]
    fn loopback_http_decodes_chunked_transfer_encoding() {
        let (port, handle) = spawn_one_shot_http_server(|p, stream| {
            let part1 = format!(r#"{{"ok":true,"ready":true,"service":"{SERVICE_NAME}","#);
            let part2 = format!(
                r#""version":"0.1.7","mode":"desktop","pid":7331,"port":{p},"bootId":"boot_chunked"}}"#
            );
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n{:x}\r\n{part1}\r\n{:x}\r\n{part2}\r\n0\r\n\r\n",
                part1.len(),
                part2.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let ready = sample_ready(port, 7331, "boot_chunked");
        verify_backend_health(&ready, 7331, "tok_chunked").expect("chunked health check succeeds");
        let _ = handle.join();
    }

    #[test]
    fn loopback_http_rejects_redirect_status() {
        let (port, handle) = spawn_one_shot_http_server(|_, stream| {
            let resp = "HTTP/1.1 302 Found\r\nLocation: http://127.0.0.1:9/evil\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            let _ = stream.write_all(resp.as_bytes());
        });

        let err = loopback_http_json(
            port,
            "GET",
            "/api/health",
            "tok_redir",
            None,
            Duration::from_secs(2),
        )
        .expect_err("redirect must be rejected");
        assert!(err.contains("重定向"), "unexpected error: {err}");
        let _ = handle.join();
    }

    #[test]
    fn loopback_http_handles_timeout() {
        let (port, handle) = spawn_one_shot_http_server(|_, _stream| {
            thread::sleep(Duration::from_millis(600));
        });

        let start = Instant::now();
        let err = loopback_http_json(
            port,
            "GET",
            "/api/health",
            "tok_timeout",
            None,
            Duration::from_millis(150),
        )
        .expect_err("slow server must time out");
        assert!(start.elapsed() < Duration::from_secs(2));
        assert!(err.contains("超时"), "unexpected error: {err}");
        let _ = handle.join();
    }

    #[test]
    fn loopback_http_returns_non_200_and_health_rejects() {
        let (port, handle) = spawn_one_shot_http_server(|_, stream| {
            let body = r#"{"ok":false,"error":"denied"}"#;
            let resp = format!(
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let (status, body) = loopback_http_json(
            port,
            "POST",
            "/api/desktop/ticket",
            "tok_500",
            Some("{}"),
            Duration::from_secs(2),
        )
        .expect("non-200 status returned cleanly");
        assert_eq!(status, 500);
        assert!(body.contains("denied"));
        let _ = handle.join();
    }

    #[test]
    fn loopback_http_health_rejects_malformed_json() {
        let (port, handle) = spawn_one_shot_http_server(|_, stream| {
            let body = "{not-valid-json";
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let ready = sample_ready(port, 123, "boot_badjson");
        let err = verify_backend_health(&ready, 123, "tok_badjson")
            .expect_err("malformed json must fail");
        assert!(err.contains("解析 /api/health 响应失败"), "unexpected error: {err}");
        let _ = handle.join();
    }

    #[test]
    fn loopback_http_rejects_oversized_response_body() {
        let (port, handle) = spawn_one_shot_http_server(|_, stream| {
            let body = "x".repeat(2048);
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = stream.write_all(resp.as_bytes());
        });

        let err = loopback_http_json_with_limit(
            port,
            "GET",
            "/api/health",
            "tok_big",
            None,
            Duration::from_secs(2),
            128,
        )
        .expect_err("oversized body must be rejected");
        assert!(
            err.contains("安全上限") || err.contains("128"),
            "unexpected error: {err}"
        );
        let _ = handle.join();
    }

    #[test]
    fn sanitize_log_line_redacts_tokens_and_tickets() {
        let raw = "err tok_abc123 ticket=dtk_secret999 sess=dsess_xyz789";
        let safe = sanitize_log_line(raw, "tok_abc123");
        assert!(!safe.contains("tok_abc123"));
        assert!(!safe.contains("dtk_secret999"));
        assert!(!safe.contains("dsess_xyz789"));
        assert!(safe.contains("[REDACTED_TOKEN]"));
        assert!(safe.contains("dtk_[REDACTED]"));
        assert!(safe.contains("dsess_[REDACTED]"));
    }

    #[test]
    fn lifecycle_ignores_late_exit_after_health_failure_and_preserves_error() {
        let mut engine = LifecycleEngine::new();
        assert_eq!(engine.begin_start_or_retry(false), Some(1));

        let real_err = "后端健康核验失败：模拟 chunked 故障".to_string();
        let eff = engine.on_start_failed(
            1,
            IntentionalStopReason::HealthCheckFailed,
            "人机工作室后端启动失败".to_string(),
            real_err.clone(),
            false,
        );
        assert!(matches!(eff, LifecycleEffect::ShowError { allow_retry: true, .. }));
        assert_eq!(engine.phase, BackendPhase::Failed);
        assert_eq!(engine.crash_retries, 0);

        // Late exit code 0 from intentionally killed child must NOT trigger backoff or overwrite error
        assert_eq!(
            engine.on_child_exited(1, Some(0), None),
            LifecycleEffect::Ignore
        );
        assert_eq!(engine.phase, BackendPhase::Failed);
        assert_eq!(engine.crash_retries, 0);
        assert_eq!(
            engine.last_error.as_ref().map(|(_, d)| d.as_str()),
            Some(real_err.as_str())
        );

        // Manual retry starts clean generation 2 and ignores stray generation 1 exits
        assert_eq!(engine.begin_start_or_retry(false), Some(2));
        assert_eq!(engine.phase, BackendPhase::Starting);
        engine.on_start_succeeded(2);
        assert_eq!(engine.phase, BackendPhase::Running);
        assert_eq!(engine.last_error, None);
        assert_eq!(
            engine.on_child_exited(1, Some(1), None),
            LifecycleEffect::Ignore
        );
        assert_eq!(engine.phase, BackendPhase::Running);
    }

    #[test]
    fn lifecycle_suppresses_exit_for_timeout_and_ticket_failures_and_keeps_failed_locked() {
        for reason in [
            IntentionalStopReason::HandshakeTimeout,
            IntentionalStopReason::TicketRequestFailed,
        ] {
            let mut engine = LifecycleEngine::new();
            assert_eq!(engine.begin_start_or_retry(false), Some(1));
            let _ = engine.on_start_failed(1, reason, "fail".to_string(), "detail".to_string(), false);
            assert_eq!(engine.on_child_exited(1, Some(0), None), LifecycleEffect::Ignore);
            assert_eq!(engine.on_child_exited(1, Some(1), None), LifecycleEffect::Ignore);
            assert_eq!(engine.phase, BackendPhase::Failed);
            assert_eq!(engine.crash_retries, 0);
        }
    }

    #[test]
    fn lifecycle_keeps_crash_backoff_graceful_stop_and_exit_75_restart() {
        let mut engine = LifecycleEngine::new();
        assert_eq!(engine.begin_start_or_retry(false), Some(1));
        engine.on_start_succeeded(1);

        // Exit 75 triggers immediate restart generation without consuming retries
        assert_eq!(
            engine.on_child_exited(1, Some(RESTART_EXIT_CODE), Some(Duration::from_secs(5))),
            LifecycleEffect::StartGeneration { generation: 2 }
        );
        engine.on_start_succeeded(2);
        assert_eq!(engine.crash_retries, 0);

        // Unexpected crashes use 1s, 2s, 4s backoff then enter Failed
        assert_eq!(
            engine.on_child_exited(2, Some(1), Some(Duration::from_secs(2))),
            LifecycleEffect::ScheduleDelayedRestart {
                generation: 2,
                delay_secs: 1,
            }
        );
        assert_eq!(engine.on_delayed_crash_restart(2), Some(3));
        assert_eq!(
            engine.on_child_exited(3, Some(1), None),
            LifecycleEffect::ScheduleDelayedRestart {
                generation: 3,
                delay_secs: 2,
            }
        );
        assert_eq!(engine.on_delayed_crash_restart(3), Some(4));
        assert_eq!(
            engine.on_child_exited(4, Some(1), None),
            LifecycleEffect::ScheduleDelayedRestart {
                generation: 4,
                delay_secs: 4,
            }
        );
        assert_eq!(engine.on_delayed_crash_restart(4), Some(5));
        assert!(matches!(
            engine.on_child_exited(5, Some(1), None),
            LifecycleEffect::ShowError { .. }
        ));
        assert_eq!(engine.phase, BackendPhase::Failed);

        // Graceful exit 0 while Running transitions cleanly to Stopped
        let mut graceful = LifecycleEngine::new();
        assert_eq!(graceful.begin_start_or_retry(false), Some(1));
        graceful.on_start_succeeded(1);
        assert_eq!(
            graceful.on_child_exited(1, Some(0), Some(Duration::from_secs(10))),
            LifecycleEffect::Ignore
        );
        assert_eq!(graceful.phase, BackendPhase::Stopped);
    }
}
