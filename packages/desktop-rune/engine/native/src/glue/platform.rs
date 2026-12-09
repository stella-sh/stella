use stella_jsvm::{JsError, Module, Value};

use super::err;
use crate::platform::{self, MediaKind};

fn kind(s: &str) -> Result<MediaKind, JsError> {
    MediaKind::parse(s).ok_or_else(|| err(crate::error::NodeError::type_error("ERR_INVALID_ARG_VALUE", format!("unknown media kind {s}"))))
}

fn opt_bytes(a: &dyn stella_jsvm::Args, i: usize) -> Result<Option<Vec<u8>>, JsError> {
    match a.kind(i) {
        "undefined" | "null" => Ok(None),
        _ => Ok(Some(super::data(a, i)?)),
    }
}

pub fn module() -> Module {
    Module::new("platform")
        .sync("systemFontFamily", |_, a| {
            let candidates = super::strings(&a.value(0)?);
            Ok(platform::system_font_family(&candidates).map_or(Value::Null, Value::String))
        })
        .sync("systemIdleSeconds", |_, _| Ok(Value::Number(platform::system_idle_seconds())))
        .sync("mediaAccess", |_, a| Ok(Value::String(platform::media_access(kind(&a.string(0)?)?).into())))
        .task("requestMediaAccess", |_, a| {
            let k = kind(&a.string(0)?)?;
            Ok(Box::new(move || Ok(Value::Bool(platform::request_media_access(k)))))
        })
        .sync("defaultAudioOutput", |_, _| {
            Ok(platform::default_audio_output().map_or(Value::Null, |o| Value::Object(vec![("name".into(), Value::String(o.name)), ("uid".into(), Value::String(o.uid))])))
        })
        .sync("protectData", |_, a| {
            let data = super::data(a, 0)?;
            platform::protect_data(&data, opt_bytes(a, 1)?.as_deref()).map(Value::Bytes).map_err(err)
        })
        .sync("unprotectData", |_, a| {
            let data = super::data(a, 0)?;
            platform::unprotect_data(&data, opt_bytes(a, 1)?.as_deref()).map(Value::Bytes).map_err(err)
        })
        .sync("registryString", |_, a| {
            let (hive, key, value) = (a.string(0)?, a.string(1)?, a.string(2)?);
            platform::registry_string(&hive, &key, &value).map(|v| v.map_or(Value::Null, Value::String)).map_err(err)
        })
        .sync("workArea", |_, _| {
            let w = platform::work_area();
            Ok(Value::Object(vec![
                ("x".into(), Value::Number(w.x.into())),
                ("y".into(), Value::Number(w.y.into())),
                ("width".into(), Value::Number(w.width.into())),
                ("height".into(), Value::Number(w.height.into())),
                ("dpi".into(), Value::Number(w.dpi.into())),
                ("screenWidth".into(), Value::Number(w.screen_width.into())),
                ("screenHeight".into(), Value::Number(w.screen_height.into())),
            ]))
        })
        .sync("isProcessorFeaturePresent", |_, a| Ok(Value::Bool(platform::is_processor_feature_present(a.u32(0)?))))
        .sync("firstPipeInstance", |_, a| platform::first_pipe_instance(&a.string(0)?).map(Value::Bool).map_err(err))
        .sync("processImagePath", |_, a| Ok(platform::process_image_path(a.u32(0)?).map_or(Value::Null, Value::String)))
}