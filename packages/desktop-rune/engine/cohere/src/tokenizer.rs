use crate::gguf::GgufFile;

pub struct Tokenizer {
    pub tokens: Vec<String>,
    pub token_types: Vec<i32>,
    pub eos_token_id: i32,
}

impl Tokenizer {
    pub fn from_gguf(gguf: &GgufFile) -> Result<Self, String> {
        let tok_arr = gguf
            .kv
            .get("tokenizer.ggml.tokens")
            .and_then(|v| v.as_array())
            .ok_or("Missing tokenizer.ggml.tokens")?;
        let mut tokens = Vec::with_capacity(tok_arr.len());
        for v in tok_arr {
            tokens.push(v.as_str().unwrap_or("").to_string());
        }

        let tt_arr = gguf
            .kv
            .get("tokenizer.ggml.token_type")
            .and_then(|v| v.as_array());
        let mut token_types = Vec::with_capacity(tokens.len());
        if let Some(arr) = tt_arr {
            for v in arr {
                token_types.push(v.as_u32().unwrap_or(1) as i32);
            }
        } else {
            token_types.resize(tokens.len(), 1);
        }

        let eos_token_id = gguf
            .kv
            .get("tokenizer.ggml.eos_token_id")
            .and_then(|v| v.as_u32())
            .unwrap_or(3) as i32;

        Ok(Self {
            tokens,
            token_types,
            eos_token_id,
        })
    }

    /// Exact decoder pipeline: replace_u2581_space -> byte_fallback -> fuse -> strip_1_leading_space
    pub fn decode(&self, ids: &[i32]) -> String {
        let mut bytes = Vec::with_capacity(ids.len() * 4);
        for &id in ids {
            if id < 0 || (id as usize) >= self.tokens.len() {
                continue;
            }
            let idx = id as usize;
            // Skip control/special tokens (token_type == 3)
            if self.token_types.get(idx).copied().unwrap_or(1) == 3 {
                continue;
            }
            let piece = &self.tokens[idx];
            // Check byte fallback <0xHH>
            if piece.len() == 6 && piece.starts_with("<0x") && piece.ends_with('>') {
                if let Ok(b) = u8::from_str_radix(&piece[3..5], 16) {
                    bytes.push(b);
                    continue;
                }
            }
            // Replace U+2581 (▁, UTF-8 E2 96 81) with ASCII space
            let replaced = piece.replace('\u{2581}', " ");
            bytes.extend_from_slice(replaced.as_bytes());
        }
        let s = String::from_utf8_lossy(&bytes);
        if let Some(stripped) = s.strip_prefix(' ') {
            stripped.to_string()
        } else {
            s.into_owned()
        }
    }
}
