use std::fs;
use std::io::{self, BufRead, BufReader, Read};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde::{Serialize, de::DeserializeOwned};

const PROTOCOL: u32 = 1;
const MAX_REQUEST_BYTES: u64 = 512 * 1024;
const MAX_OUTPUT_BYTES: usize = 32 * 1024;

pub struct Prepared {
    pub program: String,
    pub args: Vec<String>,
    pub timeout_ms: u32,
    pub cleanup: Option<PathBuf>,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "kebab-case")]
enum Reply {
    Exited {
        code: i32,
        stdout: String,
        stderr: String,
    },
    TimedOut {
        stdout: String,
        stderr: String,
    },
    Cancelled,
    Error {
        message: String,
    },
}

struct Cleanup(Option<PathBuf>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        if let Some(path) = &self.0 {
            let _ = fs::remove_dir_all(path);
        }
    }
}

pub fn validate_request(protocol: u32, timeout_ms: u32, cwd: &str) -> Result<(), String> {
    if protocol != PROTOCOL
        || !(1_000..=600_000).contains(&timeout_ms)
        || !Path::new(cwd).is_absolute()
    {
        return Err("Unsupported sandbox request.".into());
    }
    Ok(())
}

pub fn main<T: DeserializeOwned>(prepare: fn(T) -> Result<Prepared, String>) {
    let reply = execute(prepare).unwrap_or_else(|message| Reply::Error { message });
    if serde_json::to_writer(io::stdout().lock(), &reply).is_err() {
        std::process::exit(1);
    }
}

fn execute<T: DeserializeOwned>(
    prepare: fn(T) -> Result<Prepared, String>,
) -> Result<Reply, String> {
    let mut control = BufReader::new(io::stdin());
    let mut line = String::new();
    control
        .by_ref()
        .take(MAX_REQUEST_BYTES)
        .read_line(&mut line)
        .map_err(|err| format!("Could not read the sandbox request: {err}"))?;
    if !line.ends_with('\n') {
        return Err("Sandbox request is incomplete or too large.".into());
    }
    let request =
        serde_json::from_str(&line).map_err(|_| "Invalid sandbox request.".to_string())?;
    let Prepared {
        program,
        args,
        timeout_ms,
        cleanup,
    } = prepare(request)?;
    let _cleanup = Cleanup(cleanup);
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.into());

    let (cancel, cancelled) = mpsc::channel();
    thread::spawn(move || {
        // The parent holds this pipe open. EOF also handles a parent crash.
        let _ = control.read(&mut [0_u8; 1]);
        let _ = cancel.send(());
    });

    let mut command = Command::new(&program);
    command
        .args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = command
        .spawn()
        .map_err(|err| format!("Could not start the bubblewrap sandbox: {err}"))?;
    let stdout = child.stdout.take().map(capture);
    let stderr = child.stderr.take().map(capture);

    let result = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Ok(Wait::Exited(status.code().unwrap_or(-1))),
            Ok(None) => {}
            Err(err) => break Err(format!("Could not wait for the sandbox: {err}")),
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            child
                .kill()
                .map_err(|err| format!("Could not stop the timed-out sandbox: {err}"))?;
            let _ = child.wait();
            break Ok(Wait::TimedOut);
        }
        if cancelled.recv_timeout(remaining.min(Duration::from_millis(25)))
            != Err(mpsc::RecvTimeoutError::Timeout)
        {
            child
                .kill()
                .map_err(|err| format!("Could not cancel the sandbox: {err}"))?;
            let _ = child.wait();
            return Ok(Reply::Cancelled);
        }
    };
    // Dropping the child closes any remaining pipes held by descendants.
    drop(child);
    let stdout = stdout
        .map(|handle| handle.join().unwrap_or_default())
        .unwrap_or_default();
    let stderr = stderr
        .map(|handle| handle.join().unwrap_or_default())
        .unwrap_or_default();
    match result? {
        Wait::Exited(code) => Ok(Reply::Exited {
            code,
            stdout,
            stderr,
        }),
        Wait::TimedOut => Ok(Reply::TimedOut { stdout, stderr }),
    }
}

enum Wait {
    Exited(i32),
    TimedOut,
}

fn capture<R: Read + Send + 'static>(mut stream: R) -> thread::JoinHandle<String> {
    thread::spawn(move || {
        let mut output = Vec::new();
        let mut chunk = [0; 8192];
        while let Ok(size @ 1..) = stream.read(&mut chunk) {
            let excess = (output.len() + size).saturating_sub(MAX_OUTPUT_BYTES);
            output.drain(..excess);
            output.extend_from_slice(&chunk[..size]);
        }
        String::from_utf8_lossy(&output).into_owned()
    })
}
