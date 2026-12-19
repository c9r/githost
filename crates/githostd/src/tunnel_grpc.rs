//! The two gRPC services `gh codespace ssh` and `cp` call inside a codespace, on its port 16634
//! (tunnel.rs serves them on the tunnel's forwarded channels, never on a real port):
//! - `Codespaces.Grpc.CodespaceHostService.v1.CodespaceHost/NotifyCodespaceOfClientActivity`, every
//!   minute while gh is connected. The open tunnel already keeps the machine up, so it's answered
//!   and nothing more.
//! - `Codespaces.Grpc.SshServerHostService.v1.SshServerHost/StartRemoteServerAsync`, which starts an
//!   sshd for the posted key (tunnel_sshd.rs) and answers its port and user.
//!
//! The messages are gh's (`internal/codespaces/rpc/*/*.proto`, gh v2.108.0) written as prost
//! structs, and the services as tonic's codegen writes them, so the build needs no `protoc`. Any
//! other method (RebuildContainerAsync, Jupyter's) is answered UNIMPLEMENTED.

use std::convert::Infallible;
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};

use tonic::body::Body;
use tonic::codegen::{BoxFuture, Service, http};
use tonic::server::{Grpc, NamedService, UnaryService};
use tonic::{Request, Response, Status};

#[derive(Clone, PartialEq, prost::Message)]
pub struct NotifyCodespaceOfClientActivityRequest {
    #[prost(string, tag = "1")]
    pub client_id: String,
    #[prost(string, repeated, tag = "2")]
    pub client_activities: Vec<String>,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct NotifyCodespaceOfClientActivityResponse {
    #[prost(bool, tag = "1")]
    pub result: bool,
    #[prost(string, tag = "2")]
    pub message: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct StartRemoteServerRequest {
    #[prost(string, tag = "1")]
    pub user_public_key: String,
}

#[derive(Clone, PartialEq, prost::Message)]
pub struct StartRemoteServerResponse {
    #[prost(bool, tag = "1")]
    pub result: bool,
    #[prost(string, tag = "2")]
    pub server_port: String,
    #[prost(string, tag = "3")]
    pub user: String,
    #[prost(string, tag = "4")]
    pub message: String,
}

/// What the services do, for one tunnel.
pub trait Host: Send + Sync + 'static {
    /// gh said it's still there.
    fn activity(&self);
    /// Start an sshd that lets `key` in: its port and user, or why not.
    fn start_ssh(&self, key: String) -> impl Future<Output = Result<(u16, String), String>> + Send;
}

const ACTIVITY: &str =
    "/Codespaces.Grpc.CodespaceHostService.v1.CodespaceHost/NotifyCodespaceOfClientActivity";
const START_SSH: &str =
    "/Codespaces.Grpc.SshServerHostService.v1.SshServerHost/StartRemoteServerAsync";

/// `CodespaceHost`.
pub struct CodespaceHost<H>(pub Arc<H>);
/// `SshServerHost`.
pub struct SshServerHost<H>(pub Arc<H>);

impl<H> Clone for CodespaceHost<H> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}
impl<H> Clone for SshServerHost<H> {
    fn clone(&self) -> Self {
        Self(self.0.clone())
    }
}

impl<H> NamedService for CodespaceHost<H> {
    const NAME: &'static str = "Codespaces.Grpc.CodespaceHostService.v1.CodespaceHost";
}
impl<H> NamedService for SshServerHost<H> {
    const NAME: &'static str = "Codespaces.Grpc.SshServerHostService.v1.SshServerHost";
}

struct Activity<H>(Arc<H>);
impl<H: Host> UnaryService<NotifyCodespaceOfClientActivityRequest> for Activity<H> {
    type Response = NotifyCodespaceOfClientActivityResponse;
    type Future = BoxFuture<Response<Self::Response>, Status>;
    fn call(&mut self, _: Request<NotifyCodespaceOfClientActivityRequest>) -> Self::Future {
        self.0.activity();
        Box::pin(async {
            Ok(Response::new(NotifyCodespaceOfClientActivityResponse {
                result: true,
                message: String::new(),
            }))
        })
    }
}

struct StartSsh<H>(Arc<H>);
impl<H: Host> UnaryService<StartRemoteServerRequest> for StartSsh<H> {
    type Response = StartRemoteServerResponse;
    type Future = BoxFuture<Response<Self::Response>, Status>;
    fn call(&mut self, req: Request<StartRemoteServerRequest>) -> Self::Future {
        let host = self.0.clone();
        Box::pin(async move {
            let key = req.into_inner().user_public_key;
            Ok(Response::new(match host.start_ssh(key).await {
                Ok((port, user)) => StartRemoteServerResponse {
                    result: true,
                    server_port: port.to_string(),
                    user,
                    message: String::new(),
                },
                Err(message) => StartRemoteServerResponse {
                    result: false,
                    message,
                    ..Default::default()
                },
            }))
        })
    }
}

fn unimplemented() -> http::Response<Body> {
    let mut r = http::Response::new(Body::default());
    let h = r.headers_mut();
    h.insert("grpc-status", http::HeaderValue::from_static("12"));
    h.insert(
        "content-type",
        http::HeaderValue::from_static("application/grpc"),
    );
    r
}

type Answer = Pin<Box<dyn Future<Output = Result<http::Response<Body>, Infallible>> + Send>>;

macro_rules! service {
    ($ty:ident, $path:expr, $method:ident, $req:ty) => {
        impl<H: Host, B> Service<http::Request<B>> for $ty<H>
        where
            B: tonic::codegen::Body + Send + 'static,
            B::Error: Into<tonic::codegen::StdError> + Send + 'static,
        {
            type Response = http::Response<Body>;
            type Error = Infallible;
            type Future = Answer;
            fn poll_ready(&mut self, _: &mut Context<'_>) -> Poll<Result<(), Infallible>> {
                Poll::Ready(Ok(()))
            }
            fn call(&mut self, req: http::Request<B>) -> Self::Future {
                if req.uri().path() != $path {
                    return Box::pin(async { Ok(unimplemented()) });
                }
                let svc = $method(self.0.clone());
                Box::pin(async move {
                    let mut grpc = Grpc::new(tonic_prost::ProstCodec::<_, $req>::default());
                    Ok(grpc.unary(svc, req).await)
                })
            }
        }
    };
}

service!(
    CodespaceHost,
    ACTIVITY,
    Activity,
    NotifyCodespaceOfClientActivityRequest
);
service!(SshServerHost, START_SSH, StartSsh, StartRemoteServerRequest);
