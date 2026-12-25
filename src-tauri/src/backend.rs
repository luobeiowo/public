use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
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

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BackendPhase {
    Starting,
    Running,
    Restarting,
    Stopping,
    Stopped,
    Failed,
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

fn loopback_http_json(
    port: u16,
    method: &str,
    path: &str,
    instance_token: &str,
    body: Option<&str>,
    timeout: Duration,
) -> Result<(u16, String), String> {
    let addr: SocketAddr = format!("127.0.0.1:{port}")
        .parse()
        .map_err(|e| format!("无效回环地址: {e}"))?;
    let mut stream = TcpStream::connect_timeout(&addr, timeout)
        .map_err(|e| format!("连接 127.0.0.1:{port} 失败: {e}"))?;
    let _ = stream.set_read_timeout(Some(timeout));
    let _ = stream.set_write_timeout(Some(timeout));

    let payload = body.unwrap_or("");
    let mut req = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Instance-Token: {instance_token}\r\nConnection: close\r\n"
    );
    if !payload.is_empty() {
        req.push_str("Content-Type: application/json\r\n");
        req.push_str(&format!("Content-Length: {}\r\n", payload.len()));
    } else if method == "POST" {
        req.push_str("Content-Length: 0\r\n");
    }
    req.push_str("\r\n");
    req.push_str(payload);

    stream
        .write_all(req.as_bytes())
        .map_err(|e| format!("发送请求失败: {e}"))?;

    let mut raw = String::new();
    stream
        .read_to_string(&mut raw)
        .map_err(|e| format!("读取响应失败: {e}"))?;

    let (head, body_part) = raw
        .split_once("\r\n\r\n")
        .ok_or_else(|| "无效 HTTP 响应格式".to_string())?;
    let status_code = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .unwrap_or(0);
    Ok((status_code, body_part.to_string()))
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
    let parsed: HealthResponse =
        serde_json::from_str(&body).map_err(|e| format!("解析 /api/health 响应失败: {e}"))?;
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
    let parsed: TicketResponse =
        serde_json::from_str(&body).map_err(|e| format!("解析票据响应失败: {e}"))?;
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

fn run_control_loop(
    app: AppHandle,
    project_root: PathBuf,
    data_dir: PathBuf,
    tx: Sender<BackendCmd>,
    rx: Receiver<BackendCmd>,
    shared: Arc<Mutex<SharedSnapshot>>,
) {
    let mut phase = BackendPhase::Starting;
    let mut generation: u64 = 0;
    let mut crash_retries: u32 = 0;
    let mut current_child: Option<ManagedChild> = None;
    let mut active_rt: Option<ActiveRuntime> = None;

    let sync_shared = |p: BackendPhase, rt: Option<ActiveRuntime>| {
        if let Ok(mut s) = shared.lock() {
            s.phase = p;
            s.active = rt;
        }
    };

    let start_once = |next_gen: u64,
                      phase_ref: &mut BackendPhase,
                      child_ref: &mut Option<ManagedChild>,
                      rt_ref: &mut Option<ActiveRuntime>|
     -> Result<(), String> {
        let token = generate_random_hex_token();
        let (mut managed, ready_rx) =
            spawn_managed_node(&project_root, &data_dir, next_gen, &token, tx.clone())?;
        let expected_pid = managed.pid;

        let ready = match ready_rx.recv_timeout(STARTUP_TIMEOUT) {
            Ok(evt) => evt,
            Err(_) => {
                terminate_managed_child(&mut managed, None);
                return Err("等待后端握手信号超时（15 秒）。请检查数据目录是否被占用或查看 logs/web-bridge.log。".to_string());
            }
        };

        if let Err(err) = verify_backend_health(&ready, expected_pid, &token) {
            terminate_managed_child(&mut managed, None);
            return Err(format!("后端健康核验失败：{err}"));
        }

        let ticket = match request_desktop_ticket(ready.port, &token) {
            Ok(t) => t,
            Err(err) => {
                terminate_managed_child(&mut managed, None);
                return Err(err);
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
        *phase_ref = BackendPhase::Running;
        *child_ref = Some(managed);
        *rt_ref = Some(rt.clone());
        sync_shared(BackendPhase::Running, Some(rt));

        let nav_url = format!("http://127.0.0.1:{}/?ticket={}", ready.port, ticket);
        navigate_and_show(&app, &nav_url);
        Ok(())
    };

    for cmd in rx {
        match cmd {
            BackendCmd::StartInitial | BackendCmd::ManualRetry => {
                if phase == BackendPhase::Stopping || phase == BackendPhase::Stopped {
                    continue;
                }
                if let Some(mut old) = current_child.take() {
                    terminate_managed_child(&mut old, active_rt.as_ref());
                }
                active_rt = None;
                crash_retries = 0;
                generation += 1;
                phase = BackendPhase::Starting;
                sync_shared(phase, None);
                if let Err(err) = start_once(generation, &mut phase, &mut current_child, &mut active_rt) {
                    phase = BackendPhase::Failed;
                    sync_shared(phase, None);
                    show_error_page(&app, "人机工作室后端启动失败", &err, true);
                }
            }

            BackendCmd::ChildExited {
                generation: exited_gen,
                exit_code,
            } => {
                // Strictly ignore stale events from superseded generations
                if exited_gen != generation {
                    continue;
                }
                let prev_started_at = active_rt.as_ref().map(|r| r.started_at);
                current_child = None;
                active_rt = None;

                if phase == BackendPhase::Stopping || phase == BackendPhase::Stopped {
                    phase = BackendPhase::Stopped;
                    sync_shared(phase, None);
                    continue;
                }

                // Exit code 75: desktop /api/restart requested -> respawn immediately
                if exit_code == Some(RESTART_EXIT_CODE) {
                    crash_retries = 0;
                    generation += 1;
                    phase = BackendPhase::Restarting;
                    sync_shared(phase, None);
                    if let Err(err) = start_once(generation, &mut phase, &mut current_child, &mut active_rt) {
                        phase = BackendPhase::Failed;
                        sync_shared(phase, None);
                        show_error_page(&app, "后端重启失败", &err, true);
                    }
                    continue;
                }

                // Exit code 0 while Running (e.g. user clicked shutdown in sidebar) -> do not resurrect
                if exit_code == Some(0) && phase == BackendPhase::Running {
                    phase = BackendPhase::Stopped;
                    sync_shared(phase, None);
                    continue;
                }

                // Unexpected crash -> exponential backoff up to MAX_CRASH_RETRIES
                if let Some(started) = prev_started_at {
                    if started.elapsed() >= STABLE_RUNTIME_RESET {
                        crash_retries = 0;
                    }
                }

                if crash_retries < MAX_CRASH_RETRIES {
                    crash_retries += 1;
                    let delay_secs = 1u64 << (crash_retries - 1); // 1s, 2s, 4s
                    phase = BackendPhase::Restarting;
                    sync_shared(phase, None);
                    let delay_tx = tx.clone();
                    let expected_gen = generation;
                    thread::spawn(move || {
                        thread::sleep(Duration::from_secs(delay_secs));
                        let _ = delay_tx.send(BackendCmd::DelayedCrashRestart {
                            generation: expected_gen,
                        });
                    });
                } else {
                    phase = BackendPhase::Failed;
                    sync_shared(phase, None);
                    show_error_page(
                        &app,
                        "后端服务异常退出且自动恢复已达上限",
                        &format!(
                            "本地 Node 后端意外退出（退出码 {:?}），已连续自动重试 {MAX_CRASH_RETRIES} 次均未恢复。请检查 logs/web-bridge.log 后点击下方按钮重试。",
                            exit_code
                        ),
                        true,
                    );
                }
            }

            BackendCmd::DelayedCrashRestart { generation: scheduled_gen } => {
                if scheduled_gen != generation || phase != BackendPhase::Restarting {
                    continue;
                }
                generation += 1;
                if let Err(err) = start_once(generation, &mut phase, &mut current_child, &mut active_rt) {
                    if crash_retries < MAX_CRASH_RETRIES {
                        crash_retries += 1;
                        let delay_secs = 1u64 << (crash_retries - 1);
                        let delay_tx = tx.clone();
                        let expected_gen = generation;
                        thread::spawn(move || {
                            thread::sleep(Duration::from_secs(delay_secs));
                            let _ = delay_tx.send(BackendCmd::DelayedCrashRestart {
                                generation: expected_gen,
                            });
                        });
                    } else {
                        phase = BackendPhase::Failed;
                        sync_shared(phase, None);
                        show_error_page(&app, "后端服务重启失败", &err, true);
                    }
                }
            }

            BackendCmd::Shutdown { ack } => {
                phase = BackendPhase::Stopping;
                sync_shared(phase, None);
                if let Some(mut child) = current_child.take() {
                    terminate_managed_child(&mut child, active_rt.as_ref());
                }
                active_rt = None;
                phase = BackendPhase::Stopped;
                sync_shared(phase, None);
                let _ = ack.send(());
                break;
            }
        }
    }
}
