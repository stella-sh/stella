//! The only native GL names in the WebGL API which are addresses are sync
//! objects. Use a separate worker-local table with opaque numeric keys.
use super::*;

pub(super) const MAX_WAIT_NS: i32 = 10_000_000;
pub(super) const GPU_DISJOINT: u32 = 0x8FBB;
const TIME_ELAPSED: u32 = 0x88BF;
const TIMESTAMP: u32 = 0x8E28;
const QUERY_COUNTER_BITS: u32 = 0x8864;
#[derive(Default)]
pub(super) struct Fences {
    next: u32,
    names: HashMap<u32, gl::NativeFence>,
}
impl Dispatch {
    pub(super) fn sync_call(&mut self, op: &str, a: Args) -> Response {
        let g = &self.gl;
        let id = a.u(0)?;
        // SAFETY: only handles issued by ANGLE in this context are passed to
        // these functions. The IPC handle is not a pointer or pointer offset.
        unsafe {
            if op == "fenceSync" {
                if id != gl::SYNC_GPU_COMMANDS_COMPLETE {
                    return self.error(gl::INVALID_ENUM);
                }
                if a.u(1)? != 0 {
                    return self.error(gl::INVALID_VALUE);
                }
                if self.fences.names.len() >= 4096 {
                    return Err("sync limit".into());
                }
                let key = self.fences.next.checked_add(1).ok_or("sync name limit")?;
                let fence = g.fence_sync(id, 0)?;
                if fence.0.is_null() {
                    return Err("sync creation failed".into());
                }
                self.fences.next = key;
                self.fences.names.insert(key, fence);
                return Ok(json!(key).into());
            }
            let Some(fence) = self.fences.names.get(&id).copied() else {
                if op == "isSync" {
                    return Ok(json!(false).into());
                }
                return self.error(gl::INVALID_VALUE);
            };
            match op {
                "isSync" => return Ok(json!(g.is_sync(fence)).into()),
                "deleteSync" => {
                    self.fences.names.remove(&id);
                    g.delete_sync(fence)
                }
                "waitSync" => {
                    if a.u(1)? != 0 || a.number(2)? != -1.0 {
                        return self.error(gl::INVALID_VALUE);
                    }
                    g.wait_sync(fence, 0, u64::MAX)
                }
                "clientWaitSync" => {
                    let timeout = a.number(2)?;
                    if !(0.0..=MAX_WAIT_NS as f64).contains(&timeout) {
                        self.error(gl::INVALID_OPERATION)?;
                        return Ok(json!(gl::WAIT_FAILED).into());
                    }
                    return Ok(json!(g.client_wait_sync(fence, a.u(1)?, timeout as i32)).into());
                }
                "getSyncParameter" => {
                    let p = a.u(1)?;
                    if !matches!(
                        p,
                        gl::OBJECT_TYPE | gl::SYNC_STATUS | gl::SYNC_CONDITION | gl::SYNC_FLAGS
                    ) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    return Ok(json!(g.get_sync_parameter_i32(fence, p)).into());
                }
                _ => return Err(format!("unsupported sync method {op}")),
            }
        }
        Ok(Default::default())
    }
    pub(super) fn query_call(&mut self, op: &str, a: Args) -> Response {
        let g = &self.gl;
        unsafe {
            match op {
                "createQuery" => return self.objects.add(g.create_query()?),
                "deleteQuery" => {
                    if let Some(q) = self.objects.remove(a.u(0)?)? {
                        g.delete_query(q)
                    }
                }
                "isQuery" => {
                    return Ok(json!(
                        self.extra.is_query.ok_or("glIsQuery unavailable")?(a.u(0)?) != 0
                    )
                    .into());
                }
                "beginQuery" | "endQuery" | "getQuery" => {
                    let target = a.u(0)?;
                    let timer = self.extra.has("EXT_disjoint_timer_query_webgl2");
                    if timer && op == "getQuery" && a.u(1)? == QUERY_COUNTER_BITS {
                        // Zero bits is how the extension says there are no timestamps, only elapsed time.
                        return match target {
                            TIME_ELAPSED => Ok(json!(64).into()),
                            TIMESTAMP => Ok(json!(0).into()),
                            _ => self.error(gl::INVALID_ENUM),
                        };
                    }
                    if !matches!(
                        target,
                        gl::ANY_SAMPLES_PASSED
                            | gl::ANY_SAMPLES_PASSED_CONSERVATIVE
                            | gl::TRANSFORM_FEEDBACK_PRIMITIVES_WRITTEN
                    ) && !(timer && target == TIME_ELAPSED)
                    {
                        return self.error(gl::INVALID_ENUM);
                    }
                    match op {
                        "beginQuery" => g.begin_query(target, self.objects.get(a.u(1)?)?),
                        "endQuery" => g.end_query(target),
                        _ => {
                            if a.u(1)? != gl::CURRENT_QUERY {
                                return self.error(gl::INVALID_ENUM);
                            }
                            let mut result = 0;
                            self.extra.query.ok_or("glGetQueryiv unavailable")?(
                                target,
                                gl::CURRENT_QUERY,
                                &mut result,
                            );
                            return Ok(json!(result).into());
                        }
                    }
                }
                "getQueryParameter" => {
                    let p = a.u(1)?;
                    if !matches!(p, gl::QUERY_RESULT | gl::QUERY_RESULT_AVAILABLE) {
                        return self.error(gl::INVALID_ENUM);
                    }
                    // glow 0.17 selects the EXT entry point when a desktop-only
                    // query-buffer symbol is absent. In hardened GLES 3 that
                    // extension is disabled; use the core scalar getter.
                    let q = self.objects.get::<gl::NativeQuery>(a.u(0)?)?;
                    let mut result = 0u64;
                    self.collect_errors()?;
                    if self.extra.has("EXT_disjoint_timer_query_webgl2")
                        && let Some(get) = self.extra.query_time
                    {
                        // An elapsed time in nanoseconds passes 32 bits after four seconds.
                        get(q.id(), p, &mut result)
                    } else {
                        let mut word = 0;
                        self.extra
                            .query_object
                            .ok_or("missing glGetQueryObjectuiv")?(
                            q.id(), p, &mut word
                        );
                        result = word.into()
                    }
                    if self.collect_errors()? {
                        return Ok(Default::default());
                    }
                    return Ok(if p == gl::QUERY_RESULT_AVAILABLE {
                        json!(result != 0)
                    } else {
                        json!(result)
                    }
                    .into());
                }
                _ => return Err(format!("unsupported query method {op}")),
            }
        }
        Ok(Default::default())
    }
}
