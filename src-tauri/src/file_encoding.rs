use crate::Result;

#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Encoding {
    Utf8,
    Utf8Bom,
    Utf16Le,
    Utf16Be,
}

impl Encoding {
    pub fn label(self) -> &'static str {
        match self {
            Self::Utf8 => "UTF-8",
            Self::Utf8Bom => "UTF-8 BOM",
            Self::Utf16Le => "UTF-16 LE",
            Self::Utf16Be => "UTF-16 BE",
        }
    }

    pub fn parse(value: &str) -> Result<Self> {
        [Self::Utf8, Self::Utf8Bom, Self::Utf16Le, Self::Utf16Be]
            .into_iter()
            .find(|encoding| encoding.label() == value)
            .ok_or("Encodage inconnu.".into())
    }

    pub fn decode(bytes: &[u8]) -> Result<(String, Self)> {
        let (encoding, payload) = if let Some(bytes) = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]) {
            (Self::Utf8Bom, bytes)
        } else if let Some(bytes) = bytes.strip_prefix(&[0xff, 0xfe]) {
            (Self::Utf16Le, bytes)
        } else if let Some(bytes) = bytes.strip_prefix(&[0xfe, 0xff]) {
            (Self::Utf16Be, bytes)
        } else {
            (Self::Utf8, bytes)
        };
        let invalid = "Fichier binaire ou encodage non pris en charge.";
        let text = match encoding {
            Self::Utf8 | Self::Utf8Bom => std::str::from_utf8(payload)
                .map_err(|_| invalid)?
                .to_owned(),
            Self::Utf16Le | Self::Utf16Be => {
                let (pairs, rest) = payload.as_chunks::<2>();
                if !rest.is_empty() {
                    return Err(invalid.into());
                }
                let values = pairs.iter().map(|pair| {
                    if encoding == Self::Utf16Le {
                        u16::from_le_bytes(*pair)
                    } else {
                        u16::from_be_bytes(*pair)
                    }
                });
                char::decode_utf16(values)
                    .collect::<std::result::Result<String, _>>()
                    .map_err(|_| invalid)?
            }
        };
        if text.contains('\0') {
            return Err(invalid.into());
        }
        Ok((text, encoding))
    }

    pub fn encode(self, text: &str, limit: u64) -> Result<Vec<u8>> {
        let mut bytes = match self {
            Self::Utf8 => Vec::new(),
            Self::Utf8Bom => vec![0xef, 0xbb, 0xbf],
            Self::Utf16Le => vec![0xff, 0xfe],
            Self::Utf16Be => vec![0xfe, 0xff],
        };
        if text.contains('\0') {
            return Err("Le texte contient un caractère NUL.".into());
        }
        if text.len() as u64 > limit * 2 {
            return Err("Fichier trop volumineux pour l’éditeur.".into());
        }
        match self {
            Self::Utf8 | Self::Utf8Bom => bytes.extend_from_slice(text.as_bytes()),
            Self::Utf16Le | Self::Utf16Be => bytes.extend(text.encode_utf16().flat_map(|pair| {
                if self == Self::Utf16Le {
                    pair.to_le_bytes()
                } else {
                    pair.to_be_bytes()
                }
            })),
        }
        if bytes.len() as u64 > limit {
            return Err("Fichier trop volumineux pour l’éditeur.".into());
        }
        Ok(bytes)
    }
}
