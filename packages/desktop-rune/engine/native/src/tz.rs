#[cfg(feature = "intl")]
pub fn windows_to_iana(key: &str) -> Option<String> {
    crate::intl::windows_zone_to_iana(key, None)
}

#[cfg(not(feature = "intl"))]
pub fn windows_to_iana(_key: &str) -> Option<String> {
    None
}
