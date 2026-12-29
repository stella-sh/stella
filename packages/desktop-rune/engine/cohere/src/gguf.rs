use std::collections::HashMap;
#[cfg(unix)]
use std::fs::File;
use std::path::Path;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GgmlType {
    F32 = 0,
    F16 = 1,
    Q8_0 = 8,
    Q6K = 14,
    MxFp4 = 39,
}

impl GgmlType {
    pub fn from_u32(v: u32) -> Result<Self, String> {
        match v {
            0 => Ok(Self::F32),
            1 => Ok(Self::F16),
            8 => Ok(Self::Q8_0),
            14 => Ok(Self::Q6K),
            39 => Ok(Self::MxFp4),
            other => Err(format!("Unsupported GGML tensor type {other}")),
        }
    }

    pub fn block_size(self) -> usize {
        match self {
            Self::F32 => 1,
            Self::F16 => 1,
            Self::Q8_0 => 32,
            Self::Q6K => 256,
            Self::MxFp4 => 32,
        }
    }

    pub fn type_size(self) -> usize {
        match self {
            Self::F32 => 4,
            Self::F16 => 2,
            Self::Q8_0 => 34,
            Self::Q6K => 210,
            Self::MxFp4 => 17,
        }
    }
}

#[derive(Debug, Clone)]
pub enum GgufValue {
    U8(u8),
    I8(i8),
    U16(u16),
    I16(i16),
    U32(u32),
    I32(i32),
    F32(f32),
    Bool(bool),
    Str(String),
    U64(u64),
    I64(i64),
    F64(f64),
    Array(Vec<GgufValue>),
}

impl GgufValue {
    pub fn as_u32(&self) -> Option<u32> {
        match *self {
            Self::U32(v) => Some(v),
            Self::I32(v) if v >= 0 => Some(v as u32),
            Self::U64(v) => Some(v as u32),
            _ => None,
        }
    }
    pub fn as_f32(&self) -> Option<f32> {
        match *self {
            Self::F32(v) => Some(v),
            Self::F64(v) => Some(v as f32),
            _ => None,
        }
    }
    pub fn as_f64(&self) -> Option<f64> {
        match *self {
            Self::F64(v) => Some(v),
            Self::F32(v) => Some(v as f64),
            _ => None,
        }
    }
    pub fn as_str(&self) -> Option<&str> {
        match self {
            Self::Str(s) => Some(s.as_str()),
            _ => None,
        }
    }
    pub fn as_array(&self) -> Option<&[GgufValue]> {
        match self {
            Self::Array(a) => Some(a.as_slice()),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct TensorInfo {
    pub name: String,
    pub dims: Vec<usize>,
    pub ttype: GgmlType,
    pub offset: usize,
    pub nbytes: usize,
}

#[cfg(windows)]
mod win_mmap {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    type HANDLE = *mut core::ffi::c_void;
    type DWORD = u32;
    type BOOL = i32;
    const INVALID_HANDLE_VALUE: HANDLE = (-1isize) as HANDLE;
    const GENERIC_READ: DWORD = 0x8000_0000;
    const FILE_SHARE_READ: DWORD = 0x0000_0001;
    const OPEN_EXISTING: DWORD = 3;
    const FILE_ATTRIBUTE_NORMAL: DWORD = 0x80;
    const PAGE_READONLY: DWORD = 0x02;
    const FILE_MAP_READ: DWORD = 0x0004;

    #[link(name = "kernel32")]
    unsafe extern "system" {
        fn CreateFileW(
            lpFileName: *const u16,
            dwDesiredAccess: DWORD,
            dwShareMode: DWORD,
            lpSecurityAttributes: *const core::ffi::c_void,
            dwCreationDisposition: DWORD,
            dwFlagsAndAttributes: DWORD,
            hTemplateFile: HANDLE,
        ) -> HANDLE;
        fn GetFileSizeEx(hFile: HANDLE, lpFileSize: *mut i64) -> BOOL;
        fn CreateFileMappingW(
            hFile: HANDLE,
            lpFileMappingAttributes: *const core::ffi::c_void,
            flProtect: DWORD,
            dwMaximumSizeHigh: DWORD,
            dwMaximumSizeLow: DWORD,
            lpName: *const u16,
        ) -> HANDLE;
        fn MapViewOfFile(
            hFileMappingObject: HANDLE,
            dwDesiredAccess: DWORD,
            dwFileOffsetHigh: DWORD,
            dwFileOffsetLow: DWORD,
            dwNumberOfBytesToMap: usize,
        ) -> *mut u8;
        fn UnmapViewOfFile(lpBaseAddress: *const core::ffi::c_void) -> BOOL;
        fn CloseHandle(hObject: HANDLE) -> BOOL;
    }

    pub struct WinMmap {
        pub ptr: *mut u8,
        pub len: usize,
        map_handle: HANDLE,
        file_handle: HANDLE,
    }

    impl WinMmap {
        pub fn open(path: &Path) -> Result<Self, String> {
            let wide: Vec<u16> = OsStr::new(path)
                .encode_wide()
                .chain(std::iter::once(0))
                .collect();
            unsafe {
                let file_handle = CreateFileW(
                    wide.as_ptr(),
                    GENERIC_READ,
                    FILE_SHARE_READ,
                    std::ptr::null(),
                    OPEN_EXISTING,
                    FILE_ATTRIBUTE_NORMAL,
                    std::ptr::null_mut(),
                );
                if file_handle == INVALID_HANDLE_VALUE || file_handle.is_null() {
                    return Err(format!("CreateFileW failed for {:?}", path));
                }
                let mut size: i64 = 0;
                if GetFileSizeEx(file_handle, &mut size) == 0 || size <= 0 {
                    CloseHandle(file_handle);
                    return Err(format!("GetFileSizeEx failed for {:?}", path));
                }
                let len = size as usize;
                let map_handle = CreateFileMappingW(
                    file_handle,
                    std::ptr::null(),
                    PAGE_READONLY,
                    0,
                    0,
                    std::ptr::null(),
                );
                if map_handle.is_null() {
                    CloseHandle(file_handle);
                    return Err(format!("CreateFileMappingW failed for {:?}", path));
                }
                let ptr = MapViewOfFile(map_handle, FILE_MAP_READ, 0, 0, 0);
                if ptr.is_null() {
                    CloseHandle(map_handle);
                    CloseHandle(file_handle);
                    return Err(format!("MapViewOfFile failed for {:?}", path));
                }
                Ok(Self {
                    ptr,
                    len,
                    map_handle,
                    file_handle,
                })
            }
        }
    }

    impl Drop for WinMmap {
        fn drop(&mut self) {
            unsafe {
                if !self.ptr.is_null() {
                    UnmapViewOfFile(self.ptr as *const core::ffi::c_void);
                }
                if !self.map_handle.is_null() {
                    CloseHandle(self.map_handle);
                }
                if !self.file_handle.is_null() && self.file_handle != INVALID_HANDLE_VALUE {
                    CloseHandle(self.file_handle);
                }
            }
        }
    }
}

enum Backing {
    #[cfg(windows)]
    WinMmap(win_mmap::WinMmap),
    #[cfg(unix)]
    Mmap {
        ptr: *mut u8,
        len: usize,
    },
    Owned(Vec<u8>),
}

unsafe impl Send for Backing {}
unsafe impl Sync for Backing {}

impl Backing {
    fn as_slice(&self) -> &[u8] {
        match self {
            #[cfg(unix)]
            Backing::Mmap { ptr, len } => unsafe { std::slice::from_raw_parts(*ptr, *len) },
            #[cfg(windows)]
            Backing::WinMmap(m) => unsafe { std::slice::from_raw_parts(m.ptr, m.len) },
            Backing::Owned(v) => v.as_slice(),
        }
    }
}

#[cfg(unix)]
impl Drop for Backing {
    fn drop(&mut self) {
        if let Backing::Mmap { ptr, len } = *self {
            if !ptr.is_null() && len > 0 {
                unsafe {
                    libc::munmap(ptr as *mut libc::c_void, len);
                }
            }
        }
    }
}

pub struct GgufFile {
    backing: Backing,
    pub kv: HashMap<String, GgufValue>,
    pub tensors: HashMap<String, TensorInfo>,
    pub data_offset: usize,
}

struct Cursor<'a> {
    data: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn read_bytes(&mut self, n: usize) -> Result<&'a [u8], String> {
        if self.pos + n > self.data.len() {
            return Err(format!("GGUF EOF at {} (need {})", self.pos, n));
        }
        let s = &self.data[self.pos..self.pos + n];
        self.pos += n;
        Ok(s)
    }
    fn u8(&mut self) -> Result<u8, String> {
        Ok(self.read_bytes(1)?[0])
    }
    fn u16(&mut self) -> Result<u16, String> {
        Ok(u16::from_le_bytes(self.read_bytes(2)?.try_into().unwrap()))
    }
    fn u32(&mut self) -> Result<u32, String> {
        Ok(u32::from_le_bytes(self.read_bytes(4)?.try_into().unwrap()))
    }
    fn u64(&mut self) -> Result<u64, String> {
        Ok(u64::from_le_bytes(self.read_bytes(8)?.try_into().unwrap()))
    }
    fn f32(&mut self) -> Result<f32, String> {
        Ok(f32::from_le_bytes(self.read_bytes(4)?.try_into().unwrap()))
    }
    fn f64(&mut self) -> Result<f64, String> {
        Ok(f64::from_le_bytes(self.read_bytes(8)?.try_into().unwrap()))
    }
    fn string(&mut self) -> Result<String, String> {
        let len = self.u64()? as usize;
        let b = self.read_bytes(len)?;
        Ok(String::from_utf8_lossy(b).into_owned())
    }
    fn value(&mut self, vtype: u32) -> Result<GgufValue, String> {
        Ok(match vtype {
            0 => GgufValue::U8(self.u8()?),
            1 => GgufValue::I8(self.u8()? as i8),
            2 => GgufValue::U16(self.u16()?),
            3 => GgufValue::I16(self.u16()? as i16),
            4 => GgufValue::U32(self.u32()?),
            5 => GgufValue::I32(self.u32()? as i32),
            6 => GgufValue::F32(self.f32()?),
            7 => GgufValue::Bool(self.u8()? != 0),
            8 => GgufValue::Str(self.string()?),
            9 => {
                let etype = self.u32()?;
                let elen = self.u64()? as usize;
                // Fast-skip large byte arrays like precompiled_charsmap that we don't need for decode
                let mut arr = Vec::with_capacity(elen.min(65536));
                for _ in 0..elen {
                    arr.push(self.value(etype)?);
                }
                GgufValue::Array(arr)
            }
            10 => GgufValue::U64(self.u64()?),
            11 => GgufValue::I64(self.u64()? as i64),
            12 => GgufValue::F64(self.f64()?),
            other => return Err(format!("Unknown GGUF value type {other}")),
        })
    }
}

impl GgufFile {
    pub fn open<P: AsRef<Path>>(path: P, use_mmap: bool) -> Result<Self, String> {
        let path = path.as_ref();
        let backing = if use_mmap {
            #[cfg(unix)]
            {
                use std::os::unix::io::AsRawFd;
                let file = File::open(path).map_err(|e| format!("open {:?}: {e}", path))?;
                let len = file
                    .metadata()
                    .map_err(|e| format!("stat {:?}: {e}", path))?
                    .len() as usize;
                if len == 0 {
                    return Err("Empty GGUF file".into());
                }
                let ptr = unsafe {
                    libc::mmap(
                        std::ptr::null_mut(),
                        len,
                        libc::PROT_READ,
                        libc::MAP_PRIVATE,
                        file.as_raw_fd(),
                        0,
                    )
                };
                if ptr == libc::MAP_FAILED {
                    return Err(format!("mmap failed for {:?}", path));
                }
                Backing::Mmap {
                    ptr: ptr as *mut u8,
                    len,
                }
            }
            #[cfg(windows)]
            {
                Backing::WinMmap(win_mmap::WinMmap::open(path)?)
            }
            #[cfg(all(not(unix), not(windows)))]
            {
                Backing::Owned(std::fs::read(path).map_err(|e| format!("read {:?}: {e}", path))?)
            }
        } else {
            Backing::Owned(std::fs::read(path).map_err(|e| format!("read {:?}: {e}", path))?)
        };

        let mut cur = Cursor {
            data: backing.as_slice(),
            pos: 0,
        };
        let magic = cur.read_bytes(4)?;
        if magic != b"GGUF" {
            return Err(format!("Bad GGUF magic: {:?}", magic));
        }
        let version = cur.u32()?;
        if version != 3 {
            return Err(format!("Unsupported GGUF version {version}"));
        }
        let n_tensors = cur.u64()? as usize;
        let n_kv = cur.u64()? as usize;

        let mut kv = HashMap::with_capacity(n_kv);
        for _ in 0..n_kv {
            let k = cur.string()?;
            let vt = cur.u32()?;
            // Skip huge arrays we don't need (precompiled_charsmap, merges, ctc token_to_label)
            if vt == 9
                && (k == "tokenizer.ggml.precompiled_charsmap"
                    || k == "tokenizer.ggml.merges"
                    || k.contains("ctc"))
            {
                let etype = cur.u32()?;
                let elen = cur.u64()? as usize;
                match etype {
                    0 | 1 | 7 => {
                        cur.pos += elen;
                    }
                    2 | 3 => {
                        cur.pos += elen * 2;
                    }
                    4 | 5 | 6 => {
                        cur.pos += elen * 4;
                    }
                    10 | 11 | 12 => {
                        cur.pos += elen * 8;
                    }
                    8 => {
                        for _ in 0..elen {
                            let slen = cur.u64()? as usize;
                            cur.pos += slen;
                        }
                    }
                    _ => {
                        for _ in 0..elen {
                            let _ = cur.value(etype)?;
                        }
                    }
                }
                continue;
            }
            let v = cur.value(vt)?;
            kv.insert(k, v);
        }

        let alignment = kv
            .get("general.alignment")
            .and_then(|v| v.as_u32())
            .unwrap_or(32) as usize;

        let mut tensors = HashMap::with_capacity(n_tensors);
        for _ in 0..n_tensors {
            let name = cur.string()?;
            let nd = cur.u32()? as usize;
            let mut dims = Vec::with_capacity(nd);
            let mut nelems = 1usize;
            for _ in 0..nd {
                let d = cur.u64()? as usize;
                dims.push(d);
                nelems *= d;
            }
            let ttype = GgmlType::from_u32(cur.u32()?)?;
            let offset = cur.u64()? as usize;
            let bs = ttype.block_size();
            let ts = ttype.type_size();
            let nbytes = (nelems / bs) * ts;
            tensors.insert(
                name.clone(),
                TensorInfo {
                    name,
                    dims,
                    ttype,
                    offset,
                    nbytes,
                },
            );
        }

        let data_offset = (cur.pos + alignment - 1) / alignment * alignment;

        Ok(Self {
            backing,
            kv,
            tensors,
            data_offset,
        })
    }

    pub fn tensor_info(&self, name: &str) -> Result<&TensorInfo, String> {
        self.tensors
            .get(name)
            .ok_or_else(|| format!("Missing tensor: {name}"))
    }

    pub fn tensor_bytes(&self, name: &str) -> Result<&[u8], String> {
        let info = self.tensor_info(name)?;
        let start = self.data_offset + info.offset;
        let end = start + info.nbytes;
        let slice = self.backing.as_slice();
        if end > slice.len() {
            return Err(format!("Tensor {name} out of bounds"));
        }
        Ok(&slice[start..end])
    }

    pub fn tensor_f32(&self, name: &str) -> Result<Vec<f32>, String> {
        let info = self.tensor_info(name)?;
        if info.ttype != GgmlType::F32 {
            return Err(format!("Tensor {name} is {:?}, expected F32", info.ttype));
        }
        let bytes = self.tensor_bytes(name)?;
        let n = bytes.len() / 4;
        let mut out = vec![0.0f32; n];
        for (i, chunk) in bytes.chunks_exact(4).enumerate() {
            out[i] = f32::from_le_bytes([chunk[0], chunk[1], chunk[2], chunk[3]]);
        }
        Ok(out)
    }
}
