use std::path::Path;
use std::sync::Arc;

const APP_ID: &str = "io.github.luobeiowo.human-ai-studio";

fn fnv1a64(input: &str) -> u64 {
    let mut hash: u64 = 0xcbf29ce484222325;
    for b in input.as_bytes() {
        hash ^= *b as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn current_user_key() -> String {
    #[cfg(target_os = "windows")]
    {
        std::env::var("USERNAME")
            .unwrap_or_else(|_| "user".to_string())
            .to_lowercase()
    }
    #[cfg(unix)]
    {
        unsafe { format!("uid{}", libc::getuid()) }
    }
}

pub fn build_instance_scope_key(data_dir: &Path) -> String {
    let canonical = std::fs::canonicalize(data_dir).unwrap_or_else(|_| data_dir.to_path_buf());
    let norm = canonical.to_string_lossy().to_lowercase();
    let user = current_user_key();
    let combined = format!("{APP_ID}|{user}|{norm}");
    format!("{:016x}", fnv1a64(&combined))
}

pub struct SingleInstanceGuard {
    #[cfg(unix)]
    socket_path: std::path::PathBuf,
}

#[cfg(unix)]
impl Drop for SingleInstanceGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.socket_path);
    }
}

pub enum AcquireOutcome {
    Primary(SingleInstanceGuard),
    AlreadyRunning,
}

/// Acquire single-instance ownership scoped to (current user + app_id + canonical data_dir).
/// If another instance already owns the scope, sends a WAKE signal to restore its window.
pub fn acquire_or_wake<F>(data_dir: &Path, on_wake: F) -> Result<AcquireOutcome, String>
where
    F: Fn() + Send + Sync + 'static,
{
    let scope_key = build_instance_scope_key(data_dir);
    let wake_cb = Arc::new(on_wake);

    #[cfg(target_os = "windows")]
    {
        acquire_or_wake_windows(&scope_key, wake_cb)
    }

    #[cfg(unix)]
    {
        acquire_or_wake_unix(&scope_key, wake_cb)
    }
}

#[cfg(target_os = "windows")]
fn encode_wide_null(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(target_os = "windows")]
fn acquire_or_wake_windows(
    scope_key: &str,
    on_wake: Arc<dyn Fn() + Send + Sync>,
) -> Result<AcquireOutcome, String> {
    use std::ptr;
    use std::thread;
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, ERROR_ACCESS_DENIED, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
        GENERIC_WRITE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, ReadFile, WriteFile, FILE_FLAG_FIRST_PIPE_INSTANCE, OPEN_EXISTING,
        PIPE_ACCESS_INBOUND,
    };
    use windows_sys::Win32::System::Pipes::{
        ConnectNamedPipe, CreateNamedPipeW, DisconnectNamedPipe, PIPE_READMODE_BYTE,
        PIPE_REJECT_REMOTE_CLIENTS, PIPE_TYPE_BYTE, PIPE_WAIT,
    };

    let pipe_name = format!(r"\\.\pipe\human-ai-studio-{scope_key}");
    let wide_name = encode_wide_null(&pipe_name);

    let create_pipe = |first_instance: bool| unsafe {
        let open_mode = if first_instance {
            PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE
        } else {
            PIPE_ACCESS_INBOUND
        };
        CreateNamedPipeW(
            wide_name.as_ptr(),
            open_mode,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
            1,
            256,
            256,
            0,
            ptr::null(),
        )
    };

    let handle = create_pipe(true);
    if handle == INVALID_HANDLE_VALUE {
        let err = unsafe { GetLastError() };
        if err == ERROR_ACCESS_DENIED || err == ERROR_PIPE_BUSY {
            // Another instance for this user + data_dir already owns the pipe -> send WAKE
            let client = unsafe {
                CreateFileW(
                    wide_name.as_ptr(),
                    GENERIC_WRITE,
                    0,
                    ptr::null(),
                    OPEN_EXISTING,
                    0,
                    ptr::null_mut(),
                )
            };
            if client != INVALID_HANDLE_VALUE {
                let msg = b"WAKE\n";
                let mut written: u32 = 0;
                unsafe {
                    let _ = WriteFile(
                        client,
                        msg.as_ptr(),
                        msg.len() as u32,
                        &mut written,
                        ptr::null_mut(),
                    );
                    let _ = CloseHandle(client);
                }
            }
            return Ok(AcquireOutcome::AlreadyRunning);
        }
        return Err(format!("创建单实例命名管道失败 (Win32 error {err})"));
    }

    let handle_raw = handle as usize;
    thread::spawn(move || {
        let pipe_handle = handle_raw as windows_sys::Win32::Foundation::HANDLE;
        let mut buf = [0u8; 64];
        loop {
            let connected = unsafe { ConnectNamedPipe(pipe_handle, ptr::null_mut()) };
            if connected != 0 || unsafe { GetLastError() } == ERROR_PIPE_CONNECTED {
                let mut bytes_read: u32 = 0;
                let ok = unsafe {
                    ReadFile(
                        pipe_handle,
                        buf.as_mut_ptr(),
                        buf.len() as u32,
                        &mut bytes_read,
                        ptr::null_mut(),
                    )
                };
                if ok != 0 && bytes_read > 0 {
                    let cmd = String::from_utf8_lossy(&buf[..bytes_read as usize]);
                    if cmd.trim() == "WAKE" {
                        on_wake();
                    }
                }
                unsafe {
                    let _ = DisconnectNamedPipe(pipe_handle);
                }
            } else {
                thread::sleep(std::time::Duration::from_millis(200));
            }
        }
    });

    Ok(AcquireOutcome::Primary(SingleInstanceGuard {}))
}

#[cfg(unix)]
fn acquire_or_wake_unix(
    scope_key: &str,
    on_wake: Arc<dyn Fn() + Send + Sync>,
) -> Result<AcquireOutcome, String> {
    use std::ffi::CString;
    use std::io::{Read, Write};
    use std::os::unix::fs::PermissionsExt;
    use std::os::unix::net::{UnixListener, UnixStream};
    use std::path::PathBuf;
    use std::thread;

    let runtime_base = std::env::var("XDG_RUNTIME_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|_| std::env::temp_dir().join(format!("human-ai-studio-{}", current_user_key())));
    let _ = std::fs::create_dir_all(&runtime_base);
    let _ = std::fs::set_permissions(&runtime_base, std::fs::Permissions::from_mode(0o700));
    let socket_path = runtime_base.join(format!("human-ai-studio-{scope_key}.sock"));

    if socket_path.exists() {
        if let Ok(mut stream) = UnixStream::connect(&socket_path) {
            let _ = stream.write_all(b"WAKE\n");
            let _ = stream.flush();
            return Ok(AcquireOutcome::AlreadyRunning);
        }
        let _ = std::fs::remove_file(&socket_path);
    }

    let listener = UnixListener::bind(&socket_path)
        .map_err(|e| format!("绑定单实例 Unix Socket 失败 ({}): {e}", socket_path.display()))?;
    if let Ok(c_path) = CString::new(socket_path.to_string_lossy().as_bytes()) {
        unsafe {
            libc::chmod(c_path.as_ptr(), 0o600);
        }
    }

    thread::spawn(move || {
        for incoming in listener.incoming() {
            if let Ok(mut stream) = incoming {
                let mut buf = [0u8; 64];
                if let Ok(n) = stream.read(&mut buf) {
                    let cmd = String::from_utf8_lossy(&buf[..n]);
                    if cmd.trim() == "WAKE" {
                        on_wake();
                    }
                }
            }
        }
    });

    Ok(AcquireOutcome::Primary(SingleInstanceGuard { socket_path }))
}
