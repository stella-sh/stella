//! Worker half: import private host allocations as textures outside the JS
//! object namespace. Never expose the memory/semaphore entrypoints to scripts.
use super::{NEW, SLOTS, USAGE};
use crate::{Socket, angle::Surface, dispatch::Dispatch, io_error, mailbox};
use glow::{self as gl, HasContext};
use std::{
    ffi::{c_char, c_void},
    io::Read,
    os::fd::{IntoRawFd, OwnedFd},
    ptr,
};

const OPAQUE_FD: u32 = 0x9586;
const DEDICATED_MEMORY_OBJECT: u32 = 0x9581;
const LAYOUT_TRANSFER_SRC: u32 = 0x9592;

type MemoryParam = unsafe extern "system" fn(u32, u32, *const i32);
type ImportFd = unsafe extern "system" fn(u32, u64, u32, i32);
type TextureStorage =
    unsafe extern "system" fn(u32, i32, u32, i32, i32, u32, u64, u32, u32, *const c_void);
type SemaphoreFd = unsafe extern "system" fn(u32, u32, i32);
type Generate = unsafe extern "system" fn(i32, *mut u32);
type Delete = unsafe extern "system" fn(i32, *const u32);
type Barrier = unsafe extern "system" fn(u32, u32, *const u32, u32, *const u32, *const u32);
type Blit = unsafe extern "system" fn(i32, i32, i32, i32, i32, i32, i32, i32, u32, u32);

struct Imported {
    fbo: gl::NativeFramebuffer,
    texture: gl::NativeTexture,
    semaphore: u32,
    dimensions: (u32, u32),
}
pub(crate) struct Exporter {
    pool: [Option<Imported>; SLOTS],
    create: Generate,
    delete: Delete,
    parameter: MemoryParam,
    import: ImportFd,
    storage: TextureStorage,
    sem_create: Generate,
    sem_delete: Delete,
    sem_import: SemaphoreFd,
    signal: Barrier,
    wait: Barrier,
    blit: Blit,
}

impl Exporter {
    pub(crate) fn new(surface: &Surface) -> Result<Self, String> {
        // SAFETY: the pinned ANGLE library owns all these symbols, whose names
        // and signatures are fixed by GL_EXT_* and GL_ANGLE_memory_object_flags.
        unsafe {
            macro_rules! proc {
                ($ty:ty, $s:expr) => {{
                    let addr = surface.proc($s);
                    if addr.is_null() {
                        return Err(format!("missing ANGLE {}", $s));
                    }
                    std::mem::transmute::<*const c_void, $ty>(addr)
                }};
            }
            surface.verify_gpu()?;
            let request = proc!(
                unsafe extern "system" fn(*const c_char),
                "glRequestExtensionANGLE"
            );
            let error = proc!(unsafe extern "system" fn() -> u32, "glGetError");
            let get = proc!(
                unsafe extern "system" fn(u32) -> *const c_char,
                "glGetString"
            );
            let es2 = [
                c"GL_EXT_texture_storage",
                c"GL_OES_rgb8_rgba8",
                c"GL_ANGLE_framebuffer_blit",
            ];
            let required = [
                c"GL_EXT_memory_object",
                c"GL_EXT_memory_object_fd",
                c"GL_ANGLE_memory_object_flags",
                c"GL_EXT_semaphore",
                c"GL_EXT_semaphore_fd",
            ];
            let names = required.iter().chain(es2.iter().filter(|_| surface.webgl1));
            for name in names.clone() {
                request(name.as_ptr());
            }
            let extensions = get(gl::EXTENSIONS);
            if extensions.is_null() || error() != gl::NO_ERROR {
                return Err("WebGL sharing unsupported".into());
            }
            let enabled = std::ffi::CStr::from_ptr(extensions).to_bytes();
            for name in names {
                if !enabled
                    .split(|&b| b == b' ')
                    .any(|available| available == name.to_bytes())
                {
                    return Err(format!("WebGL sharing unsupported: {name:?}"));
                }
            }
            Ok(Self {
                pool: Default::default(),
                create: proc!(Generate, "glCreateMemoryObjectsEXT"),
                delete: proc!(Delete, "glDeleteMemoryObjectsEXT"),
                parameter: proc!(MemoryParam, "glMemoryObjectParameterivEXT"),
                import: proc!(ImportFd, "glImportMemoryFdEXT"),
                storage: proc!(TextureStorage, "glTexStorageMemFlags2DANGLE"),
                sem_create: proc!(Generate, "glGenSemaphoresEXT"),
                sem_delete: proc!(Delete, "glDeleteSemaphoresEXT"),
                sem_import: proc!(SemaphoreFd, "glImportSemaphoreFdEXT"),
                signal: proc!(Barrier, "glSignalSemaphoreEXT"),
                wait: proc!(Barrier, "glWaitSemaphoreEXT"),
                blit: proc!(
                    Blit,
                    if surface.webgl1 {
                        "glBlitFramebufferANGLE"
                    } else {
                        "glBlitFramebuffer"
                    }
                ),
            })
        }
    }

    fn import(
        &self,
        socket: &mut Socket,
        g: &gl::Context,
        w: u32,
        h: u32,
    ) -> Result<Imported, String> {
        let mut bytes = [0; 8];
        socket.read_exact(&mut bytes).map_err(io_error)?;
        let receive = || -> Result<OwnedFd, String> {
            mailbox::transfer(socket, None)?.ok_or_else(|| "missing GPU allocation".into())
        };
        let memory = receive()?;
        let sync = receive()?;
        // SAFETY: both fds are from the host, which created dedicated optimal
        // VkImages using matching flags, size, usage, sample count and device.
        // Ownership of each fd passes to ANGLE. Failure terminates the worker.
        unsafe {
            let mut mem = 0;
            (self.create)(1, &mut mem);
            (self.parameter)(mem, DEDICATED_MEMORY_OBJECT, &1);
            (self.import)(
                mem,
                u64::from_le_bytes(bytes),
                OPAQUE_FD,
                memory.into_raw_fd(),
            );
            let mut semaphore = 0;
            (self.sem_create)(1, &mut semaphore);
            (self.sem_import)(semaphore, OPAQUE_FD, sync.into_raw_fd());
            let saved = g.get_parameter_texture(gl::TEXTURE_BINDING_2D);
            let texture = g.create_texture()?;
            g.bind_texture(gl::TEXTURE_2D, Some(texture));
            (self.storage)(
                gl::TEXTURE_2D,
                1,
                gl::RGBA8,
                w as i32,
                h as i32,
                mem,
                0,
                0,
                USAGE,
                ptr::null(),
            );
            (self.delete)(1, &mem);
            g.bind_texture(gl::TEXTURE_2D, saved);
            let fbo = g.create_framebuffer()?;
            g.bind_framebuffer(gl::DRAW_FRAMEBUFFER, Some(fbo));
            g.framebuffer_texture_2d(
                gl::DRAW_FRAMEBUFFER,
                gl::COLOR_ATTACHMENT0,
                gl::TEXTURE_2D,
                Some(texture),
                0,
            );
            let status = g.check_framebuffer_status(gl::DRAW_FRAMEBUFFER);
            let error = g.get_error();
            if error != gl::NO_ERROR || status != gl::FRAMEBUFFER_COMPLETE {
                return Err(format!(
                    "WebGL Vulkan import: GL {error:#x}, framebuffer {status:#x}"
                ));
            }
            Ok(Imported {
                fbo,
                texture,
                semaphore,
                dimensions: (w, h),
            })
        }
    }

    #[allow(clippy::too_many_arguments)] // common desktop exporter contract
    pub(crate) fn present(
        &mut self,
        socket: &mut Socket,
        _surface: &Surface,
        d: &mut Dispatch,
        w: u32,
        h: u32,
        preserve: bool,
        slot: u8,
    ) -> Result<(), String> {
        let index = (slot & !NEW) as usize;
        if index >= SLOTS {
            return Err("invalid WebGL slot".into());
        }
        d.present_gpu(w, h, preserve, |g| {
            // SAFETY: Dispatch handles read and draw framebuffer and scissor
            // state. This context and all private names belong to this thread.
            unsafe {
                if slot & NEW != 0 {
                    if let Some(old) = self.pool[index].take() {
                        g.delete_framebuffer(old.fbo);
                        g.delete_texture(old.texture);
                        (self.sem_delete)(1, &old.semaphore);
                    }
                    self.pool[index] = Some(self.import(socket, g, w, h)?);
                }
                let image = self.pool[index].as_ref().ok_or("missing GPU slot")?;
                if image.dimensions != (w, h) {
                    return Err("WebGL slot size mismatch".into());
                }
                let name = image.texture.0.get();
                if slot & NEW == 0 {
                    // The host never sends the token again until the previous
                    // copy has completed and released the image to EXTERNAL.
                    (self.wait)(
                        image.semaphore,
                        0,
                        ptr::null(),
                        1,
                        &name,
                        &LAYOUT_TRANSFER_SRC,
                    );
                }
                g.bind_framebuffer(gl::DRAW_FRAMEBUFFER, Some(image.fbo));
                let (w, h) = (w as i32, h as i32);
                (self.blit)(0, 0, w, h, 0, 0, w, h, gl::COLOR_BUFFER_BIT, gl::NEAREST);
                (self.signal)(
                    image.semaphore,
                    0,
                    ptr::null(),
                    1,
                    &name,
                    &LAYOUT_TRANSFER_SRC,
                );
                // Finish the queue ownership release before sending the ACK.
                // This waits only in the worker; no framebuffer bytes leave VRAM.
                g.finish();
                Ok(())
            }
        })
    }
}
