//! Same-network delivery of fresh, full-resolution screenshots. Firestore
//! advertises an ephemeral TLS identity and capability inside the signed-in
//! owner's device document. The clipboard is the only destination on the Mac.
use std::{
    collections::VecDeque,
    net::{Ipv4Addr, SocketAddrV4, UdpSocket},
    sync::{Arc, Mutex},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use http_body_util::{BodyExt, Full, Limited};
use hyper::{
    body::Incoming, header, server::conn::http1, service::service_fn, Method, Request, Response,
    StatusCode,
};
use hyper_util::rt::TokioIo;
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig};
use serde::Serialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tauri::{AppHandle, Manager, State, WebviewWindow};
use tokio::{net::TcpListener, sync::Semaphore, task::JoinHandle, time::timeout};
use tokio_rustls::TlsAcceptor;

const MAX_BYTES: usize = 4 * 1024 * 1024;
const MAX_PIXELS: u64 = 24_000_000;
const COPY_HISTORY_AGE: Duration = Duration::from_secs(300);

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReceiverEndpoint {
    host: Ipv4Addr,
    port: u16,
    certificate: String,
    token: String,
}

#[derive(Default)]
pub struct LocalReceiver(Mutex<Option<RunningReceiver>>);

struct RunningReceiver {
    owner: String,
    endpoint: ReceiverEndpoint,
    session: Arc<DeliverySession>,
    task: JoinHandle<()>,
}

impl Drop for RunningReceiver {
    fn drop(&mut self) {
        // In-flight handlers must lose clipboard access as well as the listener.
        if let Ok(mut history) = self.session.recent.lock() {
            *history = None;
        }
        self.task.abort();
    }
}

pub(crate) struct DeliverySession {
    // None is permanently stopped. Serialize the same-original decision with
    // the real clipboard write, including a concurrent Firebase completion.
    recent: Mutex<Option<VecDeque<(String, Instant)>>>,
}

impl DeliverySession {
    fn new() -> Self {
        Self {
            recent: Mutex::new(Some(VecDeque::new())),
        }
    }

    fn trim(history: &mut VecDeque<(String, Instant)>) {
        while history
            .front()
            .is_some_and(|(_, time)| time.elapsed() >= COPY_HISTORY_AGE)
        {
            history.pop_front();
        }
    }

    pub(crate) fn already_handled(&self, hash: &str) -> bool {
        self.recent
            .lock()
            .ok()
            .and_then(|mut history| {
                let history = history.as_mut()?;
                Self::trim(history);
                Some(history.iter().any(|(prior, _)| prior == hash))
            })
            .unwrap_or(true)
    }

    fn write_once(
        &self,
        hash: &str,
        write: impl FnOnce() -> Result<bool, String>,
    ) -> Result<bool, String> {
        let mut guard = self
            .recent
            .lock()
            .map_err(|_| "Local clipboard state unavailable")?;
        let Some(history) = guard.as_mut() else {
            return Ok(false);
        };
        Self::trim(history);
        if history.iter().any(|(prior, _)| prior == hash) {
            return Ok(false);
        }
        let copied = write()?;
        // A user clipboard change is an intentional skip. A delayed cloud
        // echo of these same bytes must not override that decision.
        if history.len() >= 128 {
            history.pop_front();
        }
        history.push_back((hash.to_string(), Instant::now()));
        Ok(copied)
    }

    pub(crate) fn copy(
        &self,
        hash: &str,
        bytes: &[u8],
        revision: Option<i64>,
    ) -> Result<bool, String> {
        self.write_once(hash, || {
            crate::clipboard::write_image_to_clipboard(bytes, revision)
        })
    }
}

impl LocalReceiver {
    pub(crate) fn delivery_session(&self, owner: &str) -> Option<Arc<DeliverySession>> {
        let guard = self.0.lock().ok()?;
        guard
            .as_ref()
            .filter(|receiver| receiver.owner == owner)
            .map(|receiver| receiver.session.clone())
    }
}

fn private_interface() -> Option<Ipv4Addr> {
    // Connecting a UDP socket without sending selects the default interface.
    // Advertise only a private IPv4 address; no public listener or discovery scan.
    let probe = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    probe.connect((Ipv4Addr::new(192, 0, 2, 1), 9)).ok()?;
    match probe.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if ip.is_private() => Some(ip),
        _ => None,
    }
}

#[tauri::command]
pub async fn configure_local_receiver(
    window: WebviewWindow,
    state: State<'_, LocalReceiver>,
    owner: Option<String>,
) -> Result<Option<ReceiverEndpoint>, String> {
    if window.label() != "main" {
        return Err("Expected the SyncShot launcher".into());
    }
    let mut running = state
        .0
        .lock()
        .map_err(|_| "Local receiver state unavailable")?;
    let Some((owner, host)) = owner.and_then(|owner| private_interface().map(|host| (owner, host)))
    else {
        *running = None;
        return Ok(None);
    };
    if let Some(receiver) = running
        .as_ref()
        .filter(|receiver| receiver.owner == owner && receiver.endpoint.host == host)
    {
        return Ok(Some(receiver.endpoint.clone()));
    }
    *running = None;
    let receiver = RunningReceiver::start(window.app_handle().clone(), owner, host)?;
    let endpoint = receiver.endpoint.clone();
    *running = Some(receiver);
    Ok(Some(endpoint))
}

impl RunningReceiver {
    fn start(app: AppHandle, owner: String, host: Ipv4Addr) -> Result<Self, String> {
        let address = SocketAddrV4::new(host, 0);
        let listener = std::net::TcpListener::bind(address).map_err(|error| error.to_string())?;
        listener
            .set_nonblocking(true)
            .map_err(|error| error.to_string())?;
        let listener = TcpListener::from_std(listener).map_err(|error| error.to_string())?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let identity = rcgen::generate_simple_self_signed(vec![host.to_string()])
            .map_err(|error| error.to_string())?;
        let provider = rustls::crypto::ring::default_provider();
        let mut secret = [0_u8; 32];
        provider
            .secure_random
            .fill(&mut secret)
            .map_err(|_| "Could not generate receiver capability")?;
        let config = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()
            .map_err(|error| error.to_string())?
            .with_no_client_auth()
            .with_single_cert(
                vec![identity.cert.der().clone()],
                PrivatePkcs8KeyDer::from(identity.key_pair.serialize_der()).into(),
            )
            .map_err(|error| error.to_string())?;
        let endpoint = ReceiverEndpoint {
            host,
            port,
            certificate: STANDARD.encode(identity.cert.der()),
            token: STANDARD.encode(secret),
        };
        let session = Arc::new(DeliverySession::new());
        let task = tokio::spawn(serve(
            listener,
            TlsAcceptor::from(Arc::new(config)),
            app,
            session.clone(),
            format!("Bearer {}", endpoint.token),
        ));
        Ok(Self {
            owner,
            endpoint,
            session,
            task,
        })
    }
}

async fn serve(
    listener: TcpListener,
    tls: TlsAcceptor,
    app: AppHandle,
    session: Arc<DeliverySession>,
    authorization: String,
) {
    let connections = Arc::new(Semaphore::new(2));
    let authorization = Arc::new(authorization);
    while let Ok((socket, address)) = listener.accept().await {
        if !matches!(address.ip(), std::net::IpAddr::V4(ip) if ip.is_private()) {
            continue;
        }
        let Ok(permit) = connections.clone().try_acquire_owned() else {
            continue;
        };
        let (tls, app, session, authorization) = (
            tls.clone(),
            app.clone(),
            session.clone(),
            authorization.clone(),
        );
        tokio::spawn(async move {
            let _permit = permit;
            let _ = socket.set_nodelay(true);
            let _ = timeout(Duration::from_secs(3), async {
                let Ok(stream) = tls.accept(socket).await else {
                    return;
                };
                let _ = http1::Builder::new()
                    .keep_alive(false)
                    .max_headers(20)
                    .max_buf_size(8192)
                    .serve_connection(
                        TokioIo::new(stream),
                        service_fn(|request| {
                            receive(request, &authorization, app.clone(), session.clone())
                        }),
                    )
                    .await;
            })
            .await;
        });
    }
}

fn response(status: StatusCode) -> Response<Full<Bytes>> {
    let mut response = Response::new(Full::default());
    *response.status_mut() = status;
    response
}

async fn receive(
    request: Request<Incoming>,
    authorization: &str,
    app: AppHandle,
    session: Arc<DeliverySession>,
) -> Result<Response<Full<Bytes>>, std::convert::Infallible> {
    if request.method() != Method::POST || request.uri().path() != "/v1/screenshot" {
        return Ok(response(StatusCode::NOT_FOUND));
    }
    if !request
        .headers()
        .get(header::AUTHORIZATION)
        .is_some_and(|value| bool::from(value.as_bytes().ct_eq(authorization.as_bytes())))
    {
        return Ok(response(StatusCode::UNAUTHORIZED));
    }
    let length = request
        .headers()
        .get(header::CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok()?.parse::<usize>().ok())
        .unwrap_or(0);
    if length == 0 || length > MAX_BYTES {
        return Ok(response(StatusCode::PAYLOAD_TOO_LARGE));
    }
    let captured_ms = request
        .headers()
        .get("x-syncshot-captured-ms")
        .and_then(|value| value.to_str().ok()?.parse::<u128>().ok())
        .unwrap_or(0);
    let now = unix_ms();
    if captured_ms > now + 5_000 || now.saturating_sub(captured_ms) > 30_000 {
        return Ok(response(StatusCode::BAD_REQUEST));
    }
    let revision = crate::commands::clipboard_revision();
    let Ok(body) = Limited::new(request.into_body(), MAX_BYTES).collect().await else {
        return Ok(response(StatusCode::BAD_REQUEST));
    };
    let bytes = body.to_bytes();
    if bytes.len() != length {
        return Ok(response(StatusCode::BAD_REQUEST));
    }

    let status = tokio::task::spawn_blocking(move || {
        // Validate dimensions before the existing JPEG/WebP clipboard fallback
        // can decode untrusted input into a much larger RGBA allocation.
        let dimensions = image::io::Reader::new(std::io::Cursor::new(&bytes))
            .with_guessed_format()
            .ok()
            .and_then(|reader| reader.into_dimensions().ok());
        if !dimensions
            .is_some_and(|(w, h)| w > 0 && h > 0 && u64::from(w) * u64::from(h) <= MAX_PIXELS)
        {
            return StatusCode::UNSUPPORTED_MEDIA_TYPE;
        }
        let hash = format!("{:x}", Sha256::digest(&bytes));
        let Some(revision) = revision else {
            return StatusCode::SERVICE_UNAVAILABLE;
        };
        match session.copy(&hash, &bytes, Some(revision)) {
            Ok(copied) => {
                if copied {
                    crate::commands::capture_diagnostic(&format!(
                        "lan-original-copied phone-ms={captured_ms} at-ms={} bytes={length}",
                        unix_ms()
                    ));
                    if let Some(window) = app.get_webview_window("main") {
                        let _ = crate::commands::show_image_copied(window);
                    }
                }
                StatusCode::NO_CONTENT
            }
            Err(_) => StatusCode::SERVICE_UNAVAILABLE,
        }
    })
    .await
    .unwrap_or(StatusCode::SERVICE_UNAVAILABLE);
    Ok(response(status))
}

fn unix_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_cloud_echo_cannot_overwrite_a_locally_delivered_screenshot() {
        let session = DeliverySession::new();
        assert!(!session.already_handled("original"));
        assert!(session.write_once("original", || Ok(true)).unwrap());
        assert!(session.already_handled("original"));
        assert!(!session
            .write_once("original", || panic!("attempted a second copy"))
            .unwrap());
        assert!(!session.already_handled("another"));
    }

    #[test]
    fn an_in_flight_request_cannot_copy_after_receiver_shutdown() {
        let session = DeliverySession::new();
        *session.recent.lock().unwrap() = None;
        assert!(!session
            .write_once("original", || panic!("copied after sign-out"))
            .unwrap());
    }
}
