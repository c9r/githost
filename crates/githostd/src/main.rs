//! githostd: githost's local runner. One process on a person's machine that does what githost
//! can't do from a server: start and wake agent sessions on the person's own Claude login, give
//! each a credential that works only here, and clean up after them. Everything else (identity,
//! grants, goals, delivery, the record) stays in githost. It holds no program state, so losing it
//! loses nothing: on restart it reconciles with githost.
//!
//! Commands:
//! - `githostd register --host <url> --name <name> [--capacity n]`: register this machine as the
//!   person's runner (person's token in `$GITHOST_TOKEN`); writes `<home>/config.json` and
//!   `<home>/runner-token`.
//! - `githostd join --host <url>`: use a runner registered on githost's web page (Settings →
//!   Runners → New runner). The runner token is read from stdin (pasted, or piped), so it never
//!   sits in shell history or the process list; it's checked with githost before anything is
//!   written; writes `<home>/config.json` (capacity from githost) and `<home>/runner-token`.
//! - `githostd --version`: its name and version, as it sends them to githost with every request.
//! - `githostd trust`: mark the agents' folder trusted in the person's Claude Code state file
//!   (`.claude.json`), which `claude --bg` requires; says what it changed and keeps a copy.
//!   `register` and `join` do it too, unless given `--no-trust`.
//! - `githostd run`: pull jobs and reconcile, in the foreground, until SIGINT/SIGTERM. Sessions keep
//!   running under Claude Code's own supervisor when it stops.
//! - `githostd container`: the same, as the main process of a container githost started for one
//!   agent. Configured by its environment; puts the agent's memory back first, saves it as it
//!   works, and exits when there's nothing to do (`config::Container`, `memory`).
//! - `githostd leave [--without-saving]`: take this computer off githost. Ends each agent's session
//!   as a stop does, saving its unpushed work to githost, then removes the computer with its own
//!   credential (`DELETE /api/runner`), then what githostd put here: the credential, its settings,
//!   and Claude Code's trust of the agents' folder. The agents' folders stay. Work it can't save
//!   stops it first, with the computer still joined; `--without-saving` only stops the sessions,
//!   and goes on if githost can't be reached. Refused while `githostd run` holds the same home.
//! - `githostd status`: sessions, folders and disk, from the runner's own record.
//! - `githostd credential <get|store|erase> --socket <path> --session <nonce>`: git's credential
//!   helper for a session (the session's settings name it).
//! - `githostd guard --rules <file>`: asked before each tool call of a session on a person's computer
//!   (walls.rs); exits 2 to refuse it.
//! - `githostd token --socket <path> --session <nonce>`: the session's MCP `headersHelper`.
//!
//! `--home <dir>` (or `$GITHOSTD_HOME`, default `~/.githostd`) holds config.json, runner-token,
//! state.json, records.jsonl, sessions/<id>/{settings,mcp}.json and, by default, agents/<login>/.

use githostd::{api, config, helper, runner};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_: libc::c_int) {
    STOP.store(true, Ordering::Relaxed);
}

/// The image's browsers (browsers/browsers.ts, where the image has it at GITHOSTD_BROWSERS), started
/// and kept running for the container's life. They have none of githostd's environment but what they
/// need, so nothing of the runner's reaches a page. What they print (Playwright's and Chrome's
/// output, a page's errors and console) is from the pages agents open, so it goes to
/// `<home>/browsers.log`, bounded, and never to githostd's own stdout and stderr, which count as
/// published.
fn browsers(home: &std::path::Path) {
    /// The most browsers.log holds.
    const LOG_LIMIT: u64 = 8 << 20;
    let Some(script) = std::env::var_os("GITHOSTD_BROWSERS") else {
        return;
    };
    let keep: Vec<(String, String)> = [
        "PATH",
        "HOME",
        "USER",
        "LANG",
        "TMPDIR",
        "PLAYWRIGHT_BROWSERS_PATH",
    ]
    .iter()
    .filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v)))
    .collect();
    let log_path = home.join("browsers.log");
    std::thread::spawn(move || {
        loop {
            let started = std::time::Instant::now();
            let log = githostd::util::Bounded::create(&log_path, LOG_LIMIT)
                .map(|b| std::sync::Arc::new(std::sync::Mutex::new(b)));
            let piped = |on: bool| {
                if on {
                    std::process::Stdio::piped()
                } else {
                    std::process::Stdio::null()
                }
            };
            let child = std::process::Command::new("node")
                .arg(&script)
                .env_clear()
                .envs(keep.iter().cloned())
                .stdin(std::process::Stdio::null())
                .stdout(piped(log.is_ok()))
                .stderr(piped(log.is_ok()))
                .spawn();
            let ended = child.and_then(|mut c| {
                if let Ok(log) = &log {
                    let outs: [Option<Box<dyn std::io::Read + Send>>; 2] = [
                        c.stdout
                            .take()
                            .map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
                        c.stderr
                            .take()
                            .map(|o| Box::new(o) as Box<dyn std::io::Read + Send>),
                    ];
                    for mut out in outs.into_iter().flatten() {
                        let log = log.clone();
                        std::thread::spawn(move || {
                            let mut buf = [0u8; 8192];
                            while let Ok(n) = out.read(&mut buf)
                                && n > 0
                            {
                                let mut l = log
                                    .lock()
                                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                                let _ = std::io::Write::write_all(&mut *l, &buf[..n]);
                            }
                        });
                    }
                }
                c.wait()
            });
            eprintln!("githostd: the browsers ended ({ended:?}); starting them again");
            // One that ends at once (a broken image) is tried each minute, not in a loop.
            if started.elapsed() < std::time::Duration::from_secs(10) {
                std::thread::sleep(std::time::Duration::from_secs(60));
            } else {
                std::thread::sleep(std::time::Duration::from_secs(1));
            }
        }
    });
}

fn die(m: impl std::fmt::Display) -> ! {
    eprintln!("githostd: {m}");
    std::process::exit(2)
}

/// One line from stdin; on a terminal, prompt on stderr and don't echo what's typed.
fn read_secret(prompt: &str) -> std::io::Result<String> {
    use std::io::{BufRead, Write};
    let tty = unsafe { libc::isatty(0) } == 1;
    let mut saved: libc::termios = unsafe { std::mem::zeroed() };
    if tty {
        eprint!("{prompt}");
        let _ = std::io::stderr().flush();
        if unsafe { libc::tcgetattr(0, &mut saved) } == 0 {
            let mut quiet = saved;
            quiet.c_lflag &= !libc::ECHO;
            unsafe { libc::tcsetattr(0, libc::TCSANOW, &quiet) };
        }
    }
    let mut line = String::new();
    let r = std::io::stdin().lock().read_line(&mut line);
    if tty {
        unsafe { libc::tcsetattr(0, libc::TCSANOW, &saved) };
        eprintln!();
    }
    r.map(|_| line.trim().to_string())
}

/// `githostd leave [--without-saving]`: end the agents' sessions here, saving their unpushed work to
/// githost, take this computer off githost, then take off what githostd put on it. The agents'
/// folders stay. With unsaved work it stops before taking anything off, names the work and where it
/// is, and leaves the computer joined. `--without-saving` only stops the sessions, and goes on when
/// githost can't be reached, saying that githost still lists the computer.
fn leave(home: &std::path::Path, without_saving: bool) {
    let _lock = match githostd::util::lock_home(home) {
        Ok(Some(l)) => l,
        Ok(None) => die(format!(
            "githostd is running with {}. Stop it first (Ctrl-C where it runs, or the service that \
             starts it), then run `githostd leave` again",
            home.display()
        )),
        Err(e) => die(format!("{}: {e}", home.join("githostd.lock").display())),
    };
    let cfg = config::Config::load(home).unwrap_or_else(|_| {
        die(format!(
            "this computer hasn't joined a githost with {} (no config.json there): nothing to leave",
            home.display()
        ))
    });
    let token = config::runner_token(home).unwrap_or_else(|e| die(e));
    let host = cfg.host().to_string();
    let root = cfg.root(home);
    let computers = format!("{host}/settings/runners");

    let r = runner::Runner::new(home.to_path_buf(), cfg, &token, None);
    let left = r.leave(!without_saving);
    for (agent, v) in &left.ended {
        let saved: Vec<String> = v["kept"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|k| k["result"] == "kept")
            .map(|k| {
                format!(
                    "{} to {}",
                    k["repo"].as_str().unwrap_or("."),
                    k["ref"].as_str().unwrap_or("its ended branch")
                )
            })
            .collect();
        match (without_saving, saved.is_empty()) {
            (true, _) => println!("stopped {agent}'s session"),
            (false, true) => {
                println!("ended {agent}'s session: all its work was already on githost")
            }
            (false, false) => println!(
                "ended {agent}'s session, and saved its unpushed work: {}",
                saved.join(", ")
            ),
        }
    }
    if !without_saving && !left.unsaved.is_empty() {
        eprintln!("\nNot leaving: some of the agents' work isn't saved to githost.");
        for u in &left.unsaved {
            eprintln!("  - {u}");
        }
        eprintln!(
            "\nThis computer is still on githost, and nothing of githostd's was taken off it. Push \
             that work to githost from each folder above, then run `githostd leave` again. Or run \
             `githostd leave --without-saving` to leave it where it is and go anyway."
        );
        std::process::exit(1);
    }
    if let Err(e) = &left.told {
        eprintln!(
            "githostd: githost didn't hear that these sessions ended ({e}); taking the computer \
             off ends them there too"
        );
    }

    let off = api::Client::new(&host, &token).leave();
    match &off {
        Ok(true) => println!("took this computer off {host}"),
        Ok(false) => {
            println!("this computer was already off {host}")
        }
        Err(e) if !without_saving => {
            eprintln!(
                "\nNot leaving: couldn't take this computer off githost ({e}).\nIts sessions are \
                 ended, and nothing of githostd's was taken off it. Run `githostd leave` again once \
                 {host} can be reached. Or run `githostd leave --without-saving`, which leaves \
                 without telling githost, then remove the computer at {computers}."
            );
            std::process::exit(1);
        }
        Err(e) => eprintln!("githostd: couldn't take this computer off githost ({e})"),
    }

    // What githostd put on the computer, but the agents' folders.
    match githostd::trust::untrust(
        &githostd::trust::state_file(),
        &root.canonicalize().unwrap_or(root.clone()),
    ) {
        Ok(githostd::trust::Outcome::Trusted { backup }) => println!(
            "Claude Code no longer trusts {} or the folders in it (in {}; the file as it was is in {})",
            root.display(),
            githostd::trust::state_file().display(),
            backup.display()
        ),
        Ok(githostd::trust::Outcome::Already) => {}
        Err(e) => eprintln!(
            "githostd: couldn't take back Claude Code's trust of {}: {e}",
            root.display()
        ),
    }
    for f in ["runner-token", "config.json", "state.json"] {
        let _ = std::fs::remove_file(home.join(f));
    }
    let _ = std::fs::remove_dir_all(home.join("sessions"));
    println!(
        "removed this computer's githost credential and settings from {}",
        home.display()
    );

    if off.is_err() {
        println!(
            "\ngithost still lists this computer, and its credential works until it's removed \
             there: remove it at {computers}."
        );
    }
    // Where, never a command: the agents' folder is the person's to set, and may be one of their own.
    println!(
        "\nThe agents' folders are still in {}, and githostd's log in {}. You can delete them once \
         you've kept what you want.",
        root.display(),
        home.display()
    );
}

fn main() {
    // Before anything else, and before any thread: no child of githostd may inherit the door's key.
    githostd::machine_door::take_key();
    githostd::secrets::take();
    let mut args: Vec<String> = std::env::args().skip(1).collect();
    let mut opt = |name: &str| -> Option<String> {
        let i = args.iter().position(|a| a == name)?;
        let v = args.get(i + 1).cloned();
        args.drain(i..(i + 2).min(args.len()));
        v
    };
    let home = config::home(opt("--home").map(PathBuf::from));
    let socket = opt("--socket");
    let nonce = opt("--session").or_else(|| std::env::var("GITHOST_SESSION").ok());
    let rules = opt("--rules").map(PathBuf::from);
    let host = opt("--host");
    let name = opt("--name");
    let capacity = opt("--capacity");
    let no_trust = args.iter().any(|a| a == "--no-trust");
    let without_saving = args.iter().any(|a| a == "--without-saving");
    args.retain(|a| a != "--no-trust" && a != "--without-saving");
    let trust = |cfg: &config::Config| {
        if no_trust {
            println!(
                "not changing Claude Code's trust (--no-trust): run `githostd trust` before the first start, or `claude` once in {} and accept its trust prompt",
                cfg.root(&home).display()
            );
        } else if let Err(e) = githostd::trust::trust_root(&cfg.root(&home)) {
            eprintln!("githostd: trusting the agents' folder: {e}");
        }
    };
    let cmd = args.first().cloned().unwrap_or_default();
    match cmd.as_str() {
        "--version" | "version" => println!("{}", githostd::util::USER_AGENT.replace('/', " ")),
        "credential" => {
            let (Some(s), Some(n)) = (socket, nonce) else {
                die("credential needs --socket and --session")
            };
            std::process::exit(helper::credential(
                args.get(1).map(String::as_str).unwrap_or("get"),
                &s,
                &n,
            ));
        }
        "token" => {
            let (Some(s), Some(n)) = (socket, nonce) else {
                die("token needs --socket and --session")
            };
            std::process::exit(helper::token(&s, &n));
        }
        "guard" => {
            let Some(rules) = rules else {
                die("guard needs --rules")
            };
            let mut call = Vec::new();
            let said = std::io::Read::read_to_end(&mut std::io::stdin().lock(), &mut call)
                .map_err(|e| e.to_string())
                .and_then(|_| githostd::walls::guard(&rules, &call));
            if let Err(why) = said {
                die(format!("refused: {why}"));
            }
        }
        "join" => {
            let host = host.unwrap_or_else(|| die("join needs --host <githost url>"));
            let token = read_secret("Paste the runner token githost showed you: ")
                .unwrap_or_else(|e| die(format!("reading the token: {e}")));
            if token.is_empty() {
                die("no token given: paste the runner token, or pipe it in");
            }
            let me = api::Client::new(&host, &token)
                .me()
                .unwrap_or_else(|e| die(format!("githost didn't accept that runner token: {e}")));
            std::fs::create_dir_all(&home).unwrap_or_else(|e| die(e));
            let mut cfg = config::Config::load(&home).unwrap_or_default();
            cfg.host = host;
            if me.capacity > 0 {
                cfg.capacity = me.capacity;
            }
            githostd::util::write_private(
                &home.join("config.json"),
                &serde_json::to_vec_pretty(&cfg).unwrap(),
            )
            .unwrap_or_else(|e| die(e));
            githostd::util::write_private(&home.join("runner-token"), token.as_bytes())
                .unwrap_or_else(|e| die(e));
            println!(
                "joined as runner {} ({}), capacity {}, on {}; config in {}",
                me.name,
                me.id,
                cfg.capacity,
                cfg.host(),
                home.display()
            );
            trust(&cfg);
            println!("start it with: githostd run");
        }
        "register" => {
            let host = host.unwrap_or_else(|| die("register needs --host <githost url>"));
            let name = name.unwrap_or_else(|| {
                std::process::Command::new("hostname")
                    .output()
                    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
                    .unwrap_or_else(|_| "local".into())
            });
            let capacity: usize = capacity
                .map(|c| {
                    c.parse()
                        .unwrap_or_else(|_| die("--capacity takes a number"))
                })
                .unwrap_or(4);
            let person = std::env::var("GITHOST_TOKEN")
                .unwrap_or_else(|_| die("set GITHOST_TOKEN to your githost token to register"));
            let (id, token) =
                api::Client::register(&host, &person, &name, capacity).unwrap_or_else(|e| die(e));
            std::fs::create_dir_all(&home).unwrap_or_else(|e| die(e));
            let mut cfg = config::Config::load(&home).unwrap_or_default();
            cfg.host = host;
            cfg.capacity = capacity;
            githostd::util::write_private(
                &home.join("config.json"),
                &serde_json::to_vec_pretty(&cfg).unwrap(),
            )
            .unwrap_or_else(|e| die(e));
            githostd::util::write_private(&home.join("runner-token"), token.as_bytes())
                .unwrap_or_else(|e| die(e));
            println!(
                "registered runner {id} ({name}) on {}; config in {}",
                cfg.host,
                home.display()
            );
            trust(&cfg);
        }
        "leave" => leave(&home, without_saving),
        "trust" => {
            let cfg = config::Config::load(&home).unwrap_or_default();
            githostd::trust::trust_root(&cfg.root(&home)).unwrap_or_else(|e| die(e));
        }
        "run" | "container" => {
            // One githostd per home: `leave` takes the same lock, so it never works beside this.
            let _lock = match githostd::util::lock_home(&home) {
                Ok(Some(l)) => l,
                Ok(None) => die(format!(
                    "another githostd is already running with {}",
                    home.display()
                )),
                Err(e) => die(format!("{}: {e}", home.join("githostd.lock").display())),
            };
            let token = config::runner_token(&home).unwrap_or_else(|e| die(e));
            let (cfg, memory) = if cmd == "run" {
                let mut cfg = config::Config::load(&home).unwrap_or_else(|e| die(e));
                if let Some(dir) = &cfg.plugin_dir {
                    // Someone who set it before githostd carried a plugin would go on with an old one.
                    eprintln!(
                        "githostd: using githost's plugin in {}, which config.json names, not the one githostd carries",
                        dir.display()
                    );
                } else {
                    let dir = githostd::plugin::put(&home)
                        .unwrap_or_else(|e| die(format!("writing githost's plugin: {e}")));
                    cfg.plugin_dir = Some(dir);
                }
                (cfg, None)
            } else {
                let cfg = config::Config::in_container(|k| std::env::var(k).ok())
                    .unwrap_or_else(|e| die(e));
                let memory = runner::remember(&home, &cfg, &token).unwrap_or_else(|e| die(e));
                browsers(&home);
                (cfg, Some(memory))
            };
            let r = runner::Runner::new(home, cfg, &token, memory);
            r.restore_behind();
            unsafe {
                libc::signal(libc::SIGINT, on_signal as *const () as libc::sighandler_t);
                libc::signal(libc::SIGTERM, on_signal as *const () as libc::sighandler_t);
            }
            let r2 = r.clone();
            std::thread::spawn(move || {
                while !STOP.load(Ordering::Relaxed) {
                    std::thread::sleep(std::time::Duration::from_millis(100));
                }
                r2.stop_by_signal();
            });
            r.run().unwrap_or_else(|e| die(e));
        }
        "status" => {
            let cfg = config::Config::load(&home).unwrap_or_else(|e| die(e));
            let st: runner::State = std::fs::read(home.join("state.json"))
                .ok()
                .and_then(|b| serde_json::from_slice(&b).ok())
                .unwrap_or_default();
            let root = cfg.root(&home);
            println!(
                "githost {} · capacity {} · {} free under {}",
                cfg.host(),
                cfg.capacity,
                githostd::disk::gib(githostd::disk::free(&root)),
                root.display()
            );
            for s in st.sessions.values() {
                println!(
                    "  {:<24} {:<8} session {} · {} · {}",
                    s.agent.login,
                    s.state,
                    s.session,
                    s.workdir.display(),
                    githostd::disk::gib(githostd::disk::size(&s.workdir))
                );
            }
            for (login, f) in &st.ended {
                println!(
                    "  {:<24} ended    {} · {} · work {}",
                    login,
                    f.workdir.display(),
                    githostd::disk::gib(githostd::disk::size(&f.workdir)),
                    if f.kept { "kept" } else { "NOT all kept" }
                );
            }
        }
        _ => die(
            "usage: githostd <register|join|trust|run|container|status|credential|token|guard|--version> [--home dir]; see the source's header",
        ),
    }
}
