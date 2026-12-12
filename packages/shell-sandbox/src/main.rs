#![forbid(unsafe_code)]

#[cfg(target_os = "linux")]
mod linux;
#[cfg(target_os = "linux")]
mod runner;

fn main() {
    #[cfg(target_os = "linux")]
    {
        if std::env::args().nth(1).as_deref() == Some("--probe") {
            let support = mxc_sdk::v1::platform_support();
            let reply = serde_json::to_string(&support)
                .expect("serializing platform support should not fail");
            println!("{reply}");
            return;
        }
        runner::main(linux::request, "Linux MXC Bubblewrap");
    }
    #[cfg(not(target_os = "linux"))]
    {
        eprintln!("The Cooper shell sandbox supports Linux.");
        std::process::exit(1);
    }
}
