//! The system picker is the authority on what may be captured. Wayland doesn't
//! let ordinary clients enumerate other windows, or identify their owning app
//! for sound capture. A sink monitor would feed the call back to itself.
use std::os::fd::OwnedFd;
use std::sync::{Arc, atomic::Ordering};
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use ashpd::desktop::{
    PersistMode, ResponseError, Session,
    screencast::{CursorMode, Screencast, SelectSourcesOptions, SourceType},
};
use futures_util::StreamExt;
use serde_json::json;
use tokio::time::{sleep, timeout};

use super::{Control, publish};
use crate::{
    StartRequest,
    out::{Out, Signaller},
};

async fn portal() -> Result<(Screencast, SourceType)> {
    // Do not share ashpd's process-global connection between the caps and
    // capture runtimes: the former has shut down by the time Share is pressed.
    let bus = ashpd::zbus::Connection::session().await.context("No session bus")?;
    let proxy = Screencast::with_connection(bus)
        .await
        .context("The desktop screen sharing portal is unavailable")?;
    let types = proxy
        .available_source_types()
        .await
        .context("No screen sharing portal")?
        & (SourceType::MONITOR | SourceType::WINDOW);
    ensure!(
        proxy.version() >= 1 && !types.is_empty(),
        "The desktop portal cannot share screens or windows"
    );
    Ok((proxy, types))
}

pub async fn check() -> Result<()> {
    portal().await.map(|_| ())
}

pub struct Remote {
    pub fd: OwnedFd,
    pub node: u32,
    pub serial: Option<u64>,
}

async fn pick(
    proxy: &Screencast,
    session: &Session<Screencast>,
    sources: SourceType,
    restore: Option<&str>,
    out: &Out,
) -> Result<Remote> {
    let mut options = SelectSourcesOptions::default().set_sources(sources).set_multiple(false);
    if proxy
        .available_cursor_modes()
        .await
        .unwrap_or_default()
        .contains(CursorMode::EMBEDDED)
    {
        options = options.set_cursor_mode(CursorMode::EMBEDDED);
    }
    if proxy.version() >= 4 {
        options = options
            .set_persist_mode(PersistMode::ExplicitlyRevoked)
            .set_restore_token(restore);
    }
    proxy.select_sources(session, options).await?.response()?;
    let response = proxy.start(session, None, Default::default()).await?.response()?;
    let stream = response
        .streams()
        .first()
        .context("The desktop returned no video stream")?;
    if let Some(token) = response.restore_token() {
        out.emit(&json!({"t":"restoreToken", "token":token}));
    }
    Ok(Remote {
        fd: proxy
            .open_pipe_wire_remote(session, Default::default())
            .await
            .context("Cannot open the PipeWire remote")?,
        node: stream.pipe_wire_node_id(),
        serial: stream.pipewire_serial(),
    })
}

async fn stopped(control: &Control) {
    while !control.stop.load(Ordering::Acquire) {
        sleep(Duration::from_millis(50)).await;
    }
}

pub async fn run(request: StartRequest, out: Out, signaller: Arc<Signaller>, control: Arc<Control>) -> Result<String> {
    ensure!(
        request.source == "system",
        "Select a window or screen with the system picker"
    );
    let (proxy, sources, session) = tokio::select! {
        _ = stopped(&control) => return Ok("stopped".into()),
        setup = timeout(Duration::from_secs(6), async {
            let (proxy, sources) = portal().await?;
            let session = proxy.create_session(Default::default()).await?;
            Ok::<_, anyhow::Error>((proxy, sources, session))
        }) => setup.context("The desktop portal did not answer")??,
    };
    let result = async {
        let mut closed = session.receive_closed().await?;
        let remote = tokio::select! {
            _ = closed.next() => return Ok("cancelled".into()),
            _ = stopped(&control) => return Ok("stopped".into()),
            selected = pick(&proxy, &session, sources, request.restore_token.as_deref(), &out) => match selected {
                Err(ref error) if matches!(error.downcast_ref::<ashpd::Error>(),
                    Some(ashpd::Error::Response(ResponseError::Cancelled) | ashpd::Error::Portal(ashpd::PortalError::Cancelled(_)))) => return Ok("cancelled".into()),
                other => other?,
            },
        };
        let mut video = tokio::task::spawn_blocking({
            let control = control.clone();
            let signaller = signaller.clone();
            move || publish(remote, &request, &out, &signaller, &control)
        });
        tokio::select! {
            reason = &mut video => reason?,
            _ = closed.next() => {
                control.stop.store(true, Ordering::Release);
                signaller.cancel();
                let _ = video.await;
                Ok("Screen sharing was stopped by the desktop".into())
            }
        }
    }.await;
    let _ = timeout(Duration::from_millis(500), session.close()).await;
    result
}
