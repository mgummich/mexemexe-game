//! MEXEMEXE! online WebSocket + HTTP server process entrypoint (`mexe-server`).

use mexe_server::transport::config::load_config_from_process_env;
use mexe_server::transport::http_ws::{run_cli_healthcheck, run_server};

fn main() {
    if std::env::args().skip(1).any(|a| a == "--healthcheck") {
        std::process::exit(run_cli_healthcheck());
    }

    let config = match load_config_from_process_env() {
        Ok(cfg) => cfg,
        Err(err) => {
            eprintln!("[config] {err}");
            std::process::exit(1);
        }
    };

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("tokio runtime");

    rt.block_on(run_server(config));
}
