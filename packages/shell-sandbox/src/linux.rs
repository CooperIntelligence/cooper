use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::Deserialize;

use crate::runner::{validate_request, Prepared};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Request {
    protocol: u32,
    argv: Vec<String>,
    cwd: String,
    env: Vec<(String, String)>,
    timeout_ms: u32,
    read_only: Vec<String>,
    read_write: Vec<String>,
    denied: Vec<String>,
    network: bool,
    #[serde(default)]
    network_proxy: Option<NetworkProxy>,
    #[serde(default)]
    devices: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NetworkProxy {
    socket_path: String,
    helper_path: String,
}

pub fn prepare(request: Request) -> Result<Prepared, String> {
    validate_request(request.protocol, request.timeout_ms, &request.cwd)?;
    if !request
        .argv
        .first()
        .is_some_and(|arg| Path::new(arg).is_absolute())
        || request.argv.iter().any(|arg| arg.contains('\0'))
    {
        return Err("Unsupported sandbox command.".into());
    }

    let mut args: Vec<String> = vec![
        "--die-with-parent".into(),
        "--new-session".into(),
        "--unshare-all".into(),
    ];
    // `--share-net` is only valid together with `--unshare-all`; it is how a
    // legacy per-command network grant keeps the host network namespace. A
    // network proxy instead keeps the private namespace and exposes only a
    // Unix socket, so direct egress stays impossible.
    let proxied = request.network_proxy.is_some();
    if request.network && proxied {
        return Err("A sandbox request cannot combine direct network access with a proxy.".into());
    }
    if request.network {
        args.push("--share-net".into());
    }

    for path in ["/usr", "/bin", "/lib", "/lib64", "/etc"] {
        push_ro_bind(&mut args, "--ro-bind-try", path);
    }
    if request.network {
        // /etc/resolv.conf is commonly a symlink (WSL points at
        // /mnt/wsl/resolv.conf, systemd at /run/systemd/resolve/...). Recreate
        // the target's parent directories and bind the resolved file so DNS
        // works without mounting all of /mnt or /run.
        if let Ok(resolved) = fs::canonicalize("/etc/resolv.conf") {
            let resolved = resolved.to_string_lossy().into_owned();
            if resolved != "/etc/resolv.conf" {
                if let Some(parent) = Path::new(&resolved).parent() {
                    for ancestor in parent.ancestors().collect::<Vec<_>>().into_iter().rev() {
                        let ancestor = ancestor.to_string_lossy();
                        if ancestor != "/" && !ancestor.is_empty() {
                            args.extend(["--dir".into(), ancestor.into_owned()]);
                        }
                    }
                }
                push_bind(&mut args, "--ro-bind", &resolved);
            }
        }
    }
    args.extend(["--dev".into(), "/dev".into()]);
    args.extend(["--proc".into(), "/proc".into()]);
    args.extend(["--tmpfs".into(), "/tmp".into()]);
    // CUDA/PyTorch use shared memory; a private tmpfs keeps it out of the host.
    args.extend(["--tmpfs".into(), "/dev/shm".into()]);

    let mut mounted = HashSet::new();
    for path in &request.read_write {
        if !Path::new(path).exists() {
            return Err(format!("Writable path does not exist: {path}"));
        }
        if mounted.insert(format!("rw:{path}")) {
            push_bind(&mut args, "--bind", path);
        }
    }
    for path in &request.read_only {
        if !Path::new(path).exists() {
            // `.git/hooks` and `.git/config` are optional until the repo is
            // initialized; the host passes them as read-only when present.
            continue;
        }
        if mounted.insert(format!("ro:{path}")) {
            push_bind(&mut args, "--ro-bind", path);
        }
    }

    let mut cleanup: Option<PathBuf> = None;
    if request.denied.iter().any(|path| Path::new(path).exists()) {
        let mask = mask_root()?;
        fs::create_dir_all(mask.join("empty"))
            .map_err(|err| format!("Could not prepare denied-path mask: {err}"))?;
        fs::write(mask.join("empty-file"), b"")
            .map_err(|err| format!("Could not prepare denied-path mask: {err}"))?;
        for path in &request.denied {
            let candidate = Path::new(path);
            if !candidate.exists() {
                continue;
            }
            let source = if candidate.is_dir() {
                mask.join("empty")
            } else {
                mask.join("empty-file")
            };
            args.push("--ro-bind".into());
            args.push(source.to_string_lossy().into_owned());
            args.push(path.clone());
        }
        cleanup = Some(mask);
    }

    for device in &request.devices {
        if Path::new(device).exists() {
            // `--dev-bind` is the whole point of bypassing MXC: its bubblewrap
            // backend only emits `--dev`, so GPU device nodes were invisible.
            push_bind(&mut args, "--dev-bind-try", device);
        }
    }

    let mut argv = request.argv.clone();
    if let Some(proxy) = &request.network_proxy {
        if !Path::new(&proxy.helper_path).is_file() {
            return Err(format!("Sandbox bridge is missing: {}", proxy.helper_path));
        }
        if !Path::new(&proxy.socket_path).exists() {
            return Err(format!("Network proxy socket is missing: {}", proxy.socket_path));
        }
        args.extend(["--dir".into(), "/cooper".into()]);
        push_bind_to(&mut args, "--ro-bind", &proxy.helper_path, "/cooper/sandbox-helper");
        push_bind_to(&mut args, "--ro-bind", &proxy.socket_path, "/cooper/proxy.sock");
        argv = vec![
            "/cooper/sandbox-helper".into(),
            "--network-bridge".into(),
            "/cooper/proxy.sock".into(),
            "--".into(),
        ];
        argv.extend(request.argv.iter().cloned());
    }

    args.extend(["--chdir".into(), request.cwd]);
    args.push("--clearenv".into());
    for (key, value) in &request.env {
        if key.contains('\0') || value.contains('\0') {
            return Err("Invalid sandbox environment.".into());
        }
        args.extend(["--setenv".into(), key.clone(), value.clone()]);
    }
    args.push("--".into());
    args.extend(argv);

    Ok(Prepared {
        program: "bwrap".into(),
        args,
        timeout_ms: request.timeout_ms,
        cleanup,
    })
}

fn push_bind(args: &mut Vec<String>, flag: &str, path: &str) {
    args.push(flag.into());
    args.push(path.into());
    args.push(path.into());
}

fn push_ro_bind(args: &mut Vec<String>, flag: &str, path: &str) {
    push_bind(args, flag, path);
}

fn push_bind_to(args: &mut Vec<String>, flag: &str, source: &str, target: &str) {
    args.push(flag.into());
    args.push(source.into());
    args.push(target.into());
}

fn mask_root() -> Result<PathBuf, String> {
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    let path = std::env::temp_dir().join(format!(
        "cooper-sandbox-mask-{}-{stamp}",
        std::process::id()
    ));
    fs::create_dir_all(&path)
        .map_err(|err| format!("Could not create denied-path mask: {err}"))?;
    Ok(path)
}
