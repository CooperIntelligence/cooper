#![forbid(unsafe_code)]

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod runner;

#[cfg(target_os = "linux")]
fn probe() -> serde_json::Value {
    let available = std::process::Command::new("bwrap")
        .arg("--version")
        .output()
        .map(|output| output.status.success())
        .unwrap_or(false);
    if available {
        serde_json::json!({
            "isSupported": true,
            "reason": null,
            "availableMethods": ["bubblewrap"],
            "bubblewrapNetwork": {
                "proxyEnforcement": "unsupported",
                "warnings": [
                    "Direct bubblewrap backend: network is all-or-nothing per command; there is no proxy or domain filtering."
                ]
            }
        })
    } else {
        serde_json::json!({
            "isSupported": false,
            "reason": "bubblewrap (bwrap) was not found on PATH",
            "availableMethods": []
        })
    }
}

fn main() {
    #[cfg(target_os = "linux")]
    {
        if std::env::args().nth(1).as_deref() == Some("--probe") {
            println!("{}", probe());
            return;
        }
        runner::main(linux::prepare);
    }
    #[cfg(not(target_os = "linux"))]
    {
        eprintln!("The Cooper shell sandbox supports Linux.");
        std::process::exit(1);
    }
}
