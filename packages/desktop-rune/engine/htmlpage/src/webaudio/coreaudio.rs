//! The only OS boundary: an output-only PCM queue and a streaming decoder over
//! immutable bytes. No device selection, input, URL or path reaches Core Audio.
use super::{Mix, RATE};
use std::ffi::c_void;
use std::ptr::{null, null_mut};
use std::sync::{Arc, Mutex};

type Handle = *mut c_void;
type Status = i32;
const FRAMES: usize = 256;

#[repr(C)]
#[derive(Default)]
struct Format {
    rate: f64,
    format: u32,
    flags: u32,
    packet_bytes: u32,
    packet_frames: u32,
    frame_bytes: u32,
    channels: u32,
    bits: u32,
    reserved: u32,
}
impl Format {
    fn pcm(channels: u32) -> Self {
        Self {
            rate: RATE,
            format: u32::from_be_bytes(*b"lpcm"),
            flags: 1 | 8, // float, packed, native little endian
            packet_bytes: channels * 4,
            packet_frames: 1,
            frame_bytes: channels * 4,
            channels,
            bits: 32,
            reserved: 0,
        }
    }
}

// Prefix of AudioQueueBuffer. Core Audio owns both the struct and its data.
#[repr(C)]
struct Buffer {
    capacity: u32,
    data: *mut f32,
    size: u32,
}
// AudioBufferList pads its first AudioBuffer to pointer alignment on 64-bit.
#[repr(C)]
struct AudioBuffer {
    channels: u32,
    size: u32,
    data: *mut f32,
}
#[repr(C)]
struct AudioBufferList {
    count: u32,
    buffer: AudioBuffer,
}

#[link(name = "AudioToolbox", kind = "framework")]
unsafe extern "C" {
    fn AudioQueueNewOutput(
        format: *const Format,
        callback: unsafe extern "C" fn(Handle, Handle, *mut Buffer),
        data: Handle,
        run_loop: Handle,
        mode: Handle,
        flags: u32,
        queue: *mut Handle,
    ) -> Status;
    fn AudioQueueAllocateBuffer(queue: Handle, len: u32, buffer: *mut *mut Buffer) -> Status;
    fn AudioQueueEnqueueBuffer(
        queue: Handle,
        buffer: *mut Buffer,
        count: u32,
        descriptions: *const c_void,
    ) -> Status;
    fn AudioQueueSetParameter(queue: Handle, id: u32, value: f32) -> Status;
    fn AudioQueueStart(queue: Handle, time: *const c_void) -> Status;
    fn AudioQueuePause(queue: Handle) -> Status;
    fn AudioQueueDispose(queue: Handle, immediate: u8) -> Status;
    fn AudioFileOpenWithCallbacks(
        data: Handle,
        read: unsafe extern "C" fn(Handle, i64, u32, Handle, *mut u32) -> Status,
        write: Handle,
        size: unsafe extern "C" fn(Handle) -> i64,
        set_size: Handle,
        hint: u32,
        file: *mut Handle,
    ) -> Status;
    fn AudioFileClose(file: Handle) -> Status;
    fn ExtAudioFileWrapAudioFileID(file: Handle, writing: u8, decoder: *mut Handle) -> Status;
    fn ExtAudioFileDispose(decoder: Handle) -> Status;
    fn ExtAudioFileGetProperty(decoder: Handle, key: u32, size: *mut u32, value: Handle) -> Status;
    fn ExtAudioFileSetProperty(
        decoder: Handle,
        key: u32,
        size: u32,
        value: *const c_void,
    ) -> Status;
    fn ExtAudioFileRead(decoder: Handle, frames: *mut u32, out: *mut AudioBufferList) -> Status;
    fn ExtAudioFileSeek(decoder: Handle, frame: i64) -> Status;
}

fn check(code: Status) -> Result<(), String> {
    if code == 0 {
        Ok(())
    } else {
        Err(format!("Core Audio status {code}"))
    }
}

#[derive(Default)]
pub(super) struct Output {
    queue: Handle,
    running: bool,
    // Stable address from AudioQueueNewOutput through synchronous disposal.
    pub mix: Arc<Mutex<Mix>>,
}
impl Output {
    pub fn run(&mut self, on: bool) -> Result<(), String> {
        if self.running == on {
            return Ok(());
        }
        // SAFETY: operations on the handle are confined to the page thread.
        // Never hold the mix lock while starting, pausing or disposing a queue.
        unsafe {
            if self.queue.is_null() {
                let data = Arc::as_ptr(&self.mix).cast_mut().cast();
                check(AudioQueueNewOutput(
                    &Format::pcm(2),
                    refill,
                    data,
                    null_mut(),
                    null_mut(),
                    0,
                    &mut self.queue,
                ))?;
                if std::env::var_os("STELLA_RUNE_MUTE_AUDIO").as_deref()
                    == Some(std::ffi::OsStr::new("1"))
                {
                    check(AudioQueueSetParameter(self.queue, 1, 0.0))?; // kAudioQueueParam_Volume
                }
                for _ in 0..3 {
                    let mut buffer = null_mut();
                    check(AudioQueueAllocateBuffer(
                        self.queue,
                        (FRAMES * 8) as u32,
                        &mut buffer,
                    ))?;
                    refill(data, self.queue, buffer);
                }
                if self.mix.lock().map_err(|_| "audio unavailable")?.failed {
                    return Err("initial audio render failed".into());
                }
            }
            check(if on {
                AudioQueueStart(self.queue, null())
            } else {
                AudioQueuePause(self.queue)
            })?;
        }
        self.running = on;
        Ok(())
    }
    pub fn close(&mut self) {
        if !self.queue.is_null() {
            // SAFETY: never called from the callback. Dispose(true) synchronizes
            // with the last refill before Mix and its memory-backed files drop.
            unsafe {
                AudioQueueDispose(self.queue, 1);
            }
            self.running = false;
            self.queue = null_mut();
        }
    }
}
impl Drop for Output {
    fn drop(&mut self) {
        self.close();
    }
}
unsafe extern "C" fn refill(data: Handle, queue: Handle, buffer: *mut Buffer) {
    // SAFETY: AudioQueue returns an exclusively writable allocated buffer to
    // this callback. Output owns the mutex until all callbacks have finished.
    unsafe {
        let Ok(mut mix) = (&*data.cast::<Mutex<Mix>>()).lock() else {
            return;
        };
        let bytes = (FRAMES * 8) as u32;
        if buffer.is_null()
            || (*buffer).capacity < bytes
            || (*buffer).data.is_null()
            || !(*buffer).data.is_aligned()
        {
            mix.failed = true;
            return;
        }
        // An allocated queue buffer is uninitialized on its first fill.
        (*buffer).data.write_bytes(0, FRAMES * 2);
        let output = std::slice::from_raw_parts_mut((*buffer).data, FRAMES * 2);
        mix.render(output);
        drop(mix);
        (*buffer).size = bytes;
        if AudioQueueEnqueueBuffer(queue, buffer, 0, null()) != 0
            && let Ok(mut mix) = (&*data.cast::<Mutex<Mix>>()).lock()
        {
            mix.failed = true;
        }
    }
}

// Cocoa file callbacks see only this boxed slice. No file system access and
// no need to decompress minutes of stereo music into the page's memory.
struct Bytes(Box<[u8]>);
unsafe extern "C" fn size(data: Handle) -> i64 {
    let data = unsafe { &*data.cast::<Bytes>() };
    data.0.len() as i64
}
unsafe extern "C" fn read(
    data: Handle,
    offset: i64,
    count: u32,
    dest: Handle,
    actual: *mut u32,
) -> Status {
    // SAFETY: the Box outlives AudioFileClose; the destination and actual count
    // are supplied by AudioToolbox. A short read is legal at end of data.
    unsafe {
        let bytes = &(*data.cast::<Bytes>()).0;
        let src = bytes.get(offset as usize..).unwrap_or_default();
        let n = (count as usize).min(src.len());
        if n != 0 {
            std::ptr::copy_nonoverlapping(src.as_ptr(), dest.cast(), n);
        }
        *actual = n as u32;
    }
    0
}

pub(super) struct Decoder {
    bytes: Box<Bytes>,
    file: Handle,
    decoder: Handle,
    format: Format,
    pub duration: f64,
    // Decode before resolving play(), including when a Web Audio context
    // already owns the running output queue. Preserve that first block.
    first: Option<Box<[f32]>>,
}
// SAFETY: Core Audio file APIs permit cross-thread use, but not concurrent
// operations. Once moved to the output, access is serialized by the mix lock.
unsafe impl Send for Decoder {}
impl Drop for Decoder {
    fn drop(&mut self) {
        // SAFETY: WrapAudioFileID borrows the file; release the wrapper first.
        unsafe {
            if !self.decoder.is_null() {
                ExtAudioFileDispose(self.decoder);
            }
            if !self.file.is_null() {
                AudioFileClose(self.file);
            }
        }
    }
}
impl Decoder {
    pub fn open(bytes: Vec<u8>) -> Result<Self, String> {
        let mut d = Self {
            bytes: Box::new(Bytes(bytes.into_boxed_slice())),
            file: null_mut(),
            decoder: null_mut(),
            format: Format::default(),
            duration: 0.0,
            first: None,
        };
        // SAFETY: the out-pointers have the corresponding Core Audio types;
        // callbacks use only the stable boxed data, kept alive even on error.
        unsafe {
            check(AudioFileOpenWithCallbacks(
                (&raw const *d.bytes).cast_mut().cast(),
                read,
                null_mut(),
                size,
                null_mut(),
                0,
                &mut d.file,
            ))?;
            check(ExtAudioFileWrapAudioFileID(d.file, 0, &mut d.decoder))?;
            let mut len = size_of::<Format>() as u32;
            check(ExtAudioFileGetProperty(
                d.decoder,
                u32::from_be_bytes(*b"ffmt"),
                &mut len,
                (&raw mut d.format).cast(),
            ))?;
            let f = &d.format;
            if !matches!(&f.format.to_be_bytes(), b"aac " | b".mp3" | b"lpcm")
                || !(1..=2).contains(&f.channels)
                || !(8000.0..=96000.0).contains(&f.rate)
            {
                return Err("unsupported inline audio format".into());
            }
            let mut frames = 0_i64;
            let mut len = size_of::<i64>() as u32;
            check(ExtAudioFileGetProperty(
                d.decoder,
                u32::from_be_bytes(*b"#frm"),
                &mut len,
                (&raw mut frames).cast(),
            ))?;
            d.duration = frames as f64 / f.rate;
            if !(0.0 < d.duration && d.duration <= 1800.0) {
                return Err("unsupported audio duration".into());
            }
            let pcm = Format::pcm(f.channels);
            check(ExtAudioFileSetProperty(
                d.decoder,
                u32::from_be_bytes(*b"cfmt"),
                size_of::<Format>() as u32,
                (&raw const pcm).cast(),
            ))?;
        }
        let mut first = vec![0.0; FRAMES * 2];
        let n = d
            .mix(&mut first, 1.0)
            .filter(|&n| n > 0)
            .ok_or("empty or undecodable media")?;
        first.truncate(n * 2);
        d.first = Some(first.into_boxed_slice());
        Ok(d)
    }
    pub fn seek(&mut self, time: f64) -> Result<(), String> {
        self.first = None;
        // SAFETY: the decoder is open; seek takes source frames, not client frames.
        check(unsafe {
            ExtAudioFileSeek(
                self.decoder,
                (time.clamp(0.0, self.duration) * self.format.rate) as i64,
            )
        })
    }
    pub fn mix(&mut self, output: &mut [f32], volume: f32) -> Option<usize> {
        if let Some(first) = self.first.take() {
            for (dst, src) in output.iter_mut().zip(first.iter()) {
                *dst += *src * volume;
            }
            return Some(first.len().min(output.len()) / 2);
        }
        let channels = self.format.channels;
        let mut pcm = [0.0_f32; FRAMES * 2];
        let max = (output.len() / 2).min(FRAMES);
        let mut n = max as u32;
        let mut list = AudioBufferList {
            count: 1,
            buffer: AudioBuffer {
                channels,
                size: channels * n * 4,
                data: pcm.as_mut_ptr(),
            },
        };
        // SAFETY: one interleaved buffer large enough for n frames of client PCM.
        let code = unsafe { ExtAudioFileRead(self.decoder, &mut n, &mut list) };
        if code != 0 || n as usize > max {
            return None;
        }
        for (src, dst) in pcm
            .chunks_exact(channels as usize)
            .take(n as usize)
            .zip(output.as_chunks_mut::<2>().0)
        {
            dst[0] += src[0] * volume;
            dst[1] += src[src.len() - 1] * volume;
        }
        Some(n as usize)
    }
}
