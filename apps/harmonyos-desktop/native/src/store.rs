use std::{collections::BTreeMap, io::ErrorKind, path::PathBuf};

use farink_core::models::{Connection, SystemInfo};
use farink_core::openssh::{self, ConfigProfile, MigrationEntry};
use farink_core::ssh::tunnel;
use serde::{Deserialize, Serialize};
use tokio::{fs, sync::Mutex};

use crate::{Failure, Result};

pub fn endpoint(host: &str, port: u16) -> String {
    format!("[{}]:{port}", host.to_ascii_lowercase())
}

pub fn normalize_connection(mut connection: Connection) -> Result<Connection> {
    connection.host = connection.host.trim().trim_matches(['[', ']']).to_owned();
    if connection.host.is_empty() || connection.username.trim().is_empty() || connection.port == 0 {
        return Err(Failure::new("请填写有效的主机、端口和用户名"));
    }
    for forward in &connection.tunnels {
        tunnel::validate(forward)?;
    }
    Ok(connection)
}

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Settings {
    connections: Vec<Connection>,
    known_hosts: BTreeMap<String, String>,
}

pub struct Store {
    dir: PathBuf,
    state: Mutex<Option<Settings>>,
}

impl Store {
    pub fn new(dir: PathBuf) -> Self {
        Self {
            dir,
            state: Mutex::default(),
        }
    }

    async fn read(&self, state: &mut Option<Settings>) -> Result<()> {
        if state.is_some() {
            return Ok(());
        }
        let settings = match fs::read(self.dir.join("ssh.json")).await {
            Ok(bytes) => {
                serde_json::from_slice(&bytes).map_err(|_| Failure::new("无法解析本地 SSH 配置"))?
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Settings::default(),
            Err(error) => return Err(Failure::new(format!("无法读取本地 SSH 配置：{error}"))),
        };
        *state = Some(settings);
        Ok(())
    }

    async fn update<T>(&self, change: impl FnOnce(&mut Settings) -> T) -> Result<T> {
        let mut state = self.state.lock().await;
        self.read(&mut state).await?;
        let mut next = state.as_ref().unwrap().clone();
        let result = change(&mut next);
        let write = async {
            fs::create_dir_all(&self.dir).await?;
            let temp = self.dir.join("ssh.json.tmp");
            fs::write(&temp, serde_json::to_vec(&next)?).await?;
            fs::rename(temp, self.dir.join("ssh.json")).await
        }
        .await;
        match write {
            Ok(()) => {
                *state = Some(next);
                Ok(result)
            }
            Err(error) => Err(Failure::new(format!("无法保存本地 SSH 配置：{error}"))),
        }
    }

    pub async fn connections(&self) -> Result<Vec<Connection>> {
        self.config(|profile| Ok(openssh::load_snapshot(profile)?.0)).await
    }

    pub async fn registry(&self) -> Result<Vec<Connection>> {
        self.config(|profile| Ok(openssh::load_registry(profile)?)).await
    }

    async fn config<T>(&self, operation: impl FnOnce(&ConfigProfile) -> Result<T>) -> Result<T> {
        let mut state = self.state.lock().await;
        self.read(&mut state).await?;
        let profile = ConfigProfile {
            home: self.dir.clone(),
            legacy: state.as_ref().unwrap().connections.clone(),
        };
        operation(&profile)
    }

    pub async fn connection(&self, id: &str) -> Result<Connection> {
        self.registry()
            .await?
            .into_iter()
            .find(|connection| connection.id == id)
            .ok_or_else(|| Failure::new("该连接已不存在"))
    }

    pub async fn save(&self, connection: Connection, original: Option<&Connection>) -> Result<Connection> {
        let connection = normalize_connection(connection)?;
        self.config(|profile| Ok(openssh::save(profile, connection, original)?)).await
    }

    pub async fn import(&self, incoming: Vec<Connection>) -> Result<usize> {
        let incoming: Vec<_> = incoming.into_iter().map(normalize_connection).collect::<Result<_>>()?;
        self.config(|profile| Ok(openssh::import(profile, incoming)?)).await
    }

    pub async fn set_system(&self, id: &str, transport: &farink_core::ssh::client::Transport, info: SystemInfo) -> Result<Connection> {
        let mut connection = self.connection(id).await?;
        if !transport.matches_account(&connection.host, connection.port, &connection.username) {
            return Err(Failure::new("连接目标已更改"));
        }
        connection.system = Some(info);
        if connection.ssh_alias.is_some() {
            self.config(|profile| Ok(openssh::update_metadata(profile, &connection)?)).await?;
        } else {
            self.update(|settings| {
                if let Some(saved) = settings.connections.iter_mut().find(|item| item.id == id) {
                    saved.system = connection.system.clone();
                }
            }).await?;
        }
        Ok(connection)
    }

    pub async fn delete(&self, original: &Connection) -> Result<openssh::Removal> {
        self.config(|profile| Ok(openssh::remove(profile, original)?))
            .await
    }

    pub async fn hidden(&self) -> Result<Vec<Connection>> {
        self.config(|profile| Ok(openssh::hidden_connections(profile)?))
            .await
    }

    pub async fn restore(&self, original: &Connection) -> Result<()> {
        self.config(|profile| Ok(openssh::restore_hidden(profile, original)?))
            .await
    }

    pub async fn set_favorite(&self, id: &str, favorite: bool) -> Result<()> {
        let mut connection = self.connection(id).await?;
        connection.favorite = favorite;
        if connection.ssh_alias.is_some() {
            return self.config(|profile| Ok(openssh::update_metadata(profile, &connection)?)).await;
        }
        self.update(|settings| {
            if let Some(connection) = settings
                .connections
                .iter_mut()
                .find(|connection| connection.id == id)
            {
                connection.favorite = favorite;
            }
        })
        .await
    }

    pub async fn preview_migration(&self) -> Result<Vec<MigrationEntry>> {
        self.config(|profile| Ok(openssh::migration_preview(profile)?)).await
    }

    pub async fn migrate(&self, choices: BTreeMap<String, String>) -> Result<usize> {
        self.config(|profile| Ok(openssh::migrate(profile, choices)?)).await
    }

    pub async fn fingerprint(&self, key: &str) -> Result<Option<String>> {
        let mut state = self.state.lock().await;
        self.read(&mut state).await?;
        Ok(state.as_ref().unwrap().known_hosts.get(key).cloned())
    }

    pub async fn trust(&self, key: String, fingerprint: String) -> Result<()> {
        self.update(|settings| {
            settings.known_hosts.insert(key, fingerprint);
        })
        .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn connection(value: serde_json::Value) -> Connection {
        serde_json::from_value(value).expect("connection")
    }

    fn valid() -> serde_json::Value {
        json!({ "id": "a", "name": "A", "host": "example.com", "port": 22, "username": "root", "group": "" })
    }

    #[test]
    fn endpoint_lowercases_the_host() {
        assert_eq!(endpoint("Example.COM", 22), "[example.com]:22");
    }

    #[test]
    fn normalize_strips_brackets_and_surrounding_space() {
        let saved = normalize_connection(connection(json!({
            "id": "a", "name": "A", "host": "  [FE80::1]  ", "port": 22, "username": "root", "group": ""
        })))
        .unwrap();
        assert_eq!(saved.host, "FE80::1");
    }

    #[test]
    fn normalize_rejects_unusable_targets() {
        for patch in [
            json!({ "host": "   " }),
            json!({ "username": " " }),
            json!({ "port": 0 }),
        ] {
            let mut value = valid();
            for (key, item) in patch.as_object().unwrap() {
                value[key] = item.clone();
            }
            assert!(normalize_connection(connection(value)).is_err());
        }
    }

    #[test]
    fn normalize_rejects_an_incomplete_forward() {
        let mut value = valid();
        value["tunnels"] = json!([{ "id": "t", "name": "T", "kind": "local", "listenPort": 8080 }]);
        assert!(normalize_connection(connection(value)).is_err());
    }
}
