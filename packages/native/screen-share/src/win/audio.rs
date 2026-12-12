//! The share's sound through Windows process loopback, following one process tree: a window's
//! app (include), or everything the computer plays except Stella's own tree (exclude), so the
//! call isn't sent back into itself. 48 kHz stereo float in, Opus in 20 ms packets out.
//! The activation follows Isocast's process-loopback activation (MIT OR Apache-2.0,
//! crates/isocast-platform-windows/src/audio/application.rs).

use std::mem::ManuallyDrop;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread::JoinHandle;
use std::time::Instant;

use anyhow::{Context, Result, bail};
use windows::Win32::Foundation::{CloseHandle, HANDLE, WAIT_OBJECT_0};
use windows::Win32::Media::Audio::{
    AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
    AUDCLNT_STREAMFLAGS_LOOPBACK, AUDIOCLIENT_ACTIVATION_PARAMS, AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
    AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, ActivateAudioInterfaceAsync, IActivateAudioInterfaceAsyncOperation, IActivateAudioInterfaceCompletionHandler,
    IActivateAudioInterfaceCompletionHandler_Impl, IAudioCaptureClient, IAudioClient, PROCESS_LOOPBACK_MODE,
    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
    WAVEFORMATEX,
};
use windows::Win32::Media::KernelStreaming::WAVE_FORMAT_EXTENSIBLE;
use windows::Win32::Media::Multimedia::KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
use windows::Win32::Media::Audio::{WAVEFORMATEXTENSIBLE, WAVEFORMATEXTENSIBLE_0};
use windows::Win32::System::Com::StructuredStorage::{PROPVARIANT, PROPVARIANT_0, PROPVARIANT_0_0, PROPVARIANT_0_0_0};
use windows::Win32::System::Com::{BLOB, COINIT_MULTITHREADED, CoInitializeEx, CoUninitialize};
use windows::Win32::System::Threading::{CreateEventW, SetEvent, WaitForSingleObject};
use windows::Win32::System::Variant::VT_BLOB;
use windows::core::{HRESULT, Interface, Ref, implement};

use crate::rtc::{Media, MediaSender};

const RATE: u32 = 48_000;
const FRAME: usize = 960;
const CHANNELS: usize = 2;

pub enum AudioFrom {
    /// The window's app and everything it started.
    App(u32),
    /// Everything except this process tree (Stella's).
    AllExcept(u32),
}

pub struct AudioShare {
    stop: Arc<AtomicBool>,
    thread: Option<JoinHandle<()>>,
}

impl Drop for AudioShare {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

/// Opens on its own thread so the video goes live without waiting for it; `on_open` hears
/// whether it opened (and why not).
pub fn start(from: AudioFrom, sender: MediaSender, recording: crate::record::Slot, on_open: impl Fn(Result<String, String>) + Send + 'static) -> AudioShare {
    let stop = Arc::new(AtomicBool::new(false));
    let thread = {
        let stop = stop.clone();
        std::thread::Builder::new()
            .name("share audio".into())
            .spawn(move || {
                let opened = std::cell::Cell::new(false);
                let result = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| run(&from, &sender, &recording, &stop, &|text| {
                    opened.set(true);
                    on_open(Ok(text));
                })));
                let error = match result {
                    Ok(Ok(())) => return,
                    Ok(Err(error)) => format!("{error:#}"),
                    Err(_) => "share audio crashed".into(),
                };
                if opened.get() {
                    eprintln!("stella-screen-share: share audio stopped: {error}");
                } else {
                    on_open(Err(error));
                }
            })
            .expect("audio thread")
    };
    AudioShare { stop, thread: Some(thread) }
}

struct Event(HANDLE);

impl Event {
    fn new() -> Result<Self> {
        Ok(Self(unsafe { CreateEventW(None, false, false, None) }.context("CreateEvent")?))
    }
}

impl Drop for Event {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

// SAFETY: an event handle may be signalled from any thread.
unsafe impl Send for Event {}
unsafe impl Sync for Event {}

struct Activation {
    params: AUDIOCLIENT_ACTIVATION_PARAMS,
    complete: Event,
}

#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Completion {
    activation: Arc<Activation>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for Completion_Impl {
    fn ActivateCompleted(&self, _: Ref<IActivateAudioInterfaceAsyncOperation>) -> windows::core::Result<()> {
        unsafe { SetEvent(self.activation.complete.0) }
    }
}

fn activate(pid: u32, mode: PROCESS_LOOPBACK_MODE) -> Result<IAudioClient> {
    let activation = Arc::new(Activation {
        params: AUDIOCLIENT_ACTIVATION_PARAMS {
            ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
            Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 { ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS { TargetProcessId: pid, ProcessLoopbackMode: mode } },
        },
        complete: Event::new()?,
    });
    // The blob borrows `params`, owned by the completion object Windows keeps alive.
    let variant = ManuallyDrop::new(PROPVARIANT {
        Anonymous: PROPVARIANT_0 {
            Anonymous: ManuallyDrop::new(PROPVARIANT_0_0 {
                vt: VT_BLOB,
                Anonymous: PROPVARIANT_0_0_0 {
                    blob: BLOB {
                        cbSize: size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
                        pBlobData: (&activation.params as *const AUDIOCLIENT_ACTIVATION_PARAMS).cast_mut().cast(),
                    },
                },
                ..Default::default()
            }),
        },
    });
    let completion: IActivateAudioInterfaceCompletionHandler = Completion { activation: activation.clone() }.into();
    let operation = unsafe { ActivateAudioInterfaceAsync(VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, &IAudioClient::IID, Some(&*variant), &completion) }
        .context("process loopback (Windows 10 2004 or later)")?;
    if unsafe { WaitForSingleObject(activation.complete.0, 5000) } != WAIT_OBJECT_0 {
        bail!("process loopback did not open within 5 s");
    }
    let mut status = HRESULT(0);
    let mut unknown = None;
    unsafe { operation.GetActivateResult(&mut status, &mut unknown) }.context("process loopback result")?;
    status.ok().context("Windows refused process loopback")?;
    Ok(unknown.context("process loopback returned no client")?.cast()?)
}

fn format() -> WAVEFORMATEXTENSIBLE {
    WAVEFORMATEXTENSIBLE {
        Format: WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_EXTENSIBLE as u16,
            nChannels: CHANNELS as u16,
            nSamplesPerSec: RATE,
            nAvgBytesPerSec: RATE * CHANNELS as u32 * 4,
            nBlockAlign: (CHANNELS * 4) as u16,
            wBitsPerSample: 32,
            cbSize: 22,
        },
        Samples: WAVEFORMATEXTENSIBLE_0 { wValidBitsPerSample: 32 },
        dwChannelMask: 3,
        SubFormat: KSDATAFORMAT_SUBTYPE_IEEE_FLOAT,
    }
}

struct Com;

impl Com {
    fn new() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok().context("COM")?;
        Ok(Self)
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

fn run(from: &AudioFrom, sender: &MediaSender, recording: &crate::record::Slot, stop: &AtomicBool, opened: &dyn Fn(String)) -> Result<()> {
    let _com = Com::new()?;
    let (pid, mode, description) = match *from {
        AudioFrom::App(pid) => (pid, PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE, format!("the app's process tree (PID {pid})")),
        AudioFrom::AllExcept(pid) => (pid, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE, format!("everything except Stella's process tree (PID {pid})")),
    };
    let client = activate(pid, mode)?;
    let format = format();
    unsafe {
        client.Initialize(
            AUDCLNT_SHAREMODE_SHARED,
            AUDCLNT_STREAMFLAGS_LOOPBACK | AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
            200_000,
            0,
            &format.Format,
            None,
        )
    }
    .context("process loopback: 48 kHz stereo float")?;
    let event = Event::new()?;
    unsafe { client.SetEventHandle(event.0) }.context("process loopback event")?;
    let capture: IAudioCaptureClient = unsafe { client.GetService() }.context("process loopback capture client")?;
    unsafe { client.Start() }.context("process loopback start")?;
    opened(description);

    let mut opus = opus2::Encoder::new(RATE, opus2::Channels::Stereo, opus2::Application::Audio).context("Opus encoder")?;
    opus.set_bitrate(opus2::Bitrate::Bits(64_000)).context("Opus bitrate")?;
    let mut pending: Vec<f32> = Vec::with_capacity(FRAME * CHANNELS * 8);
    let mut packet = vec![0u8; 4000];
    let started = Instant::now();
    let mut rtp: u64 = 0;
    while !stop.load(Ordering::Acquire) {
        unsafe { WaitForSingleObject(event.0, 50) };
        let before = pending.len();
        loop {
            let frames = unsafe { capture.GetNextPacketSize() }.context("process loopback packet size")?;
            if frames == 0 {
                break;
            }
            let mut data = std::ptr::null_mut();
            let mut frames = 0u32;
            let mut flags = 0u32;
            unsafe { capture.GetBuffer(&mut data, &mut frames, &mut flags, None, None) }.context("process loopback read")?;
            let count = frames as usize * CHANNELS;
            if flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null() {
                pending.resize(pending.len() + count, 0.0);
            } else {
                pending.extend_from_slice(unsafe { std::slice::from_raw_parts(data as *const f32, count) });
            }
            unsafe { capture.ReleaseBuffer(frames) }.context("process loopback release")?;
        }
        if pending.len() > before
            && let Some(recorder) = crate::record::current(recording)
        {
            recorder.audio(&pending[before..], Instant::now());
        }
        // Silence that delivers no packets leaves a gap: move the RTP clock to wall time so the
        // viewer plays the next sound when it happens, not late.
        let wall = (started.elapsed().as_secs_f64() * RATE as f64) as u64;
        if pending.is_empty() && wall > rtp + (FRAME as u64) * 5 {
            rtp = wall - wall % FRAME as u64;
        }
        while pending.len() >= FRAME * CHANNELS {
            match opus.encode_float(&pending[..FRAME * CHANNELS], &mut packet) {
                Ok(n) => sender.send(Media::Audio { data: packet[..n].to_vec(), rtp_48k: rtp }),
                Err(error) => eprintln!("stella-screen-share: opus: {error}"),
            }
            pending.drain(..FRAME * CHANNELS);
            rtp += FRAME as u64;
        }
    }
    let _ = unsafe { client.Stop() };
    Ok(())
}