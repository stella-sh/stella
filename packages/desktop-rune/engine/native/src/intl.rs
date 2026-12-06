use std::cmp::Ordering;
use std::fmt;
use std::sync::{Arc, LazyLock, OnceLock};

use fixed_decimal::{
    Decimal, FloatPrecision, SignDisplay, SignedRoundingMode, UnsignedRoundingMode,
};
use icu_datetime::fieldsets::builder::{DateFields, FieldSetBuilder, ZoneStyle};
use icu_datetime::fieldsets::enums::CompositeFieldSet;
use icu_datetime::input::{TimeZone, UtcOffset, ZonedDateTime};
use icu_datetime::options::{Alignment, Length, TimePrecision, YearStyle};
use icu_datetime::{DateTimeFormatter, DateTimeFormatterPreferences};
use icu_locale_core::Locale;
use icu_time::zone::ZoneNameTimestamp;
use serde_json::{Map, Value, json};
use writeable::{Part, PartsWrite, Writeable};

use crate::error::{NodeError, Result};
use crate::handles::Handles;

fn range(msg: impl Into<String>) -> NodeError {
    NodeError::range_error("ERR_INVALID_ARG_VALUE", msg)
}

/// The user's locale as a BCP-47 tag: LC_ALL, LC_MESSAGES, LANG, then the OS setting, then en-US.
pub fn system_locale() -> String {
    static L: OnceLock<String> = OnceLock::new();
    L.get_or_init(|| {
        for var in ["LC_ALL", "LC_MESSAGES", "LANG"] {
            if let Ok(v) = std::env::var(var) {
                let tag = v
                    .split(['.', '@'])
                    .next()
                    .unwrap_or_default()
                    .replace('_', "-");
                if !tag.is_empty()
                    && tag != "C"
                    && tag != "POSIX"
                    && Locale::try_from_str(&tag).is_ok()
                {
                    return tag;
                }
            }
        }
        os_locale().unwrap_or_else(|| "en-US".into())
    })
    .clone()
}

#[cfg(windows)]
fn os_locale() -> Option<String> {
    let mut buf = [0u16; 85];
    // SAFETY: the buffer holds LOCALE_NAME_MAX_LENGTH UTF-16 units.
    let n = unsafe {
        windows_sys::Win32::Globalization::GetUserDefaultLocaleName(
            buf.as_mut_ptr(),
            buf.len() as i32,
        )
    };
    (n > 1).then(|| String::from_utf16_lossy(&buf[..n as usize - 1]))
}
#[cfg(not(windows))]
fn os_locale() -> Option<String> {
    None
}

/// The IANA name of the system time zone.
pub fn system_time_zone() -> String {
    static Z: OnceLock<String> = OnceLock::new();
    Z.get_or_init(|| {
        if let Ok(tz) = std::env::var("TZ") {
            let tz = tz.trim_start_matches(':');
            if !tz.is_empty() && load_zone(tz).is_some() {
                return canonical_zone(tz);
            }
        }
        os_time_zone().unwrap_or_else(|| "UTC".into())
    })
    .clone()
}

#[cfg(unix)]
fn os_time_zone() -> Option<String> {
    let target = std::fs::read_link("/etc/localtime").ok()?;
    let s = target.to_string_lossy();
    let at = s.find("zoneinfo/")?;
    Some(canonical_zone(&s[at + 9..]))
}

#[cfg(windows)]
fn os_time_zone() -> Option<String> {
    use windows_sys::Win32::System::Time::{
        DYNAMIC_TIME_ZONE_INFORMATION, GetDynamicTimeZoneInformation,
    };
    // SAFETY: plain out-struct.
    let mut info: DYNAMIC_TIME_ZONE_INFORMATION = unsafe { std::mem::zeroed() };
    unsafe { GetDynamicTimeZoneInformation(&mut info) };
    let key = String::from_utf16_lossy(&info.TimeZoneKeyName);
    windows_zone_to_iana(key.trim_end_matches('\0'), None)
}

#[cfg(not(any(unix, windows)))]
fn os_time_zone() -> Option<String> {
    None
}

/// Windows zone key ("W. Europe Standard Time") to its IANA name for a region (CLDR windowsZones).
pub fn windows_zone_to_iana(key: &str, region: Option<&str>) -> Option<String> {
    let region = region.and_then(|r| icu_locale_core::subtags::Region::try_from_str(r).ok());
    let tz = icu_time::zone::WindowsParser::new().parse(key, region)?;
    iana_of(tz)
}

fn iana_of(tz: TimeZone) -> Option<String> {
    let s = icu_time::zone::iana::IanaParserExtended::new()
        .iter()
        .find(|t| t.time_zone == tz)?
        .canonical;
    Some(s.to_string())
}

fn canonical_zone(name: &str) -> String {
    let l = name.to_ascii_lowercase();
    if matches!(
        l.as_str(),
        "utc"
            | "etc/utc"
            | "etc/uct"
            | "uct"
            | "etc/universal"
            | "universal"
            | "etc/zulu"
            | "zulu"
            | "gmt"
            | "etc/gmt"
            | "etc/gmt0"
            | "etc/gmt+0"
            | "etc/gmt-0"
            | "gmt0"
            | "greenwich"
            | "etc/greenwich"
    ) {
        return "UTC".into();
    }
    let parsed = icu_time::zone::iana::IanaParserExtended::new().parse(name);
    if parsed.time_zone == TimeZone::UNKNOWN {
        name.to_string()
    } else {
        parsed.canonical.to_string()
    }
}

fn load_zone(name: &str) -> Option<Arc<tz::TimeZone>> {
    static CACHE: LazyLock<
        std::sync::Mutex<std::collections::HashMap<String, Option<Arc<tz::TimeZone>>>>,
    > = LazyLock::new(Default::default);
    let mut cache = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(z) = cache.get(name) {
        return z.clone();
    }
    let z = if canonical_zone(name) == "UTC" {
        Some(tz::TimeZone::utc())
    } else {
        zone_from_db(name)
    }
    .map(Arc::new);
    cache.insert(name.to_string(), z.clone());
    z
}

#[cfg(not(windows))]
fn zone_from_db(name: &str) -> Option<tz::TimeZone> {
    if name.contains("..") || name.starts_with('/') {
        return None;
    }
    tz::TimeZone::from_posix_tz(name)
        .ok()
        .filter(|_| !name.contains(['<', ',']) || name.contains('/'))
}

#[cfg(windows)]
fn zone_from_db(name: &str) -> Option<tz::TimeZone> {
    let (_, data) = jiff_tzdb::get(name)?;
    tz::TimeZone::from_tz_data(data).ok()
}

/// Offset from UTC in minutes for an IANA zone at an instant.
pub fn zone_offset(zone: &str, epoch_ms: f64) -> Result<f64> {
    let z = load_zone(zone).ok_or_else(|| range(format!("Invalid time zone specified: {zone}")))?;
    Ok(offset_secs(&z, epoch_ms) as f64 / 60.0)
}

fn offset_secs(z: &tz::TimeZone, ms: f64) -> i32 {
    let secs = (ms / 1000.0).floor().clamp(-8.64e12, 8.64e12) as i64;
    z.find_local_time_type(secs)
        .map(|lt| lt.ut_offset())
        .unwrap_or(0)
}

fn locale_of(locales: &[String]) -> Locale {
    locales
        .iter()
        .find_map(|t| Locale::try_from_str(t).ok())
        .or_else(|| Locale::try_from_str(&system_locale()).ok())
        .unwrap_or(icu_locale_core::locale!("en-US"))
}

pub fn canonicalize(locales: &[String]) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for t in locales {
        let l = Locale::try_from_str(t)
            .map_err(|_| range(format!("Incorrect locale information provided: {t}")))?;
        let s = l.to_string();
        if !out.contains(&s) {
            out.push(s);
        }
    }
    Ok(out)
}

pub fn supported(locales: &[String]) -> Vec<String> {
    canonicalize(locales).unwrap_or_default()
}

pub enum Formatter {
    Date(Box<DateFmt>),
    Number(Box<NumberFmt>),
    Relative(Box<RelativeFmt>),
    Plural {
        rules: icu_plurals::PluralRules,
        resolved: String,
    },
    Collator {
        c: icu_collator::CollatorBorrowed<'static>,
        resolved: String,
    },
    List {
        f: icu_list::ListFormatter,
        resolved: String,
    },
    Segmenter {
        granularity: Granularity,
        resolved: String,
    },
}

#[derive(Clone, Copy)]
pub enum Granularity {
    Grapheme,
    Word,
    Sentence,
}

static FORMATTERS: LazyLock<Handles<Arc<Formatter>>> = LazyLock::new(Handles::default);

fn opt<'a>(o: &'a Map<String, Value>, k: &str) -> Option<&'a str> {
    o.get(k).and_then(Value::as_str)
}
fn opt_num(o: &Map<String, Value>, k: &str) -> Option<f64> {
    o.get(k).and_then(Value::as_f64)
}

pub fn create(kind: &str, locales: &[String], options: &str) -> Result<u32> {
    let o: Map<String, Value> = match serde_json::from_str::<Value>(options) {
        Ok(Value::Object(m)) => m,
        _ => Map::new(),
    };
    let locale = locale_of(locales);
    let f = match kind {
        "DateTimeFormat" => Formatter::Date(Box::new(DateFmt::new(locale, &o)?)),
        "NumberFormat" => Formatter::Number(Box::new(NumberFmt::new(locale, &o)?)),
        "RelativeTimeFormat" => Formatter::Relative(Box::new(RelativeFmt::new(locale, &o)?)),
        "PluralRules" => {
            let ordinal = opt(&o, "type") == Some("ordinal");
            let prefs = (&locale).into();
            let rules = if ordinal {
                icu_plurals::PluralRules::try_new_ordinal(prefs)
            } else {
                icu_plurals::PluralRules::try_new_cardinal(prefs)
            }
            .map_err(|e| range(e.to_string()))?;
            let resolved = json!({"locale": locale.to_string(), "type": if ordinal {"ordinal"} else {"cardinal"}, "minimumIntegerDigits": 1, "minimumFractionDigits": 0, "maximumFractionDigits": 3}).to_string();
            Formatter::Plural { rules, resolved }
        }
        "Collator" => {
            use icu_collator::options::{CaseLevel, CollatorOptions, Strength};
            use icu_collator::preferences::CollationNumericOrdering;
            let sensitivity = opt(&o, "sensitivity").unwrap_or("variant");
            let mut options = CollatorOptions::default();
            match sensitivity {
                "base" => options.strength = Some(Strength::Primary),
                "accent" => options.strength = Some(Strength::Secondary),
                "case" => {
                    options.strength = Some(Strength::Primary);
                    options.case_level = Some(CaseLevel::On);
                }
                _ => options.strength = Some(Strength::Tertiary),
            }
            let numeric = o.get("numeric").and_then(Value::as_bool).unwrap_or(false);
            let mut prefs = icu_collator::CollatorPreferences::from(&locale);
            if numeric {
                prefs.numeric_ordering = Some(CollationNumericOrdering::True);
            }
            let c = icu_collator::Collator::try_new(prefs, options)
                .map_err(|e| range(e.to_string()))?;
            let resolved = json!({"locale": locale.to_string(), "usage": opt(&o, "usage").unwrap_or("sort"), "sensitivity": sensitivity, "ignorePunctuation": false, "collation": "default", "numeric": numeric, "caseFirst": "false"}).to_string();
            Formatter::Collator { c, resolved }
        }
        "ListFormat" => {
            use icu_list::options::{ListFormatterOptions, ListLength};
            let style = opt(&o, "style").unwrap_or("long");
            let t = opt(&o, "type").unwrap_or("conjunction");
            let len = match style {
                "short" => ListLength::Short,
                "narrow" => ListLength::Narrow,
                _ => ListLength::Wide,
            };
            let options = ListFormatterOptions::default().with_length(len);
            let prefs = (&locale).into();
            let f = match t {
                "disjunction" => icu_list::ListFormatter::try_new_or(prefs, options),
                "unit" => icu_list::ListFormatter::try_new_unit(prefs, options),
                _ => icu_list::ListFormatter::try_new_and(prefs, options),
            }
            .map_err(|e| range(e.to_string()))?;
            Formatter::List {
                f,
                resolved: json!({"locale": locale.to_string(), "type": t, "style": style})
                    .to_string(),
            }
        }
        "Segmenter" => {
            let g = opt(&o, "granularity").unwrap_or("grapheme");
            let granularity = match g {
                "word" => Granularity::Word,
                "sentence" => Granularity::Sentence,
                _ => Granularity::Grapheme,
            };
            Formatter::Segmenter {
                granularity,
                resolved: json!({"locale": locale.to_string(), "granularity": g}).to_string(),
            }
        }
        other => {
            return Err(NodeError::type_error(
                "ERR_INVALID_ARG_VALUE",
                format!("Intl.{other} is not available in this host"),
            ));
        }
    };
    Ok(FORMATTERS.insert(Arc::new(f)))
}

fn get(h: u32) -> Result<Arc<Formatter>> {
    FORMATTERS
        .with(h, |f| f.clone())
        .ok_or_else(|| NodeError::type_error("ERR_INVALID_ARG_VALUE", "Intl formatter was freed"))
}

pub fn reset_owner(owner: u32) {
    drop(FORMATTERS.drain_owner(owner));
}

pub fn free(h: u32) {
    FORMATTERS.remove(h);
}

pub fn resolved(h: u32) -> Result<String> {
    Ok(match &*get(h)? {
        Formatter::Date(d) => d.resolved.clone(),
        Formatter::Number(n) => n.resolved.clone(),
        Formatter::Relative(r) => r.resolved.clone(),
        Formatter::Plural { resolved, .. }
        | Formatter::Collator { resolved, .. }
        | Formatter::List { resolved, .. }
        | Formatter::Segmenter { resolved, .. } => resolved.clone(),
    })
}

pub enum Input<'a> {
    Number(f64),
    Text(&'a str),
    List(&'a [String]),
}

fn not_for(kind: &str) -> NodeError {
    NodeError::type_error(
        "ERR_INVALID_ARG_TYPE",
        format!("format is not available on {kind}"),
    )
}

pub fn format(h: u32, v: Input, unit: Option<&str>) -> Result<String> {
    if let Input::Number(x) = v {
        let f = get(h)?;
        match &*f {
            Formatter::Date(d) => return d.format(x),
            Formatter::Number(n) if n.style == Style::Decimal => {
                return Ok(n.decimal.format(&n.decimal_of(x)).to_string());
            }
            Formatter::Relative(r) => return r.text(x, unit.unwrap_or_default()),
            _ => {}
        }
    }
    Ok(format_to_parts(h, v, unit)?
        .into_iter()
        .map(|(_, s)| s)
        .collect())
}

pub fn format_to_parts(
    h: u32,
    v: Input,
    unit: Option<&str>,
) -> Result<Vec<(&'static str, String)>> {
    let f = get(h)?;
    match (&*f, v) {
        (Formatter::Date(d), Input::Number(t)) => d.parts(t),
        (Formatter::Number(n), Input::Number(x)) => Ok(n.parts(x)),
        (Formatter::Relative(r), Input::Number(x)) => r.parts(x, unit.unwrap_or_default()),
        (Formatter::List { f, .. }, Input::List(items)) => {
            let mut sink = Parts::default();
            let _ = f
                .format(items.iter().map(String::as_str))
                .write_to_parts(&mut sink);
            Ok(sink.done())
        }
        (Formatter::List { .. }, Input::Text(s)) => Ok(vec![("element", s.to_string())]),
        _ => Err(not_for("this formatter")),
    }
}

pub fn format_range(h: u32, a: f64, b: f64) -> Result<String> {
    let f = get(h)?;
    match &*f {
        Formatter::Date(d) => {
            let (x, y) = (d.format(a)?, d.format(b)?);
            Ok(if x == y {
                x
            } else {
                format!("{x}\u{2009}\u{2013}\u{2009}{y}")
            })
        }
        Formatter::Number(n) => {
            let (x, y) = (n.parts(a), n.parts(b));
            let j = |p: Vec<(&str, String)>| p.into_iter().map(|(_, s)| s).collect::<String>();
            let (x, y) = (j(x), j(y));
            Ok(if x == y {
                format!("~{x}")
            } else {
                format!("{x}\u{2013}{y}")
            })
        }
        _ => Err(not_for("this formatter")),
    }
}

pub fn select(h: u32, n: f64) -> Result<&'static str> {
    use icu_plurals::PluralCategory as C;
    let f = get(h)?;
    let Formatter::Plural { rules, .. } = &*f else {
        return Err(not_for("this formatter"));
    };
    if !n.is_finite() {
        return Ok("other");
    }
    let d = Decimal::try_from_f64(n.abs(), FloatPrecision::RoundTrip).unwrap_or_default();
    Ok(match rules.category_for(&d) {
        C::Zero => "zero",
        C::One => "one",
        C::Two => "two",
        C::Few => "few",
        C::Many => "many",
        C::Other => "other",
    })
}

pub fn compare(h: u32, a: &str, b: &str) -> Result<i32> {
    let f = get(h)?;
    let Formatter::Collator { c, .. } = &*f else {
        return Err(not_for("this formatter"));
    };
    Ok(match c.compare(a, b) {
        Ordering::Less => -1,
        Ordering::Equal => 0,
        Ordering::Greater => 1,
    })
}

/// Boundaries as UTF-16 offsets: the start of each segment, then the text length.
pub fn segment(h: u32, text: &str) -> Result<Vec<i32>> {
    let f = get(h)?;
    let Formatter::Segmenter { granularity, .. } = &*f else {
        return Err(not_for("this formatter"));
    };
    let mut u16_at = Vec::with_capacity(text.len() + 1);
    let mut n = 0i32;
    for c in text.chars() {
        for _ in 0..c.len_utf8() {
            u16_at.push(n);
        }
        n += c.len_utf16() as i32;
    }
    u16_at.push(n);
    let mut out: Vec<i32> = Vec::new();
    match granularity {
        Granularity::Grapheme => out.extend(
            icu_segmenter::GraphemeClusterSegmenter::new()
                .segment_str(text)
                .map(|b| u16_at[b]),
        ),
        Granularity::Sentence => out.extend(
            icu_segmenter::SentenceSegmenter::new(Default::default())
                .segment_str(text)
                .map(|b| u16_at[b]),
        ),
        Granularity::Word => {
            let seg = icu_segmenter::WordSegmenter::new_for_non_complex_scripts(Default::default());
            out.extend(seg.segment_str(text).map(|b| u16_at[b]));
        }
    }
    if out.first() != Some(&0) {
        out.insert(0, 0);
    }
    if out.last() != Some(&n) {
        out.push(n);
    }
    out.dedup();
    Ok(out)
}

#[derive(Default)]
struct Parts {
    out: Vec<(&'static str, String)>,
    current: Option<&'static str>,
}

impl Parts {
    fn push(&mut self, kind: &'static str, s: &str) {
        match self.out.last_mut() {
            Some((k, v)) if *k == kind && kind != "group" => v.push_str(s),
            _ => self.out.push((kind, s.to_string())),
        }
    }
    fn done(self) -> Vec<(&'static str, String)> {
        let out: Vec<_> = self
            .out
            .into_iter()
            .filter(|(_, s)| !s.is_empty())
            .collect();
        let mut merged: Vec<(&'static str, String)> = Vec::with_capacity(out.len());
        for (k, v) in out {
            match merged.last_mut() {
                Some((pk, pv)) if *pk == k && k != "group" => pv.push_str(&v),
                _ => merged.push((k, v)),
            }
        }
        merged
    }
    fn _unused(self) -> Vec<(&'static str, String)> {
        self.out
            .into_iter()
            .filter(|(_, s)| !s.is_empty())
            .collect()
    }
}

impl fmt::Write for Parts {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        let kind = self.current.unwrap_or("literal");
        self.push(kind, s);
        Ok(())
    }
}

/// Splits a pattern affix into its literal whitespace and the symbol (currency, percent sign).
fn affix(sink: &mut Parts, s: &str, kind: &'static str) {
    let filler = |c: char| c.is_whitespace() || matches!(c, '\u{200e}' | '\u{200f}' | '\u{061c}');
    let lead = s.len() - s.trim_start_matches(filler).len();
    let trail = s.len() - s.trim_end_matches(filler).len();
    if lead == s.len() {
        sink.push("literal", s);
        return;
    }
    let core = &s[lead..s.len() - trail];
    sink.push("literal", &s[..lead]);
    sink.push(if core == "%" { "percentSign" } else { kind }, core);
    sink.push("literal", &s[s.len() - trail..]);
}

fn part_name(p: Part) -> Option<&'static str> {
    use icu_datetime::parts as d;
    use icu_decimal::parts as n;
    Some(match p {
        x if x == d::ERA => "era",
        x if x == d::YEAR => "year",
        x if x == d::RELATED_YEAR => "relatedYear",
        x if x == d::YEAR_NAME => "yearName",
        x if x == d::MONTH => "month",
        x if x == d::DAY => "day",
        x if x == d::WEEKDAY => "weekday",
        x if x == d::DAY_PERIOD => "dayPeriod",
        x if x == d::HOUR => "hour",
        x if x == d::MINUTE => "minute",
        x if x == d::SECOND => "second",
        x if x == d::TIME_ZONE_NAME => "timeZoneName",
        x if x == n::INTEGER => "integer",
        x if x == n::FRACTION => "fraction",
        x if x == n::GROUP => "group",
        x if x == n::DECIMAL => "decimal",
        x if x == n::MINUS_SIGN => "minusSign",
        x if x == n::PLUS_SIGN => "plusSign",
        x if x == icu_list::parts::ELEMENT => "element",
        x if x == icu_list::parts::LITERAL => "literal",
        _ => return None,
    })
}

impl PartsWrite for Parts {
    type SubPartsWrite = Parts;
    fn with_part(
        &mut self,
        part: Part,
        mut f: impl FnMut(&mut Self::SubPartsWrite) -> fmt::Result,
    ) -> fmt::Result {
        let outer = self.current;
        let name = part_name(part);
        let keep_outer =
            matches!(outer, Some(o) if o != "literal" && o != "integer" && name != Some("group"));
        if !keep_outer && let Some(n) = name {
            self.current = Some(n);
        }
        let r = f(self);
        self.current = outer;
        r
    }
}

#[path = "intl_dates.rs"]
mod dates;

enum DateEngine {
    Fields(Box<DateTimeFormatter<CompositeFieldSet>>),
    Pattern {
        names: PatternNames,
        pattern: icu_datetime::pattern::DateTimePattern,
    },
}

enum PatternNames {
    Gregorian(Box<icu_datetime::pattern::FixedCalendarDateTimeNames<icu_calendar::Gregorian>>),
    Buddhist(Box<icu_datetime::pattern::FixedCalendarDateTimeNames<icu_calendar::cal::Buddhist>>),
}

/// ICU's pattern for these options, from the table generated off ICU (`gen/intl-dates.ts`), when the locale and option
/// set are in it.
fn table_pattern(locale: &Locale, o: &Map<String, Value>) -> Option<(&'static str, &'static str)> {
    if ["era", "dayPeriod", "fractionalSecondDigits", "timeZoneName"]
        .iter()
        .any(|k| o.contains_key(*k))
        || !locale.extensions.is_empty()
    {
        return None;
    }
    let hc = match (
        opt(o, "hourCycle"),
        o.get("hour12").and_then(Value::as_bool),
    ) {
        (_, Some(true)) | (Some("h12"), None) => Some("h12"),
        (_, Some(false)) | (Some("h23"), None) => Some("h23"),
        (None, None) => None,
        _ => return None,
    };
    let mut key = String::new();
    for k in [
        "dateStyle",
        "timeStyle",
        "weekday",
        "year",
        "month",
        "day",
        "hour",
        "minute",
        "second",
    ] {
        if let Some(v) = opt(o, k) {
            if !key.is_empty() {
                key.push(',');
            }
            key.push_str(k);
            key.push('=');
            key.push_str(v);
        }
    }
    if let Some(hc) = hc.filter(|_| o.contains_key("hour") || o.contains_key("timeStyle")) {
        key.push_str(",hc=");
        key.push_str(hc);
    }
    let set = dates::OPTION_SETS.iter().position(|s| *s == key)?;
    let row = table_locales(locale)
        .iter()
        .find_map(|c| dates::LOCALE_PATTERNS.iter().find(|(l, _)| l == c))?;
    match row.1.get(set) {
        Some(&i) if i != u16::MAX => dates::PATTERNS.get(i as usize).map(|p| (row.0, *p)),
        _ => None,
    }
}

/// Keys to look a locale up in the tables generated off ICU, most specific first.
fn table_locales(locale: &Locale) -> Vec<String> {
    let id = &locale.id;
    let lang = id.language.as_str();
    let mut candidates = vec![id.to_string()];
    if let Some(r) = id.region {
        candidates.push(format!("{lang}-{}", r.as_str()));
    }
    if let Some(s) = id.script {
        candidates.push(format!("{lang}-{}", s.as_str()));
    }
    candidates.push(
        match lang {
            "zh" if id.script.is_some_and(|s| s.as_str() == "Hant")
                || id
                    .region
                    .is_some_and(|r| matches!(r.as_str(), "TW" | "HK" | "MO")) =>
            {
                "zh-Hant"
            }
            "zh" => "zh-Hans",
            "no" | "nn" => "nb",
            other => other,
        }
        .to_string(),
    );
    candidates
}

#[path = "intl_currency.rs"]
mod currency_symbols;

fn currency_symbol(locale: &Locale, code: &str, narrow: bool) -> Option<&'static str> {
    table_locales(locale).iter().find_map(|l| {
        currency_symbols::CURRENCY_SYMBOLS
            .iter()
            .find(|(tl, c, n, _)| tl == l && *c == code && *n == narrow)
            .map(|e| e.3)
    })
}

fn pattern_engine(
    prefs: DateTimeFormatterPreferences,
    (table_locale, source): (&str, &str),
) -> Option<DateEngine> {
    use icu_datetime::pattern::FixedCalendarDateTimeNames;
    let pattern: icu_datetime::pattern::DateTimePattern = source.parse().ok()?;
    let names = if dates::BUDDHIST_LOCALES.contains(&table_locale) {
        let mut n = Box::new(
            FixedCalendarDateTimeNames::<icu_calendar::cal::Buddhist>::try_new(prefs).ok()?,
        );
        n.include_for_pattern(&pattern).ok()?;
        PatternNames::Buddhist(n)
    } else {
        let mut n =
            Box::new(FixedCalendarDateTimeNames::<icu_calendar::Gregorian>::try_new(prefs).ok()?);
        n.include_for_pattern(&pattern).ok()?;
        PatternNames::Gregorian(n)
    };
    Some(DateEngine::Pattern { names, pattern })
}

pub struct DateFmt {
    engine: Arc<DateEngine>,
    zone: Option<Arc<tz::TimeZone>>,
    zone_id: TimeZone,
    numeric_fields: Vec<&'static str>,
    resolved: String,
}

fn date_fields(year: bool, month: bool, day: bool, weekday: bool) -> Option<DateFields> {
    Some(match (year, month, day, weekday) {
        (true, true, true, true) => DateFields::YMDE,
        (true, true, true, false) => DateFields::YMD,
        (true, true, false, _) => DateFields::YM,
        (false, true, true, true) => DateFields::MDE,
        (false, true, true, false) => DateFields::MD,
        (false, false, true, true) => DateFields::DE,
        (false, false, true, false) => DateFields::D,
        (false, true, false, _) => DateFields::M,
        (true, false, _, _) => DateFields::Y,
        (false, false, false, true) => DateFields::E,
        (false, false, false, false) => return None,
    })
}

const DATE_KEYS: [&str; 9] = [
    "weekday",
    "era",
    "year",
    "month",
    "day",
    "dayPeriod",
    "hour",
    "minute",
    "second",
];

impl DateFmt {
    fn new(locale: Locale, o: &Map<String, Value>) -> Result<DateFmt> {
        let mut o = o.clone();
        let has_style = o.contains_key("dateStyle") || o.contains_key("timeStyle");
        if !has_style
            && !DATE_KEYS.iter().any(|k| o.contains_key(*k))
            && !o.contains_key("fractionalSecondDigits")
        {
            for k in ["year", "month", "day"] {
                o.insert(k.into(), "numeric".into());
            }
        }
        let zone_name = match opt(&o, "timeZone") {
            Some(z) => {
                let canonical = canonical_zone(z);
                let tz = load_zone(&canonical)
                    .or_else(|| load_zone(z))
                    .ok_or_else(|| range(format!("Invalid time zone specified: {z}")))?;
                Some((canonical, tz))
            }
            None => None,
        };
        let mut b = FieldSetBuilder::default();
        let length_of = |s: &str| match s {
            "full" | "long" => Length::Long,
            "medium" => Length::Medium,
            _ => Length::Short,
        };
        if has_style {
            if let Some(ds) = opt(&o, "dateStyle") {
                b.length = Some(length_of(ds));
                b.date_fields = Some(if ds == "full" {
                    DateFields::YMDE
                } else {
                    DateFields::YMD
                });
            }
            if let Some(ts) = opt(&o, "timeStyle") {
                b.time_precision = Some(if ts == "short" {
                    TimePrecision::Minute
                } else {
                    TimePrecision::Second
                });
                if b.length.is_none() {
                    b.length = Some(length_of(ts));
                }
                if ts == "full" {
                    b.zone_style = Some(ZoneStyle::SpecificLong);
                } else if ts == "long" {
                    b.zone_style = Some(ZoneStyle::SpecificShort);
                }
            }
        } else {
            let month = opt(&o, "month");
            let weekday = opt(&o, "weekday");
            b.length = if month == Some("long") || weekday == Some("long") {
                Some(Length::Long)
            } else if matches!(month, Some("short" | "narrow"))
                || matches!(weekday, Some("short" | "narrow"))
            {
                Some(Length::Medium)
            } else if matches!(month, Some("numeric" | "2-digit")) {
                Some(Length::Short)
            } else {
                None
            };
            b.date_fields = date_fields(
                o.contains_key("year"),
                month.is_some(),
                o.contains_key("day"),
                weekday.is_some(),
            );
            if opt(&o, "month") == Some("2-digit")
                || opt(&o, "day") == Some("2-digit")
                || opt(&o, "hour") == Some("2-digit")
            {
                b.alignment = Some(Alignment::Column);
            }
            if o.contains_key("year") {
                b.year_style = Some(if opt(&o, "year") == Some("2-digit") {
                    YearStyle::Auto
                } else {
                    YearStyle::Full
                });
            }
            b.time_precision = if o.contains_key("second") {
                Some(TimePrecision::Second)
            } else if o.contains_key("minute") {
                Some(TimePrecision::Minute)
            } else if o.contains_key("hour") {
                Some(TimePrecision::Hour)
            } else {
                None
            };
            let observes_dst = || {
                let z = zone_name
                    .as_ref()
                    .map(|(_, z)| z.clone())
                    .or_else(|| load_zone(&system_time_zone()));
                let now = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map_or(0.0, |d| d.as_millis() as f64);
                z.is_none_or(|z| offset_secs(&z, now) != offset_secs(&z, now + 182.0 * 864e5))
            };
            b.zone_style = opt(&o, "timeZoneName").map(|n| match n {
                "short" => ZoneStyle::SpecificShort,
                "shortOffset" => ZoneStyle::LocalizedOffsetShort,
                "longOffset" => ZoneStyle::LocalizedOffsetLong,
                "shortGeneric" if observes_dst() => ZoneStyle::GenericShort,
                "shortGeneric" => ZoneStyle::SpecificShort,
                "longGeneric" if observes_dst() => ZoneStyle::GenericLong,
                _ => ZoneStyle::SpecificLong,
            });
            if let Some(df) = b.date_fields
                && df.is_calendar_period()
                && (b.time_precision.is_some() || b.zone_style.is_some())
            {
                b.date_fields = Some(DateFields::YMD);
            }
        }
        let mut prefs = DateTimeFormatterPreferences::from(&locale);
        let hour12 = o.get("hour12").and_then(Value::as_bool);
        let cycle = opt(&o, "hourCycle").or(match hour12 {
            Some(true) => Some("h12"),
            Some(false) => Some("h23"),
            None => None,
        });
        if let Some(c) = cycle {
            use icu_datetime::preferences::HourCycle as H;
            prefs.hour_cycle = match c {
                "h11" => Some(H::H11),
                "h12" => Some(H::H12),
                "h23" | "h24" => Some(H::H23),
                _ => None,
            };
        }
        static ENGINES: LazyLock<
            std::sync::Mutex<std::collections::HashMap<String, Arc<DateEngine>>>,
        > = LazyLock::new(Default::default);
        let cache_key = format!("{locale}|{}", Value::Object(o.clone()));
        let cached = ENGINES
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(&cache_key)
            .cloned();
        let engine = match cached {
            Some(e) => e,
            None => {
                let e = Arc::new(
                    match table_pattern(&locale, &o).and_then(|p| pattern_engine(prefs, p)) {
                        Some(e) => e,
                        None => {
                            let fset = b
                                .build_composite()
                                .map_err(|e| range(format!("Invalid option combination: {e:?}")))?;
                            DateEngine::Fields(Box::new(
                                DateTimeFormatter::try_new(prefs, fset)
                                    .map_err(|e| range(e.to_string()))?,
                            ))
                        }
                    },
                );
                let mut engines = ENGINES.lock().unwrap_or_else(|e| e.into_inner());
                if engines.len() >= 128 {
                    engines.clear();
                }
                engines.insert(cache_key, e.clone());
                e
            }
        };
        let time_zone = zone_name
            .as_ref()
            .map(|(n, _)| n.clone())
            .unwrap_or_else(system_time_zone);
        let mut r = Map::new();
        r.insert("locale".into(), locale.to_string().into());
        r.insert("calendar".into(), "gregory".into());
        r.insert("numberingSystem".into(), "latn".into());
        let time_zone_id = time_zone.clone();
        r.insert("timeZone".into(), time_zone.into());
        if o.contains_key("hour") || opt(&o, "timeStyle").is_some() {
            let h12 = cycle.map_or_else(|| uses_h12(&locale), |c| c == "h12" || c == "h11");
            r.insert("hourCycle".into(), (if h12 { "h12" } else { "h23" }).into());
            r.insert("hour12".into(), h12.into());
        }
        for k in [
            "weekday",
            "era",
            "year",
            "month",
            "day",
            "dayPeriod",
            "hour",
            "minute",
            "second",
            "fractionalSecondDigits",
            "timeZoneName",
            "dateStyle",
            "timeStyle",
        ] {
            if let Some(v) = o.get(k) {
                let v = if k == "minute" || k == "second" {
                    if o.contains_key("hour") || k == "second" {
                        json!("2-digit")
                    } else {
                        v.clone()
                    }
                } else {
                    v.clone()
                };
                r.insert(k.into(), v);
            }
        }
        Ok(DateFmt {
            engine,
            zone_id: icu_time::zone::iana::IanaParser::new().parse(&time_zone_id),
            zone: zone_name
                .map(|(_, z)| z)
                .or_else(|| load_zone(&time_zone_id)),
            numeric_fields: [("hour", "hour"), ("day", "day"), ("month", "month")]
                .into_iter()
                .filter(|(k, _)| opt(&o, k) == Some("numeric"))
                .map(|(_, p)| p)
                .collect(),
            resolved: Value::Object(r).to_string(),
        })
    }

    fn input(
        &self,
        t: f64,
    ) -> Result<
        ZonedDateTime<icu_calendar::Iso, icu_time::TimeZoneInfo<icu_time::zone::models::AtTime>>,
    > {
        if !t.is_finite() || t.abs() > 8.64e15 {
            return Err(range("Invalid time value"));
        }
        let offset = self.zone.as_ref().map_or(0, |z| offset_secs(z, t));
        let offset = UtcOffset::try_from_seconds(offset).unwrap_or_else(|_| UtcOffset::zero());
        let base = ZonedDateTime::from_epoch_milliseconds_and_utc_offset(t.floor() as i64, offset);
        let secs = (t / 1000.0).floor() as i64;
        let info = self
            .zone_id
            .with_offset(Some(offset))
            .with_zone_name_timestamp(ZoneNameTimestamp::from_epoch_seconds(secs));
        Ok(ZonedDateTime {
            date: base.date,
            time: base.time,
            zone: info,
        })
    }

    fn format(&self, t: f64) -> Result<String> {
        match &*self.engine {
            DateEngine::Pattern { names, pattern } => {
                use writeable::TryWriteable;
                let input = self.input(t)?;
                let s = match names {
                    PatternNames::Gregorian(n) => {
                        let dt = icu_datetime::input::DateTime {
                            date: input.date.to_calendar(icu_calendar::Gregorian),
                            time: input.time,
                        };
                        n.with_pattern_unchecked(pattern)
                            .format(&dt)
                            .try_write_to_string()
                            .map(|c| c.into_owned())
                            .unwrap_or_else(|(_, c)| c.into_owned())
                    }
                    PatternNames::Buddhist(n) => {
                        let dt = icu_datetime::input::DateTime {
                            date: input.date.to_calendar(icu_calendar::cal::Buddhist),
                            time: input.time,
                        };
                        n.with_pattern_unchecked(pattern)
                            .format(&dt)
                            .try_write_to_string()
                            .map(|c| c.into_owned())
                            .unwrap_or_else(|(_, c)| c.into_owned())
                    }
                };
                Ok(s)
            }
            DateEngine::Fields(_) => Ok(self.parts(t)?.into_iter().map(|(_, s)| s).collect()),
        }
    }

    fn parts(&self, t: f64) -> Result<Vec<(&'static str, String)>> {
        let mut sink = Parts::default();
        let input = self.input(t)?;
        let formatter = match &*self.engine {
            DateEngine::Fields(f) => f,
            DateEngine::Pattern { names, pattern } => {
                use writeable::TryWriteable;
                let _ = match names {
                    PatternNames::Gregorian(n) => {
                        let dt = icu_datetime::input::DateTime {
                            date: input.date.to_calendar(icu_calendar::Gregorian),
                            time: input.time,
                        };
                        n.with_pattern_unchecked(pattern)
                            .format(&dt)
                            .try_write_to_parts(&mut sink)
                    }
                    PatternNames::Buddhist(n) => {
                        let dt = icu_datetime::input::DateTime {
                            date: input.date.to_calendar(icu_calendar::cal::Buddhist),
                            time: input.time,
                        };
                        n.with_pattern_unchecked(pattern)
                            .format(&dt)
                            .try_write_to_parts(&mut sink)
                    }
                };
                return Ok(sink.done());
            }
        };
        let _ = formatter.format(&input).write_to_parts(&mut sink);
        let strip = &self.numeric_fields;
        Ok(sink
            .done()
            .into_iter()
            .map(|(k, v)| {
                let v = v.replace('\u{202f}', " ");
                (
                    k,
                    if strip.contains(&k) && v.len() == 2 && v.starts_with('0') {
                        v[1..].to_string()
                    } else {
                        v
                    },
                )
            })
            .collect())
    }
}

fn uses_h12(locale: &Locale) -> bool {
    static CACHE: LazyLock<std::sync::Mutex<std::collections::HashMap<String, bool>>> =
        LazyLock::new(Default::default);
    let key = locale.to_string();
    if let Some(v) = CACHE.lock().unwrap_or_else(|e| e.into_inner()).get(&key) {
        return *v;
    }
    let mut b = FieldSetBuilder::default();
    b.time_precision = Some(TimePrecision::Hour);
    let v = b
        .build_composite()
        .ok()
        .and_then(|f| DateTimeFormatter::try_new(locale.into(), f).ok())
        .is_some_and(|f| {
            let dt = ZonedDateTime::from_epoch_milliseconds_and_utc_offset(
                13 * 3_600_000,
                UtcOffset::zero(),
            );
            let zoned = ZonedDateTime {
                date: dt.date,
                time: dt.time,
                zone: TimeZone::UNKNOWN
                    .with_offset(Some(UtcOffset::zero()))
                    .with_zone_name_timestamp(ZoneNameTimestamp::from_epoch_seconds(0)),
            };
            !f.format(&zoned).to_string().contains("13")
        });
    CACHE
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(key, v);
    v
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Style {
    Decimal,
    Percent,
    Currency,
    Unit,
}

pub struct NumberFmt {
    style: Style,
    decimal: icu_decimal::DecimalFormatter,
    percent: Option<
        icu_experimental::dimension::percent::formatter::PercentFormatter<
            icu_decimal::DecimalFormatter,
        >,
    >,
    currency: Option<
        icu_experimental::dimension::currency::formatter::CurrencyFormatter<
            icu_decimal::DecimalFormatter,
        >,
    >,
    currency_symbol: Option<&'static str>,
    unit: Option<UnitFmt>,
    min_int: i16,
    min_frac: i16,
    max_frac: i16,
    sign: SignDisplay,
    resolved: String,
}

#[path = "intl_units.rs"]
mod units;

pub struct UnitFmt {
    plural: icu_plurals::PluralRules,
    patterns: Vec<(&'static str, units::Affix, units::Affix)>,
}

impl UnitFmt {
    fn new(locale: &Locale, unit: &str, display: &str) -> Result<UnitFmt> {
        let lang = locale.id.language.as_str();
        let key = match lang {
            "zh" if locale.id.script.is_some_and(|s| s.as_str() == "Hant")
                || locale
                    .id
                    .region
                    .is_some_and(|r| matches!(r.as_str(), "TW" | "HK" | "MO")) =>
            {
                "zh-Hant"
            }
            "zh" => "zh-Hans",
            "no" | "nn" => "nb",
            other => other,
        };
        let pick = |k: &str| {
            units::UNIT_PATTERNS
                .iter()
                .filter(|p| p.0 == k && p.1 == unit && p.2 == display)
                .map(|p| (p.3, p.4, p.5))
                .collect::<Vec<_>>()
        };
        let mut patterns = pick(key);
        if patterns.is_empty() {
            patterns = pick("en");
        }
        if patterns.is_empty() {
            return Err(range(format!(
                "Invalid unit argument for Intl.NumberFormat() '{unit}'"
            )));
        }
        let plural = icu_plurals::PluralRules::try_new_cardinal(locale.into())
            .map_err(|e| range(e.to_string()))?;
        Ok(UnitFmt { plural, patterns })
    }

    fn affixes(&self, d: &Decimal) -> (units::Affix, units::Affix) {
        use icu_plurals::PluralCategory as C;
        let category = match self.plural.category_for(d) {
            C::Zero => "zero",
            C::One => "one",
            C::Two => "two",
            C::Few => "few",
            C::Many => "many",
            C::Other => "other",
        };
        let p = self
            .patterns
            .iter()
            .find(|p| p.0 == category)
            .or_else(|| self.patterns.iter().find(|p| p.0 == "other"))
            .unwrap_or(&self.patterns[0]);
        (p.1, p.2)
    }
}

const ZERO_DIGIT_CURRENCIES: &[&str] = &[
    "BIF", "CLP", "DJF", "GNF", "ISK", "JPY", "KMF", "KRW", "PYG", "RWF", "UGX", "UYI", "VND",
    "VUV", "XAF", "XOF", "XPF",
];

impl NumberFmt {
    fn new(locale: Locale, o: &Map<String, Value>) -> Result<NumberFmt> {
        use icu_decimal::options::{DecimalFormatterOptions, GroupingStrategy};
        let style = match opt(o, "style").unwrap_or("decimal") {
            "percent" => Style::Percent,
            "currency" => Style::Currency,
            "unit" => Style::Unit,
            _ => Style::Decimal,
        };
        let grouping = match o.get("useGrouping") {
            Some(Value::Bool(false)) | Some(Value::String(_))
                if o.get("useGrouping") == Some(&Value::Bool(false))
                    || opt(o, "useGrouping") == Some("false") =>
            {
                GroupingStrategy::Never
            }
            _ if opt(o, "useGrouping") == Some("min2") => GroupingStrategy::Min2,
            _ if opt(o, "useGrouping") == Some("always") => GroupingStrategy::Always,
            _ => GroupingStrategy::Auto,
        };
        let mut dopts = DecimalFormatterOptions::default();
        dopts.grouping_strategy = Some(grouping);
        let prefs = (&locale).into();
        let decimal = icu_decimal::DecimalFormatter::try_new(prefs, dopts)
            .map_err(|e| range(e.to_string()))?;
        let code = opt(o, "currency").map(str::to_ascii_uppercase);
        if style == Style::Currency && code.is_none() {
            return Err(NodeError::type_error(
                "ERR_INVALID_ARG_VALUE",
                "Currency code is required with currency style.",
            ));
        }
        let cur_digits = code.as_deref().map_or(2, |c| {
            if ZERO_DIGIT_CURRENCIES.contains(&c) {
                0
            } else {
                2
            }
        });
        let (def_min, def_max) = match style {
            Style::Currency => (cur_digits, cur_digits),
            Style::Percent => (0, 0),
            _ => (0, 3),
        };
        let (min, max) = match (
            opt_num(o, "minimumFractionDigits"),
            opt_num(o, "maximumFractionDigits"),
        ) {
            (None, None) => (def_min, def_max),
            (Some(mn), None) => (mn as i16, (mn as i16).max(def_max)),
            (None, Some(mx)) => ((def_min).min(mx as i16), mx as i16),
            (Some(mn), Some(mx)) if mn > mx => {
                return Err(range("maximumFractionDigits value is out of range."));
            }
            (Some(mn), Some(mx)) => (mn as i16, mx as i16),
        };
        let sign = match opt(o, "signDisplay").unwrap_or("auto") {
            "always" => SignDisplay::Always,
            "never" => SignDisplay::Never,
            "exceptZero" => SignDisplay::ExceptZero,
            "negative" => SignDisplay::Negative,
            _ => SignDisplay::Auto,
        };
        let percent = (style == Style::Percent)
            .then(|| {
                icu_experimental::dimension::percent::formatter::PercentFormatter::try_new(
                    (&locale).into(),
                    Default::default(),
                )
            })
            .transpose()
            .map_err(|e| range(e.to_string()))?;
        let currency = match (style, code.as_deref()) {
            (Style::Currency, Some(c)) => {
                use icu_experimental::dimension::currency::formatter::CurrencyFormatter;
                let cc = icu_experimental::dimension::currency::CurrencyType::try_from_str(
                    &c.to_ascii_lowercase(),
                )
                .map_err(|_| range(format!("Invalid currency code : {c}")))?;
                let f = match opt(o, "currencyDisplay").unwrap_or("symbol") {
                    "narrowSymbol" => CurrencyFormatter::try_new_symbol_narrow(
                        (&locale).into(),
                        cc,
                        Default::default(),
                    ),
                    "code" => {
                        CurrencyFormatter::try_new_code((&locale).into(), cc, Default::default())
                    }
                    _ => {
                        CurrencyFormatter::try_new_symbol((&locale).into(), cc, Default::default())
                    }
                }
                .map_err(|e| range(e.to_string()))?;
                Some(f)
            }
            _ => None,
        };
        let currency_symbol = match (
            style,
            code.as_deref(),
            opt(o, "currencyDisplay").unwrap_or("symbol"),
        ) {
            (Style::Currency, Some(c), d @ ("symbol" | "narrowSymbol")) => {
                currency_symbol(&locale, &c.to_ascii_uppercase(), d == "narrowSymbol")
            }
            _ => None,
        };
        let unit = match (style, opt(o, "unit")) {
            (Style::Unit, Some(u)) => Some(UnitFmt::new(
                &locale,
                u,
                opt(o, "unitDisplay").unwrap_or("short"),
            )?),
            (Style::Unit, None) => {
                return Err(NodeError::type_error(
                    "ERR_INVALID_ARG_VALUE",
                    "Unit is required with unit style.",
                ));
            }
            _ => None,
        };
        let min_int = opt_num(o, "minimumIntegerDigits").unwrap_or(1.0) as i16;
        let mut r = Map::new();
        r.insert("locale".into(), locale.to_string().into());
        r.insert("numberingSystem".into(), "latn".into());
        r.insert("style".into(), opt(o, "style").unwrap_or("decimal").into());
        if let Some(c) = &code {
            r.insert("currency".into(), c.clone().into());
            r.insert(
                "currencyDisplay".into(),
                opt(o, "currencyDisplay").unwrap_or("symbol").into(),
            );
            r.insert("currencySign".into(), "standard".into());
        }
        if let Some(u) = opt(o, "unit") {
            r.insert("unit".into(), u.into());
            r.insert(
                "unitDisplay".into(),
                opt(o, "unitDisplay").unwrap_or("short").into(),
            );
        }
        r.insert("minimumIntegerDigits".into(), min_int.into());
        r.insert("minimumFractionDigits".into(), min.into());
        r.insert("maximumFractionDigits".into(), max.into());
        r.insert(
            "useGrouping".into(),
            match grouping {
                GroupingStrategy::Never => Value::Bool(false),
                GroupingStrategy::Min2 => "min2".into(),
                GroupingStrategy::Always => "always".into(),
                _ => "auto".into(),
            },
        );
        r.insert("notation".into(), "standard".into());
        r.insert(
            "signDisplay".into(),
            opt(o, "signDisplay").unwrap_or("auto").into(),
        );
        r.insert("roundingIncrement".into(), 1.into());
        r.insert("roundingMode".into(), "halfExpand".into());
        r.insert("roundingPriority".into(), "auto".into());
        r.insert("trailingZeroDisplay".into(), "auto".into());
        Ok(NumberFmt {
            style,
            decimal,
            percent,
            currency,
            currency_symbol,
            unit,
            min_int,
            min_frac: min,
            max_frac: max,
            sign,
            resolved: Value::Object(r).to_string(),
        })
    }

    fn decimal_of(&self, x: f64) -> Decimal {
        let mut d = Decimal::try_from_f64(x, FloatPrecision::RoundTrip).unwrap_or_default();
        if self.style == Style::Percent {
            d.multiply_pow10(2);
        }
        d.round_with_mode(
            -self.max_frac,
            SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfExpand),
        );
        d.trim_end();
        d.pad_end(-self.min_frac);
        d.pad_start(self.min_int);
        d.apply_sign_display(self.sign);
        d
    }

    fn parts(&self, x: f64) -> Vec<(&'static str, String)> {
        if x.is_nan() {
            return vec![("nan", "NaN".into())];
        }
        if x.is_infinite() {
            let s = if x < 0.0 { "-∞" } else { "∞" };
            return vec![("infinity", s.into())];
        }
        let d = self.decimal_of(x);
        let mut sink = Parts::default();
        let _ = match (&self.percent, &self.currency, &self.unit) {
            (Some(p), _, _) => p.format(&d).write_to_parts(&mut sink),
            (_, Some(c), _) => {
                let mut template = Parts::default();
                let _ = c
                    .format_fixed_decimal(&Decimal::from(
                        if d.sign() == fixed_decimal::Sign::Negative {
                            -1
                        } else {
                            1
                        },
                    ))
                    .write_to_parts(&mut template);
                let t = template.done();
                let num_start = t.iter().position(|(k, _)| *k == "integer").unwrap_or(0);
                let num_end = t
                    .iter()
                    .rposition(|(k, _)| *k == "integer" || *k == "fraction")
                    .unwrap_or(num_start);
                let mut number = Parts::default();
                let r = self.decimal.format(&d).write_to_parts(&mut number);
                let number = number.done();
                let (signs, digits) = number.split_at(
                    number
                        .iter()
                        .take_while(|(k, _)| matches!(*k, "minusSign" | "plusSign"))
                        .count(),
                );
                let mut sign_done = false;
                let mut lit = String::new();
                let flush = |sink: &mut Parts, lit: &mut String| {
                    if !lit.is_empty() {
                        affix(sink, lit, "currency");
                        lit.clear();
                    }
                };
                for (idx, (k, s)) in t.iter().enumerate() {
                    if idx > num_start && idx <= num_end {
                        continue;
                    }
                    if idx == num_start || matches!(*k, "minusSign" | "plusSign") {
                        flush(&mut sink, &mut lit);
                        if !sign_done {
                            signs.iter().for_each(|p| sink.push(p.0, &p.1));
                            sign_done = true;
                        }
                        if idx == num_start {
                            digits.iter().for_each(|p| sink.push(p.0, &p.1));
                        }
                        continue;
                    }
                    for ch in s.chars() {
                        if matches!(ch, '-' | '\u{2212}' | '+') && !signs.is_empty() && !sign_done {
                            let marked = lit.ends_with(['\u{200e}', '\u{200f}']);
                            flush(&mut sink, &mut lit);
                            signs.iter().for_each(|p| {
                                sink.push(
                                    p.0,
                                    if marked {
                                        p.1.trim_start_matches(['\u{200e}', '\u{200f}'])
                                    } else {
                                        &p.1
                                    },
                                )
                            });
                            sign_done = true;
                        } else {
                            lit.push(ch);
                        }
                    }
                }
                flush(&mut sink, &mut lit);
                if let Some(sym) = self.currency_symbol {
                    for p in sink.out.iter_mut().filter(|p| p.0 == "currency") {
                        p.1 = sym.to_string();
                    }
                }
                r
            }
            (_, _, Some(u)) => {
                let (prefix, suffix) = u.affixes(&d);
                for (k, v) in prefix {
                    sink.push(k, v);
                }
                let r = self.decimal.format(&d).write_to_parts(&mut sink);
                for (k, v) in suffix {
                    sink.push(k, v);
                }
                r
            }
            _ => self.decimal.format(&d).write_to_parts(&mut sink),
        };
        sink.done()
    }
}

pub struct RelativeFmt {
    locale: Locale,
    style: String,
    numeric_auto: bool,
    resolved: String,
    cache: std::sync::Mutex<
        std::collections::HashMap<
            &'static str,
            Arc<icu_experimental::relativetime::RelativeTimeFormatter>,
        >,
    >,
}

impl RelativeFmt {
    fn new(locale: Locale, o: &Map<String, Value>) -> Result<RelativeFmt> {
        let style = opt(o, "style").unwrap_or("long").to_string();
        let numeric_auto = opt(o, "numeric") == Some("auto");
        let resolved = json!({"locale": locale.to_string(), "style": style, "numeric": if numeric_auto {"auto"} else {"always"}, "numberingSystem": "latn"}).to_string();
        Ok(RelativeFmt {
            locale,
            style,
            numeric_auto,
            resolved,
            cache: Default::default(),
        })
    }

    fn formatter(
        &self,
        unit: &str,
    ) -> Result<(
        &'static str,
        Arc<icu_experimental::relativetime::RelativeTimeFormatter>,
    )> {
        use icu_experimental::relativetime::RelativeTimeFormatter as F;
        use icu_experimental::relativetime::options::{Numeric, RelativeTimeFormatterOptions};
        let unit: &'static str = match unit.trim_end_matches('s') {
            "second" => "second",
            "minute" => "minute",
            "hour" => "hour",
            "day" => "day",
            "week" => "week",
            "month" => "month",
            "quarter" => "quarter",
            "year" => "year",
            _ => {
                return Err(range(format!(
                    "Invalid unit argument for format() '{unit}'"
                )));
            }
        };
        if let Some(f) = self
            .cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(unit)
        {
            return Ok((unit, f.clone()));
        }
        let mut options = RelativeTimeFormatterOptions::default();
        options.numeric = Some(if self.numeric_auto {
            Numeric::Auto
        } else {
            Numeric::Always
        });
        let p = (&self.locale).into();
        let f = match (self.style.as_str(), unit) {
            ("short", "second") => F::try_new_short_second(p, options),
            ("short", "minute") => F::try_new_short_minute(p, options),
            ("short", "hour") => F::try_new_short_hour(p, options),
            ("short", "day") => F::try_new_short_day(p, options),
            ("short", "week") => F::try_new_short_week(p, options),
            ("short", "month") => F::try_new_short_month(p, options),
            ("short", "quarter") => F::try_new_short_quarter(p, options),
            ("short", _) => F::try_new_short_year(p, options),
            ("narrow", "second") => F::try_new_narrow_second(p, options),
            ("narrow", "minute") => F::try_new_narrow_minute(p, options),
            ("narrow", "hour") => F::try_new_narrow_hour(p, options),
            ("narrow", "day") => F::try_new_narrow_day(p, options),
            ("narrow", "week") => F::try_new_narrow_week(p, options),
            ("narrow", "month") => F::try_new_narrow_month(p, options),
            ("narrow", "quarter") => F::try_new_narrow_quarter(p, options),
            ("narrow", _) => F::try_new_narrow_year(p, options),
            (_, "second") => F::try_new_long_second(p, options),
            (_, "minute") => F::try_new_long_minute(p, options),
            (_, "hour") => F::try_new_long_hour(p, options),
            (_, "day") => F::try_new_long_day(p, options),
            (_, "week") => F::try_new_long_week(p, options),
            (_, "month") => F::try_new_long_month(p, options),
            (_, "quarter") => F::try_new_long_quarter(p, options),
            _ => F::try_new_long_year(p, options),
        }
        .map_err(|e| range(e.to_string()))?;
        let f = Arc::new(f);
        self.cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(unit, f.clone());
        Ok((unit, f))
    }

    fn text(&self, x: f64, unit: &str) -> Result<String> {
        let (_, f) = self.formatter(unit)?;
        Ok(f.format(self.decimal(x)?).write_to_string().into_owned())
    }

    fn parts(&self, x: f64, unit: &str) -> Result<Vec<(&'static str, String)>> {
        let (_, f) = self.formatter(unit)?;
        let mut sink = Parts::default();
        let _ = f.format(self.decimal(x)?).write_to_parts(&mut sink);
        Ok(sink.done())
    }

    fn decimal(&self, x: f64) -> Result<Decimal> {
        if !x.is_finite() {
            return Err(range("Invalid number value"));
        }
        let x = if x == 0.0 && self.numeric_auto {
            0.0
        } else {
            x
        };
        let mut d = Decimal::try_from_f64(x, FloatPrecision::RoundTrip).unwrap_or_default();
        if x == 0.0 && x.is_sign_negative() {
            d.apply_sign_display(SignDisplay::Negative);
            d = Decimal::try_from_f64(-0.0, FloatPrecision::RoundTrip).unwrap_or_default();
        }
        d.round_with_mode(
            -3,
            SignedRoundingMode::Unsigned(UnsignedRoundingMode::HalfExpand),
        );
        d.trim_end();
        Ok(d)
    }
}
