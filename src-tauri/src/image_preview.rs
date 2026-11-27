use crate::{Result, detail, required, workspace::Workspace};
use serde_json::{Value, json};
use std::{fs::File, io::Read};

const LIMIT: u64 = 5 * 1024 * 1024;

fn base64(bytes: &[u8]) -> String {
    const DIGITS: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut output = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for part in bytes.chunks(3) {
        let first = part[0];
        let second = part.get(1).copied().unwrap_or_default();
        let third = part.get(2).copied().unwrap_or_default();
        output.push(DIGITS[(first >> 2) as usize] as char);
        output.push(DIGITS[(((first & 3) << 4) | (second >> 4)) as usize] as char);
        output.push(if part.len() > 1 {
            DIGITS[(((second & 15) << 2) | (third >> 6)) as usize] as char
        } else {
            '='
        });
        output.push(if part.len() > 2 {
            DIGITS[(third & 63) as usize] as char
        } else {
            '='
        });
    }
    output
}

pub fn prompt_image(body: &Value) -> Result<Option<(&str, &str)>> {
    if body["image"].is_null() {
        return Ok(None);
    }
    let data = body["image"].as_str().ok_or("Image du prompt invalide.")?;
    let (mime, encoded) = data
        .strip_prefix("data:")
        .and_then(|value| value.split_once(";base64,"))
        .ok_or("Image du prompt invalide.")?;
    if !matches!(
        mime,
        "image/png" | "image/jpeg" | "image/webp" | "image/gif"
    ) || encoded.is_empty()
        || encoded.len() > 4 * 1024 * 1024
        || !encoded.len().is_multiple_of(4)
        || !encoded
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"+/=".contains(&byte))
    {
        return Err("Image du prompt invalide ou trop volumineuse.".into());
    }
    Ok(Some((mime, encoded)))
}

pub fn request(workspace: &Workspace, body: &Value) -> Result<Value> {
    let name = required(body, "name")?;
    let path = workspace.local_path(name)?;
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match extension.as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        _ => return Err("Format d’image non pris en charge.".into()),
    };
    let file = File::open(path).map_err(detail)?;
    let meta = file.metadata().map_err(detail)?;
    if !meta.is_file() || meta.len() > LIMIT {
        return Err("L’aperçu est limité aux images de 5 Mio.".into());
    }
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(detail)?;
    if bytes.len() as u64 > LIMIT {
        return Err("L’aperçu est limité aux images de 5 Mio.".into());
    }
    Ok(json!({ "data": format!("data:{mime};base64,{}", base64(&bytes)) }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_preview_and_only_accepts_supported_prompt_data() {
        assert_eq!(base64(b"hello"), "aGVsbG8=");
        assert!(prompt_image(&json!({"image":"https://example.invalid/a.png"})).is_err());
        assert!(prompt_image(&json!({"image":"data:image/svg+xml;base64,aGVsbG8="})).is_err());
        assert_eq!(
            prompt_image(&json!({"image":"data:image/png;base64,aGVsbG8="})).unwrap(),
            Some(("image/png", "aGVsbG8="))
        );
    }
}
