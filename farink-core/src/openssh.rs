use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::{self, Write};
use std::ops::Range;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{AppError, AppResult};
use crate::models::{AuthMethod, Connection, SystemInfo, Tunnel, TunnelKind};

const METADATA: &str = "# Farink metadata ";
const MANAGED: &str = "# Farink managed host";
const MIGRATED: &str = "# Farink migrated connections.json";
const MAX_CONFIG_BYTES: usize = 4 * 1024 * 1024;
const MAX_FILES: usize = 128;
const FIELDS: &[&str] = &[
    "hostname",
    "user",
    "port",
    "proxyjump",
    "serveraliveinterval",
    "forwardagent",
    "preferredauthentications",
    "pubkeyauthentication",
    "identitiesonly",
    "identityfile",
    "passwordauthentication",
    "localforward",
    "remoteforward",
    "dynamicforward",
];
const AUTH_FIELDS: &[&str] = &[
    "preferredauthentications",
    "pubkeyauthentication",
    "identitiesonly",
    "passwordauthentication",
];

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Metadata {
    alias: String,
    id: String,
    name: String,
    group: String,
    color: String,
    favorite: bool,
    last_used: String,
    note: Option<String>,
    system: Option<SystemInfo>,
    tunnels: Vec<Tunnel>,
    auth: Option<AuthMethod>,
    hidden: bool,
}

impl Metadata {
    fn from_connection(alias: &str, connection: &Connection) -> Self {
        Self {
            alias: alias.to_string(),
            id: connection.id.clone(),
            name: connection.name.clone(),
            group: connection.group.clone(),
            color: connection.color.clone(),
            favorite: connection.favorite,
            last_used: connection.last_used.clone(),
            note: connection.note.clone(),
            system: connection.system.clone(),
            tunnels: connection
                .tunnels
                .iter()
                .filter(|item| !item.id.starts_with("ssh-forward-"))
                .cloned()
                .map(|mut item| {
                    // Standard forwarding addresses live in the Host block.
                    if item.auto_start {
                        item.dest_host.clear();
                        item.dest_port = 0;
                    }
                    item
                })
                .collect(),
            auth: Some(connection.auth),
            ..Self::default()
        }
    }
}

#[derive(Clone)]
struct Directive {
    key: String,
    values: Vec<String>,
}

fn directive(line: &str) -> Option<Directive> {
    let line = line.trim_start_matches('\u{feff}').trim();
    if line.is_empty() || line.starts_with('#') {
        return None;
    }
    let split = line.find(|c: char| c.is_ascii_whitespace() || c == '=')?;
    let key = line[..split].to_ascii_lowercase();
    let arguments = line[split..]
        .trim_start()
        .trim_start_matches('=')
        .trim_start();
    let mut values = Vec::new();
    let mut value = String::new();
    let mut quote = None;
    let mut started = false;
    let mut chars = arguments.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '\\' if chars.peek().is_some_and(|next| {
                matches!(next, '\\' | '\'' | '"') || quote.is_none() && *next == ' '
            }) =>
            {
                value.push(chars.next().unwrap());
                started = true;
            }
            '\'' | '"' if quote.is_none() => {
                quote = Some(c);
                started = true;
            }
            _ if quote == Some(c) => quote = None,
            '#' if quote.is_none() && !started => break,
            ' ' | '\t' if quote.is_none() => {
                if started {
                    values.push(std::mem::take(&mut value));
                    started = false;
                }
            }
            _ => {
                value.push(c);
                started = true;
            }
        }
    }
    if quote.is_some() {
        return None;
    }
    if started {
        values.push(value);
    }
    Some(Directive { key, values })
}

fn valid_alias(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 253
        && !value.starts_with('-')
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

fn host_matches(patterns: &[String], alias: &str) -> bool {
    let mut matched = false;
    for pattern in patterns {
        let (negative, pattern) = match pattern.strip_prefix('!') {
            Some(pattern) => (true, pattern),
            None => (false, pattern.as_str()),
        };
        let pattern = glob::Pattern::escape(&pattern.to_ascii_lowercase())
            .replace("[*]", "*")
            .replace("[?]", "?");
        if glob::Pattern::new(&pattern).is_ok_and(|pattern| pattern.matches(alias)) {
            if negative {
                return false;
            }
            matched = true;
        }
    }
    matched
}

fn parse_metadata(line: &str) -> Option<Metadata> {
    let metadata: Metadata = serde_json::from_str(line.trim().strip_prefix(METADATA)?).ok()?;
    valid_alias(&metadata.alias).then_some(metadata)
}

fn optional_file(path: &Path) -> AppResult<String> {
    match fs::read_to_string(path) {
        Ok(text) if text.len() <= MAX_CONFIG_BYTES => Ok(text),
        Ok(_) => Err(AppError::local_only(format!(
            "SSH 配置文件过大：{}",
            path.display()
        ))),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(String::new()),
        Err(error) => Err(AppError::local(
            format!("读取 SSH 配置失败（{}）", path.display()),
            error,
        )),
    }
}

#[derive(Default)]
struct Document {
    directives: Vec<Directive>,
    aliases: BTreeMap<String, String>,
    metadata: BTreeMap<String, Metadata>,
}

pub struct ConfigProfile {
    pub home: PathBuf,
    pub legacy: Vec<Connection>,
}

struct Config {
    home: PathBuf,
    path: PathBuf,
    source: String,
    legacy: Vec<Connection>,
}

impl Config {
    fn open(profile: &ConfigProfile) -> AppResult<Self> {
        let home = profile.home.clone();
        let path = home.join(".ssh").join("config");
        let source = optional_file(&path)?;
        Ok(Self { home, path, source, legacy: profile.legacy.clone() })
    }

    fn document(&self, text: &str) -> AppResult<Document> {
        let base = self.home.join(".ssh");
        let mut reader = Reader {
            home: &self.home,
            document: Document::default(),
            files: 0,
            bytes: 0,
            stack: fs::canonicalize(&self.path).into_iter().collect(),
        };
        reader.read(text, &base, true, 0)?;
        Ok(reader.document)
    }

    fn commit(&self, text: &str) -> AppResult<()> {
        if text == self.source {
            return Ok(());
        }
        if text.len() > MAX_CONFIG_BYTES {
            return Err(AppError::local_only("OpenSSH 配置超过大小上限"));
        }
        let path = match fs::canonicalize(&self.path) {
            Ok(path) => path,
            Err(error) if error.kind() == io::ErrorKind::NotFound && !self.path.is_symlink() => {
                self.path.clone()
            }
            Err(error) => return Err(AppError::local("定位 OpenSSH 配置文件失败", error)),
        };
        let parent = path
            .parent()
            .ok_or_else(|| AppError::local_only("OpenSSH 配置目录无效"))?;
        fs::create_dir_all(parent)
            .map_err(|error| AppError::local("创建 OpenSSH 配置目录失败", error))?;
        let temp = parent.join(format!(".farink-config-{}.tmp", uuid::Uuid::new_v4()));
        let result = (|| {
            let mut options = fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options
                .open(&temp)
                .map_err(|error| AppError::local("创建 SSH 临时配置失败", error))?;
            if let Ok(metadata) = fs::metadata(&path) {
                file.set_permissions(metadata.permissions())
                    .map_err(|error| AppError::local("保留 SSH 配置权限失败", error))?;
            }
            file.write_all(text.as_bytes())
                .and_then(|_| file.sync_all())
                .map_err(|error| AppError::local("写入 OpenSSH 配置失败", error))?;
            drop(file);
            if optional_file(&self.path)? != self.source {
                return Err(AppError::local_only(
                    "OpenSSH 配置刚被其他程序修改，请刷新后重试",
                ));
            }
            fs::rename(&temp, &path)
                .map_err(|error| AppError::local("更新 OpenSSH 配置失败", error))
        })();
        if result.is_err() {
            let _ = fs::remove_file(&temp);
        }
        result
    }
}

fn listed(config: &Config, document: &Document) -> Vec<Connection> {
    document
        .aliases
        .iter()
        .filter(|(alias, _)| {
            !document
                .metadata
                .get(*alias)
                .is_some_and(|item| item.hidden)
        })
        .filter_map(|(_, alias)| {
            let connection = document.connection(alias, &config.home);
            connection.ssh_alias.is_some().then_some(connection)
        })
        .collect()
}

pub fn load_registry(profile: &ConfigProfile) -> AppResult<Vec<Connection>> {
    Ok(load_snapshot(profile)?.1)
}

pub fn load_snapshot(profile: &ConfigProfile) -> AppResult<(Vec<Connection>, Vec<Connection>)> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    let mut registry = document
        .aliases
        .values()
        .filter_map(|alias| {
            let connection = document.connection(alias, &config.home);
            connection.ssh_alias.is_some().then_some(connection)
        })
        .collect::<Vec<_>>();
    let mut ids: BTreeSet<String> = registry.iter().map(|item| item.id.clone()).collect();
    for connection in pending_legacy(&config, &document) {
        if ids.insert(connection.id.clone()) {
            registry.push(connection);
        }
    }
    let visible = registry
        .iter()
        .filter(|item| {
            !item
                .ssh_alias
                .as_ref()
                .and_then(|alias| document.metadata.get(&alias.to_ascii_lowercase()))
                .is_some_and(|item| item.hidden)
        })
        .cloned()
        .collect();
    Ok((visible, registry))
}

fn pending_legacy(config: &Config, document: &Document) -> Vec<Connection> {
    if config.source.lines().any(|line| line.trim() == MIGRATED) {
        return Vec::new();
    }
    let handled: BTreeSet<&str> = document
        .metadata
        .values()
        .map(|item| item.id.as_str())
        .collect();
    config.legacy.iter().cloned()
        .filter(|connection| !handled.contains(connection.id.as_str()))
        .collect()
}

fn reserved_aliases(document: &Document) -> BTreeSet<String> {
    document
        .aliases
        .keys()
        .chain(document.metadata.keys())
        .cloned()
        .collect()
}

fn alias_base(connection: &Connection) -> String {
    for candidate in [&connection.name, &connection.host] {
        let sanitized = candidate
            .to_ascii_lowercase()
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || "._-".contains(c) {
                    c
                } else {
                    '-'
                }
            })
            .collect::<String>();
        let alias = sanitized.trim_matches(['-', '.', '_']);
        if valid_alias(alias) {
            return alias.to_string();
        }
    }
    "host".to_string()
}

fn available_alias(base: &str, reserved: &BTreeSet<String>) -> String {
    if !reserved.contains(&base.to_ascii_lowercase()) {
        return base.to_string();
    }
    let prefix = &base[..base.len().min(240)];
    for index in 2.. {
        let alias = format!("{prefix}-{index}");
        if !reserved.contains(&alias.to_ascii_lowercase()) {
            return alias;
        }
    }
    unreachable!()
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MigrationEntry {
    id: String,
    name: String,
    alias: String,
    conflict: Option<String>,
}

fn migration_plan(config: &Config, document: &Document) -> Vec<(Connection, MigrationEntry)> {
    let mut reserved = reserved_aliases(document);
    let mut seen = BTreeSet::new();
    pending_legacy(config, document)
        .into_iter()
        .filter(|item| seen.insert(item.id.clone()))
        .map(|connection| {
            let base = alias_base(&connection);
            let conflict = reserved.contains(&base).then_some(base.clone());
            let alias = available_alias(&base, &reserved);
            reserved.insert(alias.clone());
            let entry = MigrationEntry {
                id: connection.id.clone(),
                name: connection.name.clone(),
                alias,
                conflict,
            };
            (connection, entry)
        })
        .collect()
}

pub fn migration_preview(profile: &ConfigProfile) -> AppResult<Vec<MigrationEntry>> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    Ok(migration_plan(&config, &document)
        .into_iter()
        .map(|(_, entry)| entry)
        .collect())
}

pub fn migrate(profile: &ConfigProfile, choices: BTreeMap<String, String>) -> AppResult<usize> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    let planned = migration_plan(&config, &document);
    if planned.is_empty() {
        return Ok(0);
    }
    let (text, count) = migrated_text(&config, &document, &planned, &choices)?;
    config.commit(&text)?;
    Ok(count)
}

fn migrated_text(
    config: &Config,
    document: &Document,
    planned: &[(Connection, MigrationEntry)],
    choices: &BTreeMap<String, String>,
) -> AppResult<(String, usize)> {
    let mut aliases = BTreeMap::new();
    let mut reserved = reserved_aliases(document);
    for (connection, _) in planned {
        let alias = choices
            .get(&connection.id)
            .ok_or_else(|| AppError::local_only("迁移列表已变化，请重新检查别名"))?
            .trim();
        if !valid_alias(alias) || !reserved.insert(alias.to_ascii_lowercase()) {
            return Err(AppError::local_only(format!(
                "OpenSSH 别名无效或已存在：{alias}"
            )));
        }
        aliases.insert(connection.id.clone(), alias.to_string());
    }
    let mut text = config.source.clone();
    let existing = listed(config, document);
    let legacy = planned
        .iter()
        .map(|(item, _)| item.clone())
        .collect::<Vec<_>>();
    for (connection, _) in planned {
        let connection = normalize_jump(connection, &legacy, &existing, &aliases);
        let alias = &aliases[&connection.id];
        text = write_host(&text, alias, &connection)?;
        verify_changes(config, &text, alias, &connection, FIELDS)?;
    }
    text = append_comment(&text, MIGRATED);
    Ok((text, planned.len()))
}

fn normalize_jump(
    connection: &Connection,
    legacy: &[Connection],
    current: &[Connection],
    aliases: &BTreeMap<String, String>,
) -> Connection {
    let mut connection = connection.clone();
    if let Some(spec) = &connection.proxy_jump {
        let tokens = crate::ssh::jump::split(spec)
            .into_iter()
            .map(|token| {
                if let Some(alias) = legacy
                    .iter()
                    .find(|item| item.id == token || item.name == token)
                    .and_then(|item| aliases.get(&item.id))
                {
                    return alias.clone();
                }
                if current.iter().any(|item| {
                    item.ssh_alias
                        .as_deref()
                        .is_some_and(|alias| alias.eq_ignore_ascii_case(token))
                }) {
                    return token.to_string();
                }
                legacy
                    .iter()
                    .chain(current)
                    .find(|item| {
                        item.id == token
                            || item.name == token
                            || crate::ssh::jump::address(item) == token
                    })
                    .and_then(|item| aliases.get(&item.id).or(item.ssh_alias.as_ref()))
                    .cloned()
                    .unwrap_or_else(|| token.to_string())
            })
            .collect::<Vec<_>>();
        connection.proxy_jump = Some(tokens.join(","));
    }
    connection
}

pub fn import(profile: &ConfigProfile, incoming: Vec<Connection>) -> AppResult<usize> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    let current = listed(&config, &document);
    let mut reserved = reserved_aliases(&document);
    let mut ids: BTreeSet<_> = current.iter().map(|item| item.id.clone()).collect();
    ids.extend(
        pending_legacy(&config, &document)
            .into_iter()
            .map(|item| item.id),
    );
    let mut aliases = BTreeMap::new();
    let mut additions = Vec::new();
    for connection in &incoming {
        if !ids.insert(connection.id.clone()) {
            continue;
        }
        let base = connection
            .ssh_alias
            .clone()
            .filter(|value| valid_alias(value))
            .unwrap_or_else(|| alias_base(connection));
        let alias = available_alias(&base, &reserved);
        reserved.insert(alias.to_ascii_lowercase());
        aliases.insert(connection.id.clone(), alias.clone());
        additions.push((connection, alias));
    }
    let mut text = config.source.clone();
    for (connection, alias) in &additions {
        let connection = normalize_jump(connection, &incoming, &current, &aliases);
        text = write_host(&text, alias, &connection)?;
        verify_changes(&config, &text, alias, &connection, FIELDS)?;
    }
    config.commit(&text)?;
    Ok(additions.len())
}

pub fn save(profile: &ConfigProfile, connection: Connection, original: Option<&Connection>) -> AppResult<Connection> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    let (text, updated) = saved_text(&config, &document, connection, original)?;
    config.commit(&text)?;
    Ok(updated)
}

fn saved_text(
    config: &Config,
    document: &Document,
    connection: Connection,
    original: Option<&Connection>,
) -> AppResult<(String, Connection)> {
    let current = listed(config, document);
    let existing = current.iter().find(|item| item.id == connection.id);
    if let Some(original) = original.filter(|item| item.ssh_alias.is_some()) {
        let existing = existing.ok_or(AppError::ConnectionNotFound)?;
        if !changed_fields(original, existing).is_empty() {
            return Err(AppError::local_only(
                "此连接已在 OpenSSH 配置中修改，请刷新后重新编辑",
            ));
        }
    }
    let alias = if let Some(alias) = existing.and_then(|item| item.ssh_alias.as_ref()) {
        alias.clone()
    } else if let Some(alias) = &connection.ssh_alias {
        if !valid_alias(alias)
            || document.aliases.contains_key(&alias.to_ascii_lowercase())
            || document.metadata.contains_key(&alias.to_ascii_lowercase())
        {
            return Err(AppError::local_only("OpenSSH 别名无效或已存在"));
        }
        alias.clone()
    } else {
        let reserved = reserved_aliases(document);
        available_alias(&alias_base(&connection), &reserved)
    };
    let pending = pending_legacy(config, document);
    if pending.iter().any(|item| {
        item.id != connection.id
            && connection.proxy_jump.as_deref().is_some_and(|spec| {
                crate::ssh::jump::split(spec)
                    .into_iter()
                    .any(|token| item.id == token || item.name == token)
            })
    }) {
        return Err(AppError::local_only("请先迁移此连接使用的旧跳板机"));
    }
    let connection = normalize_jump(&connection, &pending, &current, &BTreeMap::new());
    let mut text = config.source.clone();
    if let Some(existing) = existing {
        let keys = changed_fields(existing, &connection);
        if !keys.is_empty() {
            text = edit_host(&text, &alias, &connection, &keys)?;
        }
    } else {
        text = write_host(&text, &alias, &connection)?;
    }
    text = write_metadata(&text, Metadata::from_connection(&alias, &connection))?;
    let keys = existing
        .map(|existing| changed_fields(existing, &connection))
        .unwrap_or_else(|| FIELDS.to_vec());
    let updated = verify_changes(config, &text, &alias, &connection, &keys)?;
    Ok((text, updated))
}

fn verify_changes(
    config: &Config,
    text: &str,
    alias: &str,
    expected: &Connection,
    fields: &[&str],
) -> AppResult<Connection> {
    let after = config.document(text)?;
    let updated = after.connection(alias, &config.home);
    let differences = changed_fields(expected, &updated);
    for field in fields {
        if *field == "identityfile" {
            if matches!(expected.auth, AuthMethod::Auto | AuthMethod::PrivateKey) {
                let expected_path = configured_identities(expected).into_iter().next();
                if let Some(path) = expected_path {
                    let value = expand_identity(
                        &path,
                        alias,
                        &updated.host,
                        updated.port,
                        &updated.username,
                        &config.home,
                    );
                    if updated
                        .key_name
                        .as_deref()
                        .map(ssh_identity_path)
                        .as_deref()
                        != Some(ssh_identity_path(&value).as_str())
                    {
                        return Err(AppError::local_only(
                            "已有 OpenSSH IdentityFile 规则优先，请在原配置文件中修改",
                        ));
                    }
                }
            }
        } else if differences.contains(field) {
            return Err(AppError::local_only(format!(
                "已有 OpenSSH 规则优先于此处的 {field}，请在原配置文件中修改"
            )));
        }
    }
    Ok(updated)
}

pub fn update_metadata(profile: &ConfigProfile, connection: &Connection) -> AppResult<()> {
    let Some(alias) = &connection.ssh_alias else {
        return Ok(());
    };
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    if !document.aliases.contains_key(&alias.to_ascii_lowercase()) {
        return Err(AppError::ConnectionNotFound);
    }
    let mut metadata = Metadata::from_connection(alias, connection);
    metadata.hidden = document
        .metadata
        .get(&alias.to_ascii_lowercase())
        .is_some_and(|m| m.hidden);
    config.commit(&write_metadata(&config.source, metadata)?)
}

pub fn hidden_connections(profile: &ConfigProfile) -> AppResult<Vec<Connection>> {
    let (visible, registry) = load_snapshot(profile)?;
    let ids: BTreeSet<_> = visible.iter().map(|c| &c.id).collect();
    Ok(registry
        .into_iter()
        .filter(|c| !ids.contains(&c.id))
        .collect())
}

pub fn restore_hidden(profile: &ConfigProfile, original: &Connection) -> AppResult<()> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    let alias = original
        .ssh_alias
        .as_ref()
        .ok_or(AppError::ConnectionNotFound)?;
    let key = alias.to_ascii_lowercase();
    let mut metadata = document
        .metadata
        .get(&key)
        .filter(|m| m.hidden)
        .cloned()
        .ok_or(AppError::ConnectionNotFound)?;
    let current = document
        .aliases
        .get(&key)
        .ok_or(AppError::ConnectionNotFound)?;
    check_removal_target(original, &document.connection(current, &config.home))?;
    metadata.hidden = false;
    config.commit(&write_metadata(&config.source, metadata)?)
}

fn check_removal_target(original: &Connection, current: &Connection) -> AppResult<()> {
    if original.id != current.id
        || original.ssh_alias != current.ssh_alias
        || original.ssh_config_issue != current.ssh_config_issue
        || original.name != current.name
        || original.group != current.group
        || original.note != current.note
        || original.color != current.color
        || original.favorite != current.favorite
        || !changed_fields(original, current).is_empty()
    {
        return Err(AppError::local_only("连接配置已变化，请刷新后重新核对目标"));
    }
    Ok(())
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Removal {
    Removed,
    Hidden,
    JumpHost,
}

pub fn remove(profile: &ConfigProfile, original: &Connection) -> AppResult<Removal> {
    let config = Config::open(profile)?;
    let document = config.document(&config.source)?;
    let pending = pending_legacy(&config, &document);
    let connection = listed(&config, &document)
        .into_iter()
        .chain(pending.iter().cloned())
        .find(|c| c.id == original.id)
        .ok_or(AppError::ConnectionNotFound)?;
    let connection = &connection;
    check_removal_target(original, connection)?;
    let legacy_jump = pending.iter().any(|other| {
        other.id != connection.id
            && other.proxy_jump.as_deref().is_some_and(|spec| {
                crate::ssh::jump::split(spec).into_iter().any(|token| {
                    token == connection.id
                        || token == connection.name
                        || connection
                            .ssh_alias
                            .as_ref()
                            .is_some_and(|alias| alias.eq_ignore_ascii_case(token))
                })
            })
    });
    let Some(alias) = &connection.ssh_alias else {
        if legacy_jump {
            return Err(AppError::local_only(
                "此跳板机仍被旧连接引用，请先迁移或修改相关连接",
            ));
        }
        // A tombstone keeps a deleted legacy connection out of future migration.
        let alias = format!("legacy-{}", uuid::Uuid::new_v4());
        let mut metadata = Metadata::from_connection(&alias, connection);
        metadata.hidden = true;
        config.commit(&write_metadata(&config.source, metadata)?)?;
        return Ok(Removal::Removed);
    };
    let mut metadata = Metadata::from_connection(alias, connection);
    metadata.hidden = true;
    let mut text = config.source.clone();
    let jump_host = legacy_jump
        || document.directives.iter().any(|item| {
            item.key == "proxyjump"
                && item
                    .values
                    .iter()
                    .flat_map(|value| value.split(','))
                    .any(|item| {
                        crate::ssh::jump::alias_override(item)
                            .0
                            .eq_ignore_ascii_case(alias)
                    })
        });
    if !jump_host {
        if let Some((start, end)) = managed_block(&text, alias) {
            text.replace_range(start..end, "");
        }
    }
    let outcome = if jump_host {
        Removal::JumpHost
    } else if config
        .document(&text)?
        .aliases
        .contains_key(&alias.to_ascii_lowercase())
    {
        Removal::Hidden
    } else {
        Removal::Removed
    };
    config.commit(&write_metadata(&text, metadata)?)?;
    Ok(outcome)
}

fn line_ending(source: &str) -> &'static str {
    if source.contains("\r\n") {
        "\r\n"
    } else {
        "\n"
    }
}

fn append_comment(source: &str, comment: &str) -> String {
    let newline = line_ending(source);
    if source.is_empty() || source.ends_with('\n') {
        format!("{source}{comment}{newline}")
    } else {
        format!("{source}{newline}{comment}{newline}")
    }
}

fn write_metadata(source: &str, metadata: Metadata) -> AppResult<String> {
    let newline = line_ending(source);
    let encoded = serde_json::to_string(&metadata)
        .map_err(|error| AppError::local("序列化连接附加信息失败", error))?;
    let comment = format!("{METADATA}{encoded}");
    let mut text = String::new();
    let mut replaced = false;
    for line in source.split_inclusive('\n') {
        if let Some(existing) = parse_metadata(line) {
            if existing.alias.eq_ignore_ascii_case(&metadata.alias) {
                if !replaced {
                    text.push_str(&comment);
                    text.push_str(newline);
                    replaced = true;
                }
                continue;
            }
        }
        text.push_str(line);
    }
    if !replaced {
        text = append_comment(&text, &comment);
    }
    Ok(text)
}

fn host_blocks(source: &str, alias: &str) -> Vec<(usize, Range<usize>)> {
    let mut blocks = Vec::new();
    let mut start = None;
    let mut offset = 0;
    for line in source.split_inclusive('\n') {
        if let Some(item) = directive(line) {
            if matches!(item.key.as_str(), "host" | "match") {
                if let Some((head, body)) = start.take() {
                    blocks.push((head, body..offset));
                }
                if item.key == "host"
                    && item.values.len() == 1
                    && item.values[0].eq_ignore_ascii_case(alias)
                {
                    start = Some((offset, offset + line.len()));
                }
            }
        }
        offset += line.len();
    }
    if let Some((head, body)) = start {
        blocks.push((head, body..source.len()));
    }
    blocks
}

fn managed_block(source: &str, alias: &str) -> Option<(usize, usize)> {
    let (head, body) = host_blocks(source, alias).into_iter().next()?;
    let lines = source[..head].lines();
    let marker = format!("{MANAGED} {alias}");
    if lines.last()?.trim() != marker {
        return None;
    }
    let end_marker = format!("# Farink end host {alias}");
    let mut offset = body.start;
    for line in source[body].split_inclusive('\n') {
        offset += line.len();
        if line.trim() == end_marker {
            let start = source[..head].rfind(&marker)?;
            return Some((start, offset));
        }
    }
    None
}

fn quote(value: &str) -> AppResult<String> {
    if value.is_empty() || value.chars().any(char::is_control) {
        return Err(AppError::local_only("OpenSSH 参数为空或包含控制字符"));
    }
    if value
        .bytes()
        .all(|byte| byte.is_ascii_alphanumeric() || b"._-~/:@,[]%+=$${}".contains(&byte))
    {
        return Ok(value.to_string());
    }
    Ok(format!(
        "\"{}\"",
        value.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}

fn ssh_identity_path(path: &str) -> String {
    let path = path.replace('\\', "/");
    if path.starts_with('/') || path.starts_with('~') || path.contains(":/") {
        path
    } else {
        format!("~/.ssh/{path}")
    }
}

fn configured_identities(connection: &Connection) -> Vec<String> {
    let mut files = connection.identity_files.clone();
    if let Some(primary) = &connection.key_name {
        if files.first() != Some(primary) {
            files.insert(0, primary.clone());
        }
    }
    files
}

fn option_lines(connection: &Connection, key: &str) -> AppResult<Vec<(&'static str, String)>> {
    let yes_no = |value| if value { "yes" } else { "no" }.to_string();
    let one = |name, value| Ok(vec![(name, value)]);
    match key {
        "hostname" => one("HostName", quote(connection.host.trim())?),
        "user" => one("User", quote(connection.username.trim())?),
        "port" if connection.port != 0 => one("Port", connection.port.to_string()),
        "port" => Err(AppError::local_only("SSH 端口必须大于 0")),
        "proxyjump" => one(
            "ProxyJump",
            quote(connection.proxy_jump.as_deref().unwrap_or("none"))?,
        ),
        "serveraliveinterval" => one("ServerAliveInterval", connection.keepalive.to_string()),
        "forwardagent" => one("ForwardAgent", yes_no(connection.agent_forward)),
        "preferredauthentications" => one(
            "PreferredAuthentications",
            match connection.auth {
                AuthMethod::Password => "password",
                AuthMethod::PrivateKey | AuthMethod::Agent => "publickey",
                AuthMethod::Auto => "publickey,keyboard-interactive,password",
            }
            .into(),
        ),
        "pubkeyauthentication" => one(
            "PubkeyAuthentication",
            yes_no(connection.auth != AuthMethod::Password),
        ),
        "passwordauthentication" => one(
            "PasswordAuthentication",
            yes_no(
                connection.auth == AuthMethod::Password
                    || connection.auth == AuthMethod::Auto && connection.ssh_password_allowed,
            ),
        ),
        "identitiesonly" => one(
            "IdentitiesOnly",
            yes_no(connection.auth == AuthMethod::PrivateKey || !connection.ssh_agent_allowed),
        ),
        "identityfile" => {
            if matches!(connection.auth, AuthMethod::Agent | AuthMethod::Password)
                || connection.auth == AuthMethod::Auto && !connection.ssh_default_keys
            {
                return one("IdentityFile", "none".into());
            }
            let identities = configured_identities(connection);
            if identities.is_empty() && connection.auth == AuthMethod::PrivateKey {
                return one("IdentityFile", "~/.ssh/id_ed25519".into());
            }
            identities
                .iter()
                .map(|path| Ok(("IdentityFile", quote(&ssh_identity_path(path))?)))
                .collect()
        }
        "localforward" | "remoteforward" | "dynamicforward" => {
            let (kind, name) = match key {
                "localforward" => (TunnelKind::Local, "LocalForward"),
                "remoteforward" => (TunnelKind::Remote, "RemoteForward"),
                _ => (TunnelKind::Socks, "DynamicForward"),
            };
            connection
                .tunnels
                .iter()
                .filter(|item| item.auto_start && item.kind == kind)
                .map(|item| {
                    let listen = quote(&socket_address(&item.listen_host, item.listen_port))?;
                    let value = if kind == TunnelKind::Socks {
                        listen
                    } else {
                        let dest = quote(&socket_address(&item.dest_host, item.dest_port))?;
                        format!("{listen} {dest}")
                    };
                    Ok((name, value))
                })
                .collect()
        }
        _ => Ok(Vec::new()),
    }
}

fn socket_address(host: &str, port: u16) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn forward_addresses(connection: &Connection, kind: TunnelKind) -> Vec<(&str, u16, &str, u16)> {
    connection
        .tunnels
        .iter()
        .filter(|item| item.auto_start && item.kind == kind)
        .map(|item| {
            (
                item.listen_host.as_str(),
                item.listen_port,
                item.dest_host.as_str(),
                item.dest_port,
            )
        })
        .collect()
}

fn changed_fields(before: &Connection, after: &Connection) -> Vec<&'static str> {
    let mut changed = Vec::new();
    if before.host != after.host {
        changed.push("hostname");
    }
    if before.username != after.username {
        changed.push("user");
    }
    if before.port != after.port {
        changed.push("port");
    }
    if before.proxy_jump != after.proxy_jump {
        changed.push("proxyjump");
    }
    if before.keepalive != after.keepalive {
        changed.push("serveraliveinterval");
    }
    if before.agent_forward != after.agent_forward {
        changed.push("forwardagent");
    }
    let both_auto = before.auth == AuthMethod::Auto && after.auth == AuthMethod::Auto;
    if before.auth != after.auth
        || both_auto
            && (before.ssh_agent_allowed != after.ssh_agent_allowed
                || before.ssh_password_allowed != after.ssh_password_allowed)
    {
        changed.extend(AUTH_FIELDS);
    }
    if before.auth != after.auth
        || before.key_name != after.key_name
        || before.identity_files != after.identity_files
        || both_auto && before.ssh_default_keys != after.ssh_default_keys
    {
        changed.push("identityfile");
    }
    for (kind, field) in [
        (TunnelKind::Local, "localforward"),
        (TunnelKind::Remote, "remoteforward"),
        (TunnelKind::Socks, "dynamicforward"),
    ] {
        if forward_addresses(before, kind) != forward_addresses(after, kind) {
            changed.push(field);
        }
    }
    changed
}

fn render_options(connection: &Connection, fields: &[&str], newline: &str) -> AppResult<String> {
    let mut result = String::new();
    for field in fields {
        for (key, value) in option_lines(connection, field)? {
            result.push_str(&format!("    {key} {value}{newline}"));
        }
    }
    Ok(result)
}

fn write_host(source: &str, alias: &str, connection: &Connection) -> AppResult<String> {
    let newline = line_ending(source);
    let options = render_options(connection, FIELDS, newline)?;
    // Put new hosts before the first conditional so later wildcard defaults
    // keep applying to other hosts. Preserve any top-level options in place.
    let mut offset = 0;
    let mut marker_start = None;
    for line in source.split_inclusive('\n') {
        if directive(line).is_some_and(|item| matches!(item.key.as_str(), "host" | "match")) {
            if let Some(marker) = marker_start {
                offset = marker;
            }
            break;
        }
        marker_start = line.trim().starts_with(MANAGED).then_some(offset);
        offset += line.len();
    }
    let bom = if source.starts_with('\u{feff}') {
        '\u{feff}'.len_utf8()
    } else {
        0
    };
    offset = offset.max(bom);
    let (prefix, suffix) = source.split_at(offset);
    let separator = if prefix.len() > bom && !prefix.ends_with('\n') {
        newline
    } else {
        ""
    };
    let text = format!(
        "{prefix}{separator}{MANAGED} {alias}{newline}Host {alias}{newline}{options}# Farink end host {alias}{newline}{newline}{suffix}"
    );
    write_metadata(&text, Metadata::from_connection(alias, connection))
}

fn edit_host(
    source: &str,
    alias: &str,
    connection: &Connection,
    fields: &[&str],
) -> AppResult<String> {
    let blocks = host_blocks(source, alias);
    let [(_, body)] = blocks.as_slice() else {
        return Err(AppError::local_only(
            "此主机来自 Include、共享 Host 段或多个配置段，请在 OpenSSH 原文件中编辑连接参数",
        ));
    };
    let newline = line_ending(source);
    let mut remaining = fields.to_vec();
    let mut edited = String::new();
    for line in source[body.clone()].split_inclusive('\n') {
        if let Some(item) = directive(line) {
            if fields.contains(&item.key.as_str()) {
                if let Some(index) = remaining.iter().position(|field| *field == item.key) {
                    let field = remaining.remove(index);
                    edited.push_str(&render_options(connection, &[field], newline)?);
                }
                if let Some(comment) = inline_comment(line) {
                    edited.push_str("    ");
                    edited.push_str(comment.trim_end());
                    edited.push_str(newline);
                }
                continue;
            }
        }
        edited.push_str(line);
    }
    let mut content = render_options(connection, &remaining, newline)?;
    if body.start == source.len() && !source.ends_with('\n') {
        content.insert_str(0, newline);
    }
    content.push_str(&edited);
    let mut result = source.to_string();
    result.replace_range(body.clone(), &content);
    Ok(result)
}

fn inline_comment(line: &str) -> Option<&str> {
    let mut quote = None;
    let mut escaped = false;
    let mut whitespace = false;
    for (index, c) in line.char_indices() {
        if escaped {
            escaped = false;
            whitespace = false;
            continue;
        }
        if c == '\\' {
            escaped = true;
            whitespace = false;
            continue;
        }
        if quote == Some(c) {
            quote = None;
        } else if quote.is_none() && matches!(c, '"' | '\'') {
            quote = Some(c);
        } else if quote.is_none() && c == '#' && whitespace {
            return Some(&line[index..]);
        }
        whitespace = c.is_ascii_whitespace();
    }
    None
}

struct Reader<'a> {
    home: &'a Path,
    document: Document,
    files: usize,
    bytes: usize,
    stack: Vec<PathBuf>,
}

impl Reader<'_> {
    fn read(&mut self, text: &str, include_base: &Path, main: bool, depth: usize) -> AppResult<()> {
        self.files += 1;
        self.bytes += text.len();
        if depth > 12 || self.files > MAX_FILES || self.bytes > MAX_CONFIG_BYTES {
            return Err(AppError::local_only(
                "OpenSSH Include 的层级或文件大小超出读取上限",
            ));
        }
        for line in text.lines() {
            if main {
                if let Some(metadata) = parse_metadata(line) {
                    self.document
                        .metadata
                        .insert(metadata.alias.to_ascii_lowercase(), metadata);
                }
            }
            let Some(item) = directive(line) else {
                let trimmed = line.trim_start_matches('\u{feff}').trim();
                if !trimmed.is_empty() && !trimmed.starts_with('#') {
                    return Err(AppError::local_only(
                        "OpenSSH 配置中有无法解析的行，请检查文件格式",
                    ));
                }
                continue;
            };
            if item.key == "host" {
                for alias in item.values.iter().filter(|alias| valid_alias(alias)) {
                    self.document
                        .aliases
                        .entry(alias.to_ascii_lowercase())
                        .or_insert_with(|| alias.clone());
                }
            }
            if item.key == "include" {
                for value in &item.values {
                    let value = expand_env(value);
                    let path = if let Some(relative) = value.strip_prefix("~/") {
                        self.home.join(relative)
                    } else {
                        include_base.join(value)
                    };
                    let pattern = path.to_string_lossy().replace('\\', "/");
                    let paths = glob::glob_with(
                        &pattern,
                        glob::MatchOptions {
                            case_sensitive: !cfg!(windows),
                            require_literal_separator: true,
                            require_literal_leading_dot: true,
                        },
                    )
                    .map_err(|error| AppError::local("无法解析 SSH Include 路径", error))?;
                    for included in paths {
                        let included = included
                            .map_err(|error| AppError::local("无法读取 SSH Include 路径", error))?;
                        let canonical = fs::canonicalize(&included)
                            .map_err(|error| AppError::local("无法定位 SSH Include 文件", error))?;
                        if self.stack.contains(&canonical) {
                            return Err(AppError::local_only("OpenSSH Include 存在循环引用"));
                        }
                        self.stack.push(canonical);
                        // Included files inherit the caller's active Host/Match state.
                        // Their own Host/Match changes are scoped to the include.
                        self.document.directives.push(Directive {
                            key: "<include>".into(),
                            values: vec![],
                        });
                        self.read(&optional_file(&included)?, include_base, false, depth + 1)?;
                        self.document.directives.push(Directive {
                            key: "</include>".into(),
                            values: vec![],
                        });
                        self.stack.pop();
                    }
                }
                continue;
            }
            self.document.directives.push(item);
        }
        Ok(())
    }
}

fn expand_env(value: &str) -> String {
    let mut result = String::new();
    let mut rest = value;
    while let Some((prefix, next)) = rest.split_once("${") {
        result.push_str(prefix);
        let Some((name, tail)) = next.split_once('}') else {
            result.push_str("${");
            rest = next;
            break;
        };
        if let Ok(value) = std::env::var(name) {
            result.push_str(&value);
        } else {
            result.push_str("${");
            result.push_str(name);
            result.push('}');
        }
        rest = tail;
    }
    result.push_str(rest);
    result
}

fn local_user() -> String {
    std::env::var("USERNAME")
        .or_else(|_| std::env::var("USER"))
        .unwrap_or_else(|_| "root".to_string())
}

fn expand_identity(
    value: &str,
    alias: &str,
    host: &str,
    port: u16,
    user: &str,
    home: &Path,
) -> String {
    let value = expand_env(value);
    let mut expanded = String::new();
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c != '%' {
            expanded.push(c);
            continue;
        }
        match chars.next() {
            Some('%') => expanded.push('%'),
            Some('d') => expanded.push_str(&home.to_string_lossy()),
            Some('h') => expanded.push_str(host),
            Some('n') => expanded.push_str(alias),
            Some('p') => expanded.push_str(&port.to_string()),
            Some('r') => expanded.push_str(user),
            Some('u') => expanded.push_str(&local_user()),
            Some(other) => {
                expanded.push('%');
                expanded.push(other);
            }
            None => expanded.push('%'),
        }
    }
    expanded
}

#[derive(Clone, Copy)]
enum Active {
    Yes,
    No,
    Unknown,
}

fn matches_condition(values: &[String], alias: &str, host: &str, user: &str) -> Active {
    if values == ["all"] {
        return Active::Yes;
    }
    let mut index = 0;
    while index < values.len() {
        let key = values[index].as_str();
        let (negated, key) = key
            .strip_prefix('!')
            .map_or((false, key), |value| (true, value));
        let local;
        let value = match key {
            "originalhost" => alias,
            "host" => host,
            "user" => user,
            "localuser" => {
                local = local_user();
                &local
            }
            "canonical" | "final" => return Active::Unknown,
            _ => return Active::Unknown,
        };
        let Some(pattern) = values.get(index + 1) else {
            return Active::Unknown;
        };
        let patterns = pattern.split(',').map(str::to_string).collect::<Vec<_>>();
        if host_matches(&patterns, &value.to_ascii_lowercase()) == negated {
            return Active::No;
        }
        index += 2;
    }
    Active::Yes
}

impl Document {
    fn connection(&self, alias: &str, home: &Path) -> Connection {
        let lower = alias.to_ascii_lowercase();
        let metadata = self.metadata.get(&lower);
        let mut fields = BTreeMap::<&str, &str>::new();
        let mut identities = Vec::new();
        let mut issues = BTreeSet::new();
        let mut forwards = Vec::new();
        let mut active = Active::Yes;
        let mut includes = Vec::new();
        let mut matched_alias = false;
        let username = local_user();
        for item in &self.directives {
            if item.key == "<include>" {
                includes.push(active);
                continue;
            }
            if item.key == "</include>" {
                active = includes.pop().unwrap_or(Active::No);
                continue;
            }
            if includes.iter().any(|mode| matches!(mode, Active::No)) {
                continue;
            }
            if item.key == "host" {
                active = if host_matches(&item.values, &lower) {
                    if item
                        .values
                        .iter()
                        .any(|name| name.eq_ignore_ascii_case(alias))
                    {
                        matched_alias = true;
                    }
                    Active::Yes
                } else {
                    Active::No
                };
                continue;
            }
            if item.key == "match" {
                active = matches_condition(
                    &item.values,
                    alias,
                    fields.get("hostname").copied().unwrap_or(alias),
                    fields.get("user").copied().unwrap_or(&username),
                );
                continue;
            }
            let Some(value) = item.values.first().map(String::as_str) else {
                continue;
            };
            if matches!(active, Active::No) {
                continue;
            }
            if matches!(active, Active::Unknown)
                || includes.iter().any(|mode| matches!(mode, Active::Unknown))
            {
                if FIELDS.contains(&item.key.as_str()) || unsupported(&item.key, value) {
                    issues.insert("Match".to_string());
                }
                continue;
            }
            if item.key == "identityfile" {
                if !identities.contains(&value) {
                    identities.push(value)
                }
            } else if matches!(
                item.key.as_str(),
                "localforward" | "remoteforward" | "dynamicforward"
            ) {
                if let Some(tunnel) = parse_forward(item, forwards.len()) {
                    forwards.push(tunnel);
                } else {
                    issues.insert(item.key.clone());
                }
            } else {
                fields.entry(item.key.as_str()).or_insert(value);
            }
        }
        issues.extend(
            fields
                .iter()
                .filter(|(key, value)| unsupported(key, value))
                .map(|(key, _)| (*key).to_string()),
        );
        let get = |key: &str| fields.get(key).copied();
        let host = get("hostname").unwrap_or(alias).replace("%h", alias);
        let user = get("user").unwrap_or(&username).to_string();
        let port = match get("port") {
            None => 22,
            Some(value) => match value.parse::<u16>().ok().filter(|port| *port > 0) {
                Some(port) => port,
                None => {
                    issues.insert("Port".into());
                    22
                }
            },
        };
        let password_only = get("pubkeyauthentication")
            .is_some_and(|value| value.eq_ignore_ascii_case("no"))
            || get("preferredauthentications")
                .is_some_and(|value| value.eq_ignore_ascii_case("password"));
        let no_identity_files = identities.len() == 1 && identities[0].eq_ignore_ascii_case("none");
        let agent_only = no_identity_files
            && !password_only
            && get("preferredauthentications")
                .is_some_and(|value| value.eq_ignore_ascii_case("publickey"));
        let auth = if password_only {
            AuthMethod::Password
        } else if agent_only {
            AuthMethod::Agent
        } else {
            metadata
                .and_then(|metadata| metadata.auth)
                .unwrap_or(AuthMethod::Auto)
        };
        let identity_files = identities
            .into_iter()
            .filter(|value| !value.eq_ignore_ascii_case("none"))
            .map(|value| expand_identity(value, alias, &host, port, &user, home))
            .collect::<Vec<_>>();
        let saved_tunnels = metadata
            .map(|item| item.tunnels.as_slice())
            .unwrap_or_default();
        let mut tunnels = saved_tunnels
            .iter()
            .filter(|item| !item.auto_start)
            .cloned()
            .collect::<Vec<_>>();
        for forward in forwards {
            let saved = saved_tunnels.iter().find(|item| {
                item.auto_start
                    && item.kind == forward.kind
                    && item.listen_host == forward.listen_host
                    && item.listen_port == forward.listen_port
            });
            tunnels.push(match saved {
                Some(saved) => Tunnel {
                    id: saved.id.clone(),
                    name: saved.name.clone(),
                    ..forward
                },
                None => forward,
            });
        }
        let password_allowed = get("passwordauthentication")
            .is_none_or(|value| !value.eq_ignore_ascii_case("no"))
            && get("preferredauthentications").is_none_or(|value| {
                value
                    .split(',')
                    .any(|value| value.eq_ignore_ascii_case("password"))
            });
        if auth == AuthMethod::Password && !password_allowed {
            issues.insert("PasswordAuthentication".to_string());
        }
        Connection {
            id: metadata
                .filter(|item| !item.id.is_empty())
                .map(|item| item.id.clone())
                .unwrap_or_else(|| format!("ssh:{lower}")),
            ssh_alias: matched_alias.then(|| alias.to_string()),
            name: metadata
                .filter(|item| !item.name.is_empty())
                .map(|item| item.name.clone())
                .unwrap_or_else(|| alias.to_string()),
            host,
            port,
            username: user,
            auth,
            key_name: identity_files.first().cloned(),
            identity_files,
            ssh_password_allowed: password_allowed,
            ssh_agent_allowed: get("identitiesonly")
                .is_none_or(|value| !value.eq_ignore_ascii_case("yes")),
            ssh_default_keys: !no_identity_files,
            ssh_config_issue: (!issues.is_empty())
                .then(|| issues.into_iter().collect::<Vec<_>>().join(", ")),
            group: metadata
                .filter(|item| !item.group.is_empty())
                .map(|item| item.group.clone())
                .unwrap_or_else(|| "默认".into()),
            color: metadata.map(|item| item.color.clone()).unwrap_or_default(),
            favorite: metadata.is_some_and(|item| item.favorite),
            keepalive: get("serveraliveinterval")
                .and_then(|value| value.parse().ok())
                .unwrap_or(30),
            status: "idle".into(),
            last_used: metadata
                .filter(|item| !item.last_used.is_empty())
                .map(|item| item.last_used.clone())
                .unwrap_or_else(|| "尚未连接".into()),
            note: metadata.and_then(|item| item.note.clone()),
            proxy_jump: get("proxyjump")
                .filter(|value| !value.eq_ignore_ascii_case("none"))
                .map(str::to_string),
            tunnels,
            agent_forward: get("forwardagent")
                .is_some_and(|value| value.eq_ignore_ascii_case("yes")),
            system: metadata.and_then(|item| item.system.clone()),
        }
    }
}

fn unsupported(key: &str, value: &str) -> bool {
    let value = value.to_ascii_lowercase();
    match key {
        "proxycommand"
        | "certificatefile"
        | "identityagent"
        | "pkcs11provider"
        | "securitykeyprovider"
        | "hostkeyalias"
        | "revokedhostkeys"
        | "userknownhostsfile"
        | "globalknownhostsfile" => value != "none",
        "canonicalizehostname" | "verifyhostkeydns" | "gssapiauthentication" => value != "no",
        "stricthostkeychecking" => matches!(value.as_str(), "yes" | "on" | "accept-new"),
        "clearallforwardings" => matches!(value.as_str(), "yes" | "on"),
        "remotecommand" | "localcommand" | "sessiontype" => value != "none" && value != "default",
        "requiredrsasize"
        | "hostkeyalgorithms"
        | "pubkeyacceptedalgorithms"
        | "kexalgorithms"
        | "ciphers"
        | "macs"
        | "proxyusefdpass" => true,
        _ => false,
    }
}

fn parse_forward(item: &Directive, index: usize) -> Option<Tunnel> {
    let kind = match item.key.as_str() {
        "localforward" => TunnelKind::Local,
        "remoteforward" => TunnelKind::Remote,
        "dynamicforward" => TunnelKind::Socks,
        _ => return None,
    };
    let listen = item.values.first()?;
    let (listen_host, listen_port) = listen.rsplit_once(':').unwrap_or(("127.0.0.1", listen));
    let (dest_host, dest_port) = if kind == TunnelKind::Socks {
        ("", 0)
    } else {
        let (host, port) = item.values.get(1)?.rsplit_once(':')?;
        (host.trim_matches(['[', ']']), port.parse().ok()?)
    };
    let listen_port = listen_port.parse::<u16>().ok().filter(|value| *value > 0)?;
    Some(Tunnel {
        id: format!("ssh-forward-{index}"),
        name: String::new(),
        kind,
        listen_host: listen_host.trim_matches(['[', ']']).to_string(),
        listen_port,
        dest_host: dest_host.to_string(),
        dest_port,
        auto_start: true,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config(source: &str) -> Config {
        let home = std::env::temp_dir().join(format!("farink-ssh-test-{}", uuid::Uuid::new_v4()));
        Config {
            path: home.join(".ssh/config"),
            home,
            source: source.to_string(),
            legacy: Vec::new(),
        }
    }

    #[test]
    fn removal_checks_snapshot_and_preserves_external_and_jump_hosts() {
        for (managed, jump, expected) in [
            (true, false, Removal::Removed),
            (false, false, Removal::Hidden),
            (true, true, Removal::JumpHost),
        ] {
            let mut source = "Host test\n  HostName original.example\n  User dev\n".to_string();
            if managed {
                source = format!("{MANAGED} test\n{source}# Farink end host test\n");
            }
            if jump {
                source.push_str("Host target\n  ProxyJump test\n");
            }
            let c = config(&source);
            fs::create_dir_all(c.path.parent().unwrap()).unwrap();
            let profile = ConfigProfile {
                home: c.home.clone(),
                legacy: vec![],
            };
            fs::write(&c.path, &source).unwrap();
            let original = load_snapshot(&profile)
                .unwrap()
                .0
                .into_iter()
                .find(|c| c.ssh_alias.as_deref() == Some("test"))
                .unwrap();
            let changed = source.replace("original.example", "new.example");
            fs::write(&c.path, &changed).unwrap();
            assert!(remove(&profile, &original).is_err());
            assert_eq!(fs::read_to_string(&c.path).unwrap(), changed);
            fs::write(&c.path, &source).unwrap();
            assert_eq!(remove(&profile, &original).unwrap(), expected);
            assert!(!load_snapshot(&profile)
                .unwrap()
                .0
                .iter()
                .any(|c| c.id == original.id));
            let hidden = hidden_connections(&profile).unwrap();
            if expected == Removal::Removed {
                assert!(hidden.is_empty());
            } else {
                assert_eq!(hidden[0].id, original.id);
                restore_hidden(&profile, &hidden[0]).unwrap();
                assert!(load_snapshot(&profile)
                    .unwrap()
                    .0
                    .iter()
                    .any(|c| c.id == original.id));
            }
            fs::remove_dir_all(&c.home).unwrap();
        }
    }

    #[test]
    fn resolves_wildcards_and_order_and_parses_windows_identity_paths() {
        let config = config(concat!(
            "# notes\r\n",
            "Host Work alt\r\n",
            "  HostName example.test\r\n",
            "  IdentityFile \"C:\\SSH Keys\\id_ed25519\"\r\n",
            "  IdentityFile ~/.ssh/second\r\n",
            "  ProxyJump jump\r\n",
            "Host * !excluded\r\n",
            "  User tester\r\n",
            "  Port 2222\r\n",
            "Host work\r\n",
            "  Port 9999\r\n",
            "Host excluded\r\n",
            "  User other\r\n",
        ));
        let doc = config.document(&config.source).unwrap();
        assert_eq!(
            doc.aliases.keys().cloned().collect::<Vec<_>>(),
            ["alt", "excluded", "work"]
        );
        let work = doc.connection("Work", &config.home);
        assert_eq!(work.host, "example.test");
        assert_eq!(work.port, 2222);
        assert_eq!(work.username, "tester");
        assert_eq!(work.auth, AuthMethod::Auto);
        assert_eq!(work.proxy_jump.as_deref(), Some("jump"));
        assert_eq!(
            work.identity_files,
            ["C:\\SSH Keys\\id_ed25519", "~/.ssh/second"]
        );
        assert_eq!(doc.connection("excluded", &config.home).username, "other");
    }

    #[test]
    fn edits_one_host_and_preserves_comments_and_unrelated_rules() {
        let config = config("Host target\r\n  HostName old.test # keep me\r\n  Compression yes\r\n\r\nHost *\r\n  User demo\r\n");
        let mut target = config
            .document(&config.source)
            .unwrap()
            .connection("target", &config.home);
        target.host = "new.test".into();
        let edited = edit_host(&config.source, "target", &target, &["hostname"]).unwrap();
        assert!(edited.contains("HostName new.test\r\n    # keep me\r\n  Compression yes"));
        assert!(edited.ends_with("Host *\r\n  User demo\r\n"));
        assert!(edit_host("Host one two\n  User demo\n", "one", &target, &["user"]).is_err());
    }

    #[test]
    fn multiple_managed_hosts_keep_their_boundaries_and_legacy_ids() {
        let config = config("# untouched\nHost existing\n  HostName old.test\n");
        let mut host = config
            .document(&config.source)
            .unwrap()
            .connection("existing", &config.home);
        host.id = "cn-old-1".into();
        host.name = "显示名".into();
        host.port = 2222;
        host.favorite = true;
        let first = write_host(&config.source, "existing-2", &host).unwrap();
        let second = write_host(
            &first,
            "other",
            &Connection {
                id: "cn-old-2".into(),
                ..host.clone()
            },
        )
        .unwrap();
        let doc = config.document(&second).unwrap();
        let migrated = doc.connection("existing-2", &config.home);
        assert_eq!(migrated.id, "cn-old-1");
        assert_eq!(migrated.port, 2222);
        assert!(migrated.favorite);
        assert!(managed_block(&second, "existing-2").is_some());
        assert!(managed_block(&second, "other").is_some());
        assert!(managed_block(&second, "existing").is_none());
        let (start, end) = managed_block(&second, "existing-2").unwrap();
        let mut removed = second;
        removed.replace_range(start..end, "");
        let doc = config.document(&removed).unwrap();
        assert!(doc.aliases.contains_key("existing"));
        assert!(doc.aliases.contains_key("other"));
        assert!(!doc.aliases.contains_key("existing-2"));
    }

    #[test]
    fn resolves_include_and_refuses_to_assume_match_exec() {
        let mut config = config(concat!(
            "Include hosts/*.conf\n",
            "Match exec \"some-command\"\n  User unverified\n",
            "Host *\n  User fallback\n",
        ));
        let includes = config.home.join(".ssh/hosts");
        fs::create_dir_all(&includes).unwrap();
        fs::write(
            includes.join("team.conf"),
            "Host team\n  HostName team.test\n",
        )
        .unwrap();
        config.commit(&config.source).unwrap();
        let doc = config.document(&config.source).unwrap();
        let team = doc.connection("team", &config.home);
        assert_eq!(team.host, "team.test");
        assert_eq!(team.username, "fallback");
        assert_eq!(team.ssh_config_issue.as_deref(), Some("Match"));
        // Compare-and-replace uses the snapshot from the initial read.
        fs::write(&config.path, &config.source).unwrap();
        config.commit("Host replaced\n").unwrap();
        assert!(config.commit("Host second-edit\n").is_err());
        config.source.clear();
        fs::remove_dir_all(&config.home).unwrap();
    }

    #[test]
    fn checks_shared_config_with_system_openssh_when_installed() {
        let ssh = if cfg!(windows) { "ssh.exe" } else { "ssh" };
        if std::process::Command::new(ssh).arg("-V").output().is_err() {
            return;
        }
        let config = config("Host *\n  User default-user\n  Port 22\n");
        let mut connection = config
            .document(&config.source)
            .unwrap()
            .connection("demo", &config.home);
        connection.host = "example.test".into();
        connection.username = "custom-user".into();
        connection.port = 2222;
        connection.auth = AuthMethod::PrivateKey;
        connection.key_name = Some("C:/SSH Keys/id_test".into());
        let text = write_host(&config.source, "demo", &connection).unwrap();
        fs::create_dir_all(config.path.parent().unwrap()).unwrap();
        fs::write(&config.path, text).unwrap();
        let output = std::process::Command::new(ssh)
            .args(["-G", "-F"])
            .arg(&config.path)
            .arg("demo")
            .output()
            .unwrap();
        fs::remove_dir_all(&config.home).unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let values = String::from_utf8_lossy(&output.stdout);
        for line in [
            "hostname example.test",
            "user custom-user",
            "port 2222",
            "identityfile C:/SSH Keys/id_test",
        ] {
            assert!(
                values.lines().any(|actual| actual == line),
                "{line}\n{values}"
            );
        }
    }

    #[test]
    fn migrates_conflicting_aliases_and_preserves_jump_references_and_ids() {
        let config = config("Host jump\n  HostName external.test\nHost *\n  User ops\n");
        let document = config.document(&config.source).unwrap();
        let mut jump = document.connection("jump", &config.home);
        jump.id = "legacy-jump".into();
        jump.host = "old-jump.test".into();
        jump.auth = AuthMethod::Password;
        let mut target = document.connection("work", &config.home);
        target.id = "legacy-work".into();
        target.name = "Work".into();
        target.host = "work.test".into();
        target.proxy_jump = Some("jump".into());
        target.tunnels.push(Tunnel {
            id: "tn-legacy".into(),
            name: "Web".into(),
            kind: TunnelKind::Local,
            listen_host: "127.0.0.1".into(),
            listen_port: 8080,
            dest_host: "localhost".into(),
            dest_port: 80,
            auto_start: true,
        });
        let planned = vec![
            (
                jump,
                MigrationEntry {
                    id: "legacy-jump".into(),
                    name: "jump".into(),
                    alias: "jump-2".into(),
                    conflict: Some("jump".into()),
                },
            ),
            (
                target,
                MigrationEntry {
                    id: "legacy-work".into(),
                    name: "Work".into(),
                    alias: "work".into(),
                    conflict: None,
                },
            ),
        ];
        let mut choices = BTreeMap::from([
            ("legacy-jump".into(), "jump".into()),
            ("legacy-work".into(), "work".into()),
        ]);
        assert!(migrated_text(&config, &document, &planned, &choices).is_err());
        choices.insert("legacy-jump".into(), "old-jump".into());
        let (source, count) = migrated_text(&config, &document, &planned, &choices).unwrap();
        assert_eq!(count, 2);
        let after = config.document(&source).unwrap();
        assert_eq!(after.connection("jump", &config.home).host, "external.test");
        assert_eq!(after.connection("old-jump", &config.home).id, "legacy-jump");
        let work = after.connection("work", &config.home);
        assert_eq!(work.id, "legacy-work");
        assert_eq!(work.proxy_jump.as_deref(), Some("old-jump"));
        assert_eq!(work.tunnels[0].id, "tn-legacy");
        assert!(source.contains("LocalForward 127.0.0.1:8080 localhost:80"));
        assert!(source.lines().any(|line| line == MIGRATED));
    }

    #[test]
    fn save_detects_an_externally_changed_connection_before_overwriting_it() {
        let config = config("Host work\n  HostName new.test\n  User ops\n");
        let document = config.document(&config.source).unwrap();
        let current = document.connection("work", &config.home);
        let original = Connection {
            host: "old.test".into(),
            ..current.clone()
        };
        let edited = Connection {
            name: "Display name".into(),
            ..original.clone()
        };
        assert!(saved_text(&config, &document, edited, Some(&original)).is_err());
        let edited = Connection {
            favorite: true,
            ..current.clone()
        };
        let (source, saved) = saved_text(&config, &document, edited, Some(&current)).unwrap();
        assert!(source.starts_with(&config.source));
        assert!(saved.favorite);
        assert_eq!(saved.host, "new.test");
    }

    #[test]
    fn handles_missing_identity_files_and_keeps_automatic_auth_policy() {
        let config = config("Host work\n  HostName example.test\n  User demo\n  IdentityFile none\n  PasswordAuthentication no\n  IdentitiesOnly yes\n");
        let document = config.document(&config.source).unwrap();
        let current = document.connection("work", &config.home);
        assert_eq!(current.auth, AuthMethod::Auto);
        assert!(!current.ssh_default_keys);
        assert!(!current.ssh_password_allowed);
        assert!(!current.ssh_agent_allowed);
        let draft = Connection {
            port: 2222,
            ..current.clone()
        };
        let (text, saved) = saved_text(&config, &document, draft, Some(&current)).unwrap();
        assert!(text.contains("IdentityFile none"));
        assert_eq!(saved.port, 2222);
        assert!(!saved.ssh_default_keys);
    }
}
