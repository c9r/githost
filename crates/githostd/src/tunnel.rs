//! The machine door's `GET /tunnel` (machine_door.rs): what `gh codespace ssh` and `cp` reach
//! an agent's machine through, unmodified. gh speaks Dev Tunnels: it opens a WebSocket (subprotocol
//! `tunnel-relay-client`) to the relay githost gives it, which githost's engine passes through to
//! here byte for byte, and runs SSH over its binary messages. This side is that SSH server, as
//! gh's client (`microsoft/dev-tunnels` go/tunnels v0.2.0) expects it:
//! - user `tunnel`, "none" authentication, any host key (gh doesn't check it; ours is made per
//!   process);
//! - one `session` channel, which gh opens and never uses;
//! - the global request `RefreshPorts`, answered true, after which this side announces the ports
//!   it serves with `tcpip-forward` (it announces them as gh connects, too);
//! - gh's connections to those ports, which it opens as `forwarded-tcpip` channels:
//!   - port 16634 is gh's gRPC (tunnel_grpc.rs), served right on the channel: nothing listens on
//!     16634, so the agent's own processes can't reach it;
//!   - a port `StartRemoteServerAsync` started an sshd on (tunnel_sshd.rs) is bridged to that sshd
//!     on 127.0.0.1. gh then runs the system `ssh` or `scp` through it, with its own key.
//!
//! Any other port is refused. Every sshd this tunnel started stops when the tunnel closes.
//!
//! russh is vendored with one change (vendor/russh/README.githost.md): a handler for global requests it
//! doesn't know, which `RefreshPorts` is.
//!
//! The door's guard has already let the request in. Nothing here prints anything of a session.

use std::collections::BTreeSet;
use std::net::TcpStream;
use std::sync::{Arc, Mutex, OnceLock};

use futures_util::{SinkExt, StreamExt};
use russh::server::{Auth, Msg, Session};
use russh::{Channel, ChannelOpenFailure, MethodKind, MethodSet};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::protocol::{Role, WebSocketConfig};

use crate::machine_door::Door;
use crate::tunnel_grpc::{CodespaceHost, Host, SshServerHost};
use crate::tunnel_sshd::Sshd;

/// gh's gRPC port inside a codespace.
pub const GRPC_PORT: u16 = 16634;
/// The WebSocket subprotocol gh's relay client asks for.
pub const SUBPROTOCOL: &str = "tunnel-relay-client";
/// The user gh's relay client signs in as.
const TUNNEL_USER: &str = "tunnel";
/// sshds one tunnel may have running at once.
const MAX_SSHD: usize = 4;
/// A WebSocket message, at most.
const MAX_MESSAGE: usize = 1 << 20;

/// The runtime every tunnel runs on: githostd is threads, and russh and tonic need tokio.
fn runtime() -> &'static tokio::runtime::Runtime {
    static RT: OnceLock<tokio::runtime::Runtime> = OnceLock::new();
    RT.get_or_init(|| {
        tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("githostd-tunnel")
            .enable_all()
            .build()
            .expect("the tunnel's runtime")
    })
}

/// The tunnel's SSH host key: made once per process. gh doesn't check it.
fn host_key() -> russh::keys::PrivateKey {
    static KEY: OnceLock<russh::keys::PrivateKey> = OnceLock::new();
    KEY.get_or_init(|| {
        russh::keys::PrivateKey::random(&mut rand::rng(), russh::keys::Algorithm::Ed25519)
            .expect("an Ed25519 key")
    })
    .clone()
}

fn config() -> Arc<russh::server::Config> {
    Arc::new(russh::server::Config {
        methods: MethodSet::from(&[MethodKind::None][..]),
        keys: vec![host_key()],
        auth_rejection_time: std::time::Duration::from_millis(100),
        auth_rejection_time_initial: Some(std::time::Duration::ZERO),
        // The socket's life is the relay's to decide; gh keeps it busy anyway (gRPC each minute).
        inactivity_timeout: None,
        keepalive_interval: Some(std::time::Duration::from_secs(30)),
        nodelay: true,
        ..Default::default()
    })
}

/// What one tunnel holds: the ports it serves (and those gh has been told of), the sshds it
/// started, and what their sessions get.
struct State {
    door: Arc<Door>,
    env: Vec<(String, String)>,
    ports: Mutex<BTreeSet<u16>>,
    announced: Mutex<BTreeSet<u16>>,
    sshds: Mutex<Vec<Sshd>>,
    ssh: OnceLock<russh::server::Handle>,
}

impl Host for State {
    fn activity(&self) {
        self.door.touch();
    }

    async fn start_ssh(&self, key: String) -> Result<(u16, String), String> {
        self.door.touch();
        if self.sshds.lock().unwrap().len() >= MAX_SSHD {
            return Err("this connection has started as many SSH servers as it may".into());
        }
        let user = crate::tunnel_sshd::user().ok_or("githostd's user has no name")?;
        // `gh codespace ssh --config` asks with no key only to learn the user; it starts no session.
        if key.trim().is_empty() {
            return Ok((0, user));
        }
        let (sshd, _left_out) = crate::tunnel_sshd::start(&key, &user, &self.env).await?;
        let port = sshd.port;
        self.ports.lock().unwrap().insert(port);
        self.sshds.lock().unwrap().push(sshd);
        // Announce the port before answering, waiting for gh's reply: gh records the port before it
        // replies, so it knows it before it asks to wait for it. Told only after its RefreshPorts,
        // gh can miss the announcement and wait for ever (go/tunnels' WaitForForwardedPort drops a
        // notification nobody is receiving at that instant).
        if let Some(h) = self.ssh.get()
            && h.forward_tcpip("127.0.0.1".into(), u32::from(port))
                .await
                .is_ok()
        {
            self.announced.lock().unwrap().insert(port);
        }
        Ok((port, user))
    }
}

/// A forwarded channel as tonic's server takes a connection.
struct GrpcIo(russh::ChannelStream<Msg>);

impl tonic::transport::server::Connected for GrpcIo {
    type ConnectInfo = ();
    fn connect_info(&self) -> Self::ConnectInfo {}
}

impl tokio::io::AsyncRead for GrpcIo {
    fn poll_read(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &mut tokio::io::ReadBuf<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_read(cx, buf)
    }
}

impl tokio::io::AsyncWrite for GrpcIo {
    fn poll_write(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
        buf: &[u8],
    ) -> std::task::Poll<std::io::Result<usize>> {
        std::pin::Pin::new(&mut self.0).poll_write(cx, buf)
    }
    fn poll_flush(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_flush(cx)
    }
    fn poll_shutdown(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<std::io::Result<()>> {
        std::pin::Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

/// One tunnel's SSH server.
struct Tunnel {
    state: Arc<State>,
    grpc: tokio::sync::mpsc::Sender<std::io::Result<GrpcIo>>,
}

impl Tunnel {
    /// Tell gh about each port served here it hasn't been told of. It waits for a port's
    /// announcement before it connects to it. A port is announced once: announcing one again would
    /// take the notification a waiter needs for another (see `start_ssh`).
    fn announce(&self, session: &mut Session) -> Result<(), russh::Error> {
        let ports: Vec<u16> = {
            let mut told = self.state.announced.lock().unwrap();
            let all = self.state.ports.lock().unwrap();
            all.iter().copied().filter(|p| told.insert(*p)).collect()
        };
        for p in ports {
            session.tcpip_forward("127.0.0.1", u32::from(p), None)?;
        }
        Ok(())
    }
}

impl russh::server::Handler for Tunnel {
    type Error = russh::Error;

    async fn auth_none(&mut self, user: &str) -> Result<Auth, Self::Error> {
        Ok(if user == TUNNEL_USER {
            Auth::Accept
        } else {
            Auth::reject()
        })
    }

    async fn auth_succeeded(&mut self, session: &mut Session) -> Result<(), Self::Error> {
        self.announce(session)
    }

    async fn channel_open_session(
        &mut self,
        _channel: Channel<Msg>,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        // gh opens it and reads from it, and nothing more is said on it.
        reply.accept().await;
        Ok(())
    }

    async fn global_request(
        &mut self,
        name: &str,
        _payload: &[u8],
        session: &mut Session,
    ) -> Result<bool, Self::Error> {
        if name != "RefreshPorts" {
            return Ok(false);
        }
        self.state.door.touch();
        self.announce(session)?;
        Ok(true)
    }

    async fn channel_open_forwarded_tcpip(
        &mut self,
        channel: Channel<Msg>,
        _host: &str,
        port: u32,
        _originator_address: &str,
        _originator_port: u32,
        reply: russh::server::ChannelOpenHandle,
        _session: &mut Session,
    ) -> Result<(), Self::Error> {
        self.state.door.touch();
        let Ok(port) = u16::try_from(port) else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        if !self.state.ports.lock().unwrap().contains(&port) {
            reply
                .reject(ChannelOpenFailure::AdministrativelyProhibited)
                .await;
            return Ok(());
        }
        if port == GRPC_PORT {
            reply.accept().await;
            let _ = self.grpc.send(Ok(GrpcIo(channel.into_stream()))).await;
            return Ok(());
        }
        let Ok(tcp) = tokio::net::TcpStream::connect(("127.0.0.1", port)).await else {
            reply.reject(ChannelOpenFailure::ConnectFailed).await;
            return Ok(());
        };
        reply.accept().await;
        let door = self.state.door.clone();
        tokio::spawn(async move {
            let _ = tcp.set_nodelay(true);
            let mut ch = channel.into_stream();
            let mut tcp = tcp;
            let _ = tokio::io::copy_bidirectional(&mut ch, &mut tcp).await;
            door.touch();
        });
        Ok(())
    }
}

/// Serve a tunnel on `stream`, which the door has answered 101 on; `read` is what the door read of
/// it past the request's head. Returns when the tunnel closes.
pub fn serve(door: Arc<Door>, stream: TcpStream, read: Vec<u8>, env: Vec<(String, String)>) {
    runtime().block_on(run(door, stream, read, env));
}

async fn run(door: Arc<Door>, stream: TcpStream, read: Vec<u8>, env: Vec<(String, String)>) {
    if stream.set_nonblocking(true).is_err() {
        return;
    }
    let Ok(tcp) = tokio::net::TcpStream::from_std(stream) else {
        return;
    };
    let _ = tcp.set_nodelay(true);
    let ws_config = WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let ws = tokio_tungstenite::WebSocketStream::from_partially_read(
        tcp,
        read,
        Role::Server,
        Some(ws_config),
    )
    .await;
    let (mut ws_out, mut ws_in) = ws.split();
    // SSH's bytes between the socket's binary messages and russh.
    let (ssh_side, pump_side) = tokio::io::duplex(256 << 10);
    let (mut from_ssh, mut to_ssh) = tokio::io::split(pump_side);

    let state = Arc::new(State {
        door: door.clone(),
        env,
        ports: Mutex::new(BTreeSet::from([GRPC_PORT])),
        announced: Mutex::new(BTreeSet::new()),
        sshds: Mutex::new(Vec::new()),
        ssh: OnceLock::new(),
    });
    let (grpc_tx, grpc_rx) = tokio::sync::mpsc::channel(8);
    let (stop_grpc, grpc_stopped) = tokio::sync::oneshot::channel::<()>();
    let grpc = tokio::spawn(
        tonic::transport::Server::builder()
            .add_service(CodespaceHost(state.clone()))
            .add_service(SshServerHost(state.clone()))
            .serve_with_incoming_shutdown(tokio_stream_of(grpc_rx), async move {
                let _ = grpc_stopped.await;
            }),
    );

    let inbound = async {
        while let Some(Ok(m)) = ws_in.next().await {
            door.touch();
            match m {
                Message::Binary(b) => {
                    if to_ssh.write_all(&b).await.is_err() {
                        break;
                    }
                }
                Message::Close(_) => break,
                _ => {}
            }
        }
        let _ = to_ssh.shutdown().await;
    };
    let outbound = async {
        let mut buf = vec![0u8; 64 << 10];
        loop {
            match from_ssh.read(&mut buf).await {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if ws_out
                        .send(Message::Binary(buf[..n].to_vec().into()))
                        .await
                        .is_err()
                    {
                        break;
                    }
                }
            }
        }
        let _ = ws_out.send(Message::Close(None)).await;
        let _ = ws_out.close().await;
    };
    let handler = Tunnel {
        state: state.clone(),
        grpc: grpc_tx,
    };
    let ssh_state = state.clone();
    let ssh = async move {
        if let Ok(running) = russh::server::run_stream(config(), ssh_side, handler).await {
            let _ = ssh_state.ssh.set(running.handle());
            let _ = running.await;
        }
    };
    let _held = door.hold();
    // Whichever ends first ends the tunnel: the socket, or SSH.
    tokio::select! {
        _ = async { tokio::join!(inbound, outbound) } => {}
        _ = ssh => {}
    }
    let _ = stop_grpc.send(());
    grpc.abort();
    // Every sshd this tunnel started stops, and its files go.
    state.sshds.lock().unwrap().clear();
}

/// The channel's receiving end as the stream tonic's server takes connections from.
fn tokio_stream_of<T: Send + 'static>(
    mut rx: tokio::sync::mpsc::Receiver<T>,
) -> impl futures_util::Stream<Item = T> + Send + 'static {
    futures_util::stream::poll_fn(move |cx| rx.poll_recv(cx))
}
