use std::{
    fs,
    io::{ErrorKind, Write},
    path::Path,
};
use toml_edit::{value, DocumentMut, Item, Table, TableLike};

pub const DEFAULT_MODEL: &str = "gpt-6.1-sol";
const PROVIDER: &str = "custom";
const INVALID: &str = "config.toml 格式有误，请检查文件编码、语法和重复字段。";

pub struct Settings {
    pub url: String,
    pub model: String,
    pub key: String,
}

#[derive(Debug, PartialEq)]
pub enum Status {
    Unconfigured,
    Official,
    Custom,
    Api {
        url: String,
        model: Option<String>,
        key: Option<String>,
    },
}

fn endpoint(input: &str) -> Result<(&str, String), &'static str> {
    const INVALID_URL: &str = "请填写完整的 HTTPS 接口地址，不要包含账号、查询参数或片段。";
    let url = input.trim().trim_end_matches('/');
    let uri = url.parse::<http::Uri>().map_err(|_| INVALID_URL)?;
    let host = uri.host().ok_or(INVALID_URL)?;
    let authority = uri.authority().ok_or(INVALID_URL)?.as_str();
    if uri.scheme() != Some(&http::uri::Scheme::HTTPS)
        || host.is_empty()
        || authority.contains('@')
        || (authority != host && uri.port_u16().is_none())
        || url.contains(['?', '#', '\\'])
    {
        return Err(INVALID_URL);
    }
    let host = host.strip_suffix('.').unwrap_or(host).to_ascii_lowercase();
    if uri.port_u16() == Some(0) || host.is_empty() {
        return Err(INVALID_URL);
    }
    let name = if let Some(literal) = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')) {
        literal
            .parse::<std::net::Ipv6Addr>()
            .map_err(|_| INVALID_URL)?;
        &host
    } else if host.parse::<std::net::Ipv4Addr>().is_ok() {
        &host
    } else {
        if host.len() > 253
            || host.split('.').any(|label| {
                label.is_empty()
                    || label.len() > 63
                    || label.starts_with('-')
                    || label.ends_with('-')
                    || !label
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            })
        {
            return Err(INVALID_URL);
        }
        psl2::lookup(&host)
            .and_then(|d| d.registrable_domain())
            .and_then(|d| d.split_once('.'))
            .map_or(host.as_str(), |(label, _)| label)
    };
    Ok((url, name.to_owned()))
}

fn provider(url: &str, name: &str, key: &str) -> Table {
    let mut t = Table::new();
    t["name"] = value(name);
    t["wire_api"] = value("responses");
    t["base_url"] = value(url);
    t["experimental_bearer_token"] = value(key);
    t
}

fn parse(text: &str) -> Result<DocumentMut, &'static str> {
    text.trim_start_matches('\u{feff}')
        .parse()
        .map_err(|_| INVALID)
}

fn current(doc: &DocumentMut) -> Status {
    let profile = doc
        .get("profile")
        .and_then(Item::as_str)
        .and_then(|name| doc.get("profiles")?.get(name));
    if doc.contains_key("openai_base_url")
        || profile.is_some_and(|p| {
            p.get("openai_base_url").is_some()
                || p.get("model_provider")
                    .is_some_and(|v| v.as_str() != Some("openai"))
        })
    {
        return Status::Custom;
    }
    match doc.get("model_provider").and_then(Item::as_str) {
        None | Some("openai")
            if doc
                .get("model_providers")
                .and_then(|t| t.get("openai"))
                .is_none() =>
        {
            Status::Official
        }
        Some(PROVIDER) => {
            let Some(table) = doc.get("model_providers").and_then(|t| t.get(PROVIDER)) else {
                return Status::Custom;
            };
            let Some(url) = table
                .get("base_url")
                .and_then(Item::as_str)
                .filter(|url| endpoint(url).is_ok())
            else {
                return Status::Custom;
            };
            // Codex can reset the model or token independently of the selected endpoint.
            Status::Api {
                url: url.into(),
                model: doc.get("model").and_then(Item::as_str).map(str::to_owned),
                key: table
                    .get("experimental_bearer_token")
                    .and_then(Item::as_str)
                    .filter(|s| !s.trim().is_empty())
                    .map(str::to_owned),
            }
        }
        _ => Status::Custom,
    }
}

fn remove_connection(table: &mut dyn TableLike) -> Option<Item> {
    let provider = table.remove("model_provider");
    let model = table.remove("model");
    if provider
        .as_ref()
        .and_then(Item::as_str)
        .is_some_and(|id| id != "openai")
        && model
            .as_ref()
            .and_then(Item::as_str)
            .is_some_and(|m| table.get("review_model").and_then(Item::as_str) == Some(m))
    {
        table.remove("review_model");
    }
    for field in [
        "openai_base_url",
        "model_catalog_json",
        "preferred_auth_method",
        "forced_login_method",
    ] {
        table.remove(field);
    }
    provider
}

fn clear_route(doc: &mut DocumentMut) {
    let root_provider = remove_connection(doc.as_table_mut());
    doc.remove("model_reasoning_effort");
    let profile = doc
        .remove("profile")
        .and_then(|v| v.as_str().map(str::to_owned));
    let profile_provider = profile.and_then(|name| {
        let p = doc
            .get_mut("profiles")?
            .as_table_like_mut()?
            .get_mut(&name)?
            .as_table_like_mut()?;
        remove_connection(p)
    });

    for id in [root_provider, profile_provider]
        .iter()
        .flatten()
        .filter_map(Item::as_str)
        .chain(["openai", PROVIDER])
    {
        clear_provider(doc, id);
    }
}

fn clear_provider(doc: &mut DocumentMut, id: &str) -> Option<Item> {
    let shared = doc
        .get("profiles")
        .and_then(Item::as_table_like)
        .is_some_and(|profiles| {
            profiles
                .iter()
                .any(|(_, p)| p.get("model_provider").and_then(Item::as_str) == Some(id))
        });
    let providers = doc.get_mut("model_providers")?.as_table_like_mut()?;
    // "openai" is reserved by Codex, including when referenced by another profile.
    if id == "openai" || !shared {
        providers.remove(id)
    } else {
        // Preserve a shared provider's definition, but clear the outgoing connection's key.
        providers
            .get_mut(id)?
            .as_table_like_mut()?
            .remove("experimental_bearer_token")
    }
}

fn switch_mode(mut doc: DocumentMut, settings: Option<&Settings>) -> Result<String, &'static str> {
    clear_route(&mut doc);
    let mut header = Table::new();
    if let Some(settings) = settings {
        let (url, name) = endpoint(&settings.url)?;
        let model = settings.model.trim();
        if model.is_empty()
            || model.contains(char::is_whitespace)
            || model.contains(char::is_control)
        {
            return Err("请填写模型名称，名称中不能有空格或换行。");
        }
        let key = settings.key.trim();
        if key.is_empty() || !key.bytes().all(|b| b.is_ascii_graphic()) {
            return Err("请粘贴完整的 API Key，密钥中不能有空格或换行。");
        }
        header["model_provider"] = value(PROVIDER);
        header["model"] = value(model);
        header["model_reasoning_effort"] = value("high");
        let providers = doc.entry("model_providers").or_insert_with(|| {
            let mut table = Table::new();
            table.set_implicit(true);
            Item::Table(table)
        });
        providers
            .as_table_like_mut()
            .ok_or("model_providers 必须是 TOML 表，请检查文件格式。")?
            .insert(PROVIDER, Item::Table(provider(url, &name, key)));
    } else {
        header["model_provider"] = value("openai");
    }
    let mut out = header.to_string();
    let remaining = doc.to_string();
    if !remaining.trim().is_empty() {
        out.push('\n');
        out.push_str(remaining.trim_start_matches(['\r', '\n']));
    }
    Ok(out)
}

fn update(text: &str, settings: Option<&Settings>) -> Result<String, &'static str> {
    // toml_edit attaches file-level comments to the first key, which we may replace.
    let body = text.trim_start_matches('\u{feff}');
    let prefix_len = body
        .split_inclusive('\n')
        .take_while(|line| line.trim().is_empty() || line.trim_start().starts_with('#'))
        .map(str::len)
        .sum();
    let (prefix, body) = body.split_at(prefix_len);
    let mut doc = parse(body)?;
    let mut changed = doc.remove("disable_response_storage").is_some();
    let mut out = if settings.is_none() && current(&doc) == Status::Official {
        // Clean up leftovers without resetting an existing official model or login preference.
        changed |= doc.remove("profile").is_some();
        changed |= clear_provider(&mut doc, PROVIDER).is_some();
        for (field, value) in [
            ("forced_login_method", "api"),
            ("preferred_auth_method", "apikey"),
        ] {
            if doc.get(field).and_then(Item::as_str) == Some(value) {
                doc.remove(field);
                changed = true;
            }
        }
        if !changed {
            return Ok(text.to_owned());
        }
        doc.to_string()
    } else {
        switch_mode(doc, settings)?
    };
    if !prefix.is_empty() {
        if !prefix.ends_with('\n') {
            out.insert(0, '\n');
        }
        out.insert_str(0, prefix);
    }
    if text.is_empty() || text.contains("\r\n") {
        out = out.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    if text.starts_with('\u{feff}') {
        out.insert(0, '\u{feff}');
    }
    let result = parse(&out)?;
    match (settings, current(&result)) {
        (Some(input), Status::Api { url, model, key })
            if url == input.url.trim().trim_end_matches('/')
                && model.as_deref() == Some(input.model.trim())
                && key.as_deref() == Some(input.key.trim()) =>
        {
            Ok(out)
        }
        (None, Status::Official) => Ok(out),
        _ => Err("生成的配置与所选模式不符，未修改文件。"),
    }
}

fn read(path: &Path) -> Result<Option<String>, String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if !meta.is_file() => Err("config.toml 不是普通文件。".into()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        _ => fs::read_to_string(path)
            .map(Some)
            .map_err(|e| format!("读取配置失败，请检查权限和 UTF-8 编码。{e}")),
    }
}

pub fn status(path: &Path) -> Result<Status, String> {
    let Some(text) = read(path)? else {
        return Ok(Status::Unconfigured);
    };
    Ok(current(&parse(&text)?))
}

pub fn save(path: &Path, settings: Option<&Settings>) -> Result<Status, String> {
    let old = read(path)?;
    let text = old.as_deref().unwrap_or_default();
    let new = update(text, settings)?;
    if settings.is_none() && new == text {
        return Ok(if old.is_some() {
            Status::Official
        } else {
            Status::Unconfigured
        });
    }
    write_config(path, old.as_deref(), &new)?;
    let saved = read(path)?.ok_or("核对失败，未找到配置文件。")?;
    if saved != new {
        return Err("核对失败，文件已发生变化。请退出 Codex 后重试。".into());
    }
    Ok(current(&parse(&saved)?))
}

fn write_config(path: &Path, old: Option<&str>, new: &str) -> Result<(), String> {
    let write_error = |e: std::io::Error| format!("保存失败，请检查文件权限和可用空间。{e}");
    fs::create_dir_all(path.parent().unwrap()).map_err(write_error)?;
    let tmp = path.with_extension(format!("{}.tmp", std::process::id()));
    let mut file = fs::File::create_new(&tmp).map_err(write_error)?;
    let result = (|| {
        file.write_all(new.as_bytes()).map_err(write_error)?;
        file.sync_all().map_err(write_error)?;
        drop(file);
        if read(path)?.as_deref() != old {
            return Err("配置已被其他程序修改，请确认后重试。".into());
        }
        #[cfg(windows)]
        if old.is_some() {
            return replace_existing(&tmp, path).map_err(write_error);
        }
        fs::rename(&tmp, path).map_err(write_error)
    })();
    if result.is_err() {
        let _ = fs::remove_file(tmp);
    }
    result
}

// ReplaceFileW keeps the destination's ACL. A null backup path leaves no copy of the old key.
#[cfg(windows)]
fn replace_existing(tmp: &Path, path: &Path) -> std::io::Result<()> {
    use std::{os::windows::ffi::OsStrExt, ptr::null};
    use windows_sys::Win32::Storage::FileSystem::ReplaceFileW;
    let wide = |p: &Path| p.as_os_str().encode_wide().chain([0]).collect::<Vec<_>>();
    let original = fs::metadata(path)?.permissions();
    if original.readonly() {
        let mut writable = original.clone();
        #[expect(
            clippy::permissions_set_readonly_false,
            reason = "Windows FILE_ATTRIBUTE_READONLY only"
        )]
        writable.set_readonly(false);
        fs::set_permissions(path, writable)?;
    }
    let ok = unsafe {
        ReplaceFileW(
            wide(path).as_ptr(),
            wide(tmp).as_ptr(),
            null(),
            0,
            null(),
            null(),
        )
    };
    let error = (ok == 0).then(std::io::Error::last_os_error);
    if original.readonly() {
        fs::set_permissions(path, original)?;
    }
    error.map_or(Ok(()), Err)
}

#[cfg(test)]
mod tests {
    use super::*;

    const TEST_URL: &str = "https://relay.example.net/v1";

    fn settings(key: &str) -> Settings {
        Settings {
            url: TEST_URL.into(),
            model: DEFAULT_MODEL.into(),
            key: key.into(),
        }
    }

    #[test]
    fn create_replace_and_restore() {
        let path = std::env::temp_dir()
            .join(format!("codex-setup-test-{}", std::process::id()))
            .join("config.toml");
        assert_eq!(status(&path), Ok(Status::Unconfigured));
        assert_eq!(save(&path, None), Ok(Status::Unconfigured));
        assert!(!path.exists());
        let saved = save(&path, Some(&settings("mock-a"))).unwrap();
        assert_eq!(status(&path), Ok(saved));
        assert_eq!(
            status(&path),
            Ok(Status::Api {
                url: TEST_URL.into(),
                model: Some(DEFAULT_MODEL.into()),
                key: Some("mock-a".into())
            })
        );
        save(&path, Some(&settings("mock-a"))).unwrap();
        save(&path, Some(&settings("mock-b"))).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains("mock-a"));
        let doc = parse(&text).unwrap();
        assert_eq!(doc["model"].as_str(), Some(DEFAULT_MODEL));
        let t = &doc["model_providers"][PROVIDER];
        assert_eq!(t["base_url"].as_str(), Some(TEST_URL));
        assert_eq!(doc["model_reasoning_effort"].as_str(), Some("high"));
        assert!(!doc.contains_key("disable_response_storage"));
        assert_eq!(t["wire_api"].as_str(), Some("responses"));
        assert_eq!(t.as_table().unwrap().len(), 4);
        assert_eq!(t["experimental_bearer_token"].as_str(), Some("mock-b"));
        let custom = Settings {
            url: "https://api.example.com:8443/acme/v1/".into(),
            model: "vendor/model-2".into(),
            key: "mock-c".into(),
        };
        save(&path, Some(&custom)).unwrap();
        let base = "https://api.example.com:8443/acme/v1";
        assert_eq!(
            status(&path),
            Ok(Status::Api {
                url: base.into(),
                model: Some(custom.model.clone()),
                key: Some(custom.key.clone())
            })
        );
        let text = fs::read_to_string(&path).unwrap();
        assert!(!text.contains(TEST_URL));
        assert!(!text.contains(DEFAULT_MODEL));
        assert!(text.contains(base));
        save(&path, Some(&custom)).unwrap();
        assert_eq!(save(&path, None), Ok(Status::Official));
        assert_eq!(status(&path), Ok(Status::Official));
        assert_eq!(
            read(&path).unwrap().unwrap().trim(),
            r#"model_provider = "openai""#
        );
        assert_eq!(fs::read_dir(path.parent().unwrap()).unwrap().count(), 1);
        fs::remove_file(&path).unwrap();
        fs::remove_dir(path.parent().unwrap()).unwrap();
    }

    #[test]
    fn resetting_one_field_keeps_the_other_connection_details() {
        let url = "https://relay.example.com/v1";
        let mut input = settings("mock");
        input.url = url.into();
        input.model = "chosen-model".into();
        let saved = update("", Some(&input)).unwrap();
        let mut no_model = parse(&saved).unwrap();
        no_model.remove("model");
        assert_eq!(
            current(&no_model),
            Status::Api {
                url: url.into(),
                model: None,
                key: Some("mock".into())
            }
        );
        assert!(!update(&no_model.to_string(), None)
            .unwrap()
            .contains("mock"));
        let mut no_key = parse(&saved).unwrap();
        no_key["model_providers"][PROVIDER]
            .as_table_mut()
            .unwrap()
            .remove("experimental_bearer_token");
        assert_eq!(
            current(&no_key),
            Status::Api {
                url: url.into(),
                model: Some("chosen-model".into()),
                key: None
            }
        );
    }

    #[test]
    fn provider_name_uses_the_registrable_domain() {
        for (url, expected) in [
            (TEST_URL, "example"),
            ("https://new.api.Example.co.uk:8443/v1", "example"),
            ("https://relay.example.com.cn/v1/", "example"),
            ("https://127.0.0.1:8080/v1", "127.0.0.1"),
            ("https://localhost/v1", "localhost"),
        ] {
            let mut input = settings("mock");
            input.url = url.into();
            let doc = parse(&update("", Some(&input)).unwrap()).unwrap();
            assert_eq!(
                doc["model_providers"][PROVIDER]["name"].as_str(),
                Some(expected)
            );
        }
    }

    #[test]
    fn reconnect_after_restore_and_repeat() {
        let dir = std::env::temp_dir().join(format!("codex-reconnect-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("config.toml");
        let original = "model_reasoning_effort = 'medium'\n[windows]\nsandbox = 'elevated'\n[mcp_servers.demo.env]\nCODEX_HOME = 'other'\n";
        fs::write(&path, original).unwrap();
        let input = settings("test-key");
        for _ in 0..2 {
            save(&path, Some(&input)).unwrap();
            save(&path, Some(&input)).unwrap();
            let saved = parse(&fs::read_to_string(&path).unwrap()).unwrap();
            assert_eq!(
                saved["model_providers"][PROVIDER]["experimental_bearer_token"].as_str(),
                Some("test-key")
            );
            assert_eq!(save(&path, None), Ok(Status::Official));
            let restored = fs::read_to_string(&path).unwrap();
            assert!(restored.starts_with(r#"model_provider = "openai""#));
            assert!(restored.contains("CODEX_HOME = 'other'"));
            assert!(!restored.contains("test-key"));
        }
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn preserve_unrelated_settings() {
        let before = "\u{feff}# 自定义\r\n[projects.'C:\\test']\r\ntrust_level = 'trusted'\r\n[model_providers.local]\r\nname = 'local'\r\n";
        let api = update(before, Some(&settings("mock-\\\"quoted"))).unwrap();
        assert!(api.starts_with('\u{feff}'));
        assert!(!api.replace("\r\n", "").contains('\n'));
        let restored = update(&api, None).unwrap();
        assert_eq!(
            restored,
            before.replace("# 自定义", "# 自定义\r\nmodel_provider = \"openai\"\r\n")
        );
    }

    #[test]
    fn keep_file_comments_when_replacing_first_key() {
        for before in ["# instructions", "# instructions\n\nmodel = 'old'\n"] {
            let api = update(before, Some(&settings("mock"))).unwrap();
            assert!(api.starts_with("# instructions\n"));
            assert_eq!(update(&api, Some(&settings("mock"))).unwrap(), api);
            let official = update(&api, None).unwrap();
            assert!(official.starts_with("# instructions\n"));
            assert_eq!(official.matches("# instructions").count(), 1);
        }
    }

    #[test]
    fn reject_invalid_fields() {
        let mut input = settings("mock");
        for url in [
            "",
            "example.com",
            "https://",
            "http://example.com/v1",
            "https://user@api.test",
            "https://host:xyz",
            "https://host:65536",
            "https://host/v1?key=x",
            "https://host/#x",
            "https://.",
            "https://../v1",
            "https://[x]/v1",
            "https://bad..host/v1",
            "https://host:0",
        ] {
            input.url = url.into();
            assert!(update("", Some(&input)).is_err(), "{url}");
        }
        input.url = TEST_URL.into();
        for model in [" ", "test model", "x\ny"] {
            input.model = model.into();
            assert!(update("", Some(&input)).is_err());
        }
    }

    #[test]
    fn switch_from_other_providers_or_restore_directly() {
        for before in [
            "model_provider='other'",
            "openai_base_url='https://example.com'",
            "[model_providers.openai]\nbase_url='https://example.com'",
            "model_provider='sub2api'\n[model_providers.sub2api]\nenv_key='OLD_KEY'\nhttp_headers={extra='old'}",
            "model_provider='OpenAI'\nmodel_providers={OpenAI={name='old',base_url='https://example.com'}}",
        ] {
            assert_eq!(current(&parse(before).unwrap()), Status::Custom);
            let api = update(before,Some(&settings("mock"))).unwrap();
            assert!(!api.contains("example.com"));
            assert!(!api.contains("OLD_KEY"));
            assert!(!api.contains("http_headers"));
            let doc = parse(&api).unwrap();
            assert_eq!(doc["model_providers"][PROVIDER]["experimental_bearer_token"].as_str(), Some("mock"));
            for input in [before, &api] {
                let official = update(input,None).unwrap();
                assert_eq!(current(&parse(&official).unwrap()),Status::Official);
                assert!(!official.contains("example.com"));
                assert!(!official.contains("mock"));
            }
        }
    }

    #[test]
    fn only_active_profile_changes_and_shared_provider_survives() {
        let before = r#"
profile = "work"
model_provider = "shared"
[profiles.work]
model_provider = "old"
model = "old-model"
model_reasoning_effort = "high"
[profiles.other]
model_provider = "shared"
[model_providers.old]
experimental_bearer_token = "old-key"
[model_providers.shared]
name = "shared"
experimental_bearer_token = "shared-old-key"
[model_providers.unrelated]
experimental_bearer_token = "untouched"
[mcp_servers.demo]
command = "demo"
"#;
        let api = update(before, Some(&settings("mock"))).unwrap();
        let official = update(&api, None).unwrap();
        for text in [&api, &official] {
            let doc = parse(text).unwrap();
            assert!(!doc.contains_key("profile"));
            let work = &doc["profiles"]["work"];
            assert!(work.get("model_provider").is_none());
            assert!(work.get("model").is_none());
            assert_eq!(work["model_reasoning_effort"].as_str(), Some("high"));
            assert_eq!(
                doc["profiles"]["other"]["model_provider"].as_str(),
                Some("shared")
            );
            assert_eq!(
                doc["model_providers"]["shared"]["name"].as_str(),
                Some("shared")
            );
            assert_eq!(doc["mcp_servers"]["demo"]["command"].as_str(), Some("demo"));
            assert!(!text.contains("old-key"));
            assert!(text.contains("untouched"));
        }
    }

    #[test]
    fn remove_obsolete_profile_selector_on_official_and_custom_save() {
        let before = "profile = 'work'\n[profiles.work]\nmodel_reasoning_effort = 'medium'\n";
        for settings in [None, Some(&settings("mock"))] {
            let doc = parse(&update(before, settings).unwrap()).unwrap();
            assert!(!doc.contains_key("profile"));
            assert_eq!(
                doc["profiles"]["work"]["model_reasoning_effort"].as_str(),
                Some("medium")
            );
        }
    }

    #[test]
    fn restore_removes_custom_key_even_when_provider_is_shared() {
        let before = r#"
model_provider = "custom"
forced_login_method = "api"
preferred_auth_method = "apikey"
[profiles.work]
model_provider = "custom"
[model_providers.custom]
base_url = "https://example.com/v1"
experimental_bearer_token = "test-only"
"#;
        let text = update(before, None).unwrap();
        let doc = parse(&text).unwrap();
        assert_eq!(doc["model_provider"].as_str(), Some("openai"));
        assert!(!text.contains("test-only"));
        assert!(!doc.contains_key("forced_login_method"));
        assert!(!doc.contains_key("preferred_auth_method"));
        assert_eq!(
            doc["profiles"]["work"]["model_provider"].as_str(),
            Some("custom")
        );
    }

    #[test]
    fn already_official_keeps_model_and_auth_preferences() {
        let original = "model_provider = 'openai'\nmodel = 'user-model'\nmodel_reasoning_effort = 'medium'\nforced_login_method = 'chatgpt'\n";
        assert_eq!(update(original, None).unwrap(), original);
    }

    #[test]
    fn already_official_cleans_up_obsolete_settings_without_resetting_model() {
        let original = "\u{feff}model_reasoning_effort = 'medium'\r\nmodel = 'user-model'\r\n";
        let before = format!("{original}disable_response_storage = true\r\n");
        assert_eq!(update(&before, None).unwrap(), original);
        let stale = format!("{before}forced_login_method = 'api'\r\n[model_providers.custom]\r\nexperimental_bearer_token = 'stale'\r\n");
        assert_eq!(update(&stale, None).unwrap(), original);
        assert!(!update(&before, Some(&settings("new-key")))
            .unwrap()
            .contains("disable_response_storage"));
    }

    #[test]
    fn remove_openai_override_even_when_another_profile_uses_openai() {
        let original = "[model_providers.openai]\nbase_url='https://old.invalid'\n[profiles.spare]\nmodel_provider='openai'\n";
        for input in [None, Some(&settings("mock"))] {
            let out = update(original, input).unwrap();
            assert!(!out.contains("old.invalid"));
            assert_eq!(
                parse(&out).unwrap()["profiles"]["spare"]["model_provider"].as_str(),
                Some("openai")
            );
        }
    }

    #[test]
    fn clear_old_providers_review_model_but_keep_independent_choice() {
        for model in ["third-party", "separate"] {
            let before =
                format!("model_provider='gateway'\nmodel='third-party'\nreview_model='{model}'\n");
            let after = parse(&update(&before, None).unwrap()).unwrap();
            assert_eq!(
                after.get("review_model").and_then(Item::as_str),
                (model == "separate").then_some(model)
            );
        }
    }

    #[test]
    fn failed_commit_keeps_existing_contents_and_no_temp_file() {
        let dir = std::env::temp_dir().join(format!("codex-write-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let path = dir.join("config.toml");
        fs::write(&path, "model = 'changed'").unwrap();
        assert!(write_config(&path, Some("stale"), "new").is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "model = 'changed'");
        assert_eq!(fs::read_dir(&dir).unwrap().count(), 1);
        fs::remove_file(path).unwrap();
        fs::remove_dir(dir).unwrap();
    }

    #[test]
    fn reject_invalid_settings() {
        for input in ["[bad", "model='a'\nmodel='b'"] {
            assert!(update(input, Some(&settings("mock"))).is_err());
            assert!(update(input, None).is_err());
        }
        for key in ["", "  ", "xx yy", "x\ny"] {
            assert!(update("", Some(&settings(key))).is_err());
        }
    }
}
