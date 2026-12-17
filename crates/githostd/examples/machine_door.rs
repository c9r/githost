//! The machine door on its own, for trying `gh codespace ssh` and `cp` against githostd's
//! `/tunnel` on this machine (crates/githostd/tests/gh-tunnel.ts says how): the door on 127.0.0.1:$PORT
//! with key $KEY, showing the current folder, its shells getting this process's PATH, HOME, USER
//! and LANG, and `TRY_SECRET`, a value that is hard to quote.
fn main() {
    let port: u16 = std::env::var("PORT").map_or(7703, |p| p.parse().expect("PORT"));
    let key = std::env::var("KEY").expect("set KEY, the door's key");
    let folder = std::env::current_dir().expect("a current folder");
    let door = githostd::machine_door::Door::new(
        &key,
        move || Ok(folder.clone()),
        || {
            let mut env: Vec<(String, String)> = ["PATH", "HOME", "USER", "LANG"]
                .iter()
                .filter_map(|k| std::env::var(k).ok().map(|v| (k.to_string(), v)))
                .collect();
            env.push(("TRY_SECRET".into(), "line 1\nit's \"q\" \\ $x %h".into()));
            env
        },
    )
    .expect("a door");
    githostd::machine_door::serve(door, port).expect("the door's port");
    loop {
        std::thread::park();
    }
}
