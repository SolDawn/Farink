use std::collections::HashSet;
use std::io::{self, ErrorKind};
use std::path::{Component, Path, PathBuf};

use tokio::fs;
use uuid::Uuid;

fn is_uuid(name: &str) -> bool {
    name.len() == 36 && Uuid::parse_str(name).is_ok()
}

fn is_batch(name: &str) -> bool {
    name.strip_prefix("drop-").is_some_and(is_uuid)
}

fn staged_item(cache: &Path, source: &Path) -> Option<PathBuf> {
    let mut parts = source.strip_prefix(cache).ok()?.components();
    match (parts.next(), parts.next(), parts.next(), parts.next()) {
        (
            Some(Component::Normal(batch)),
            Some(Component::Normal(item)),
            Some(Component::Normal(_)),
            None,
        ) if is_batch(batch.to_str()?) && is_uuid(item.to_str()?) => {
            Some(cache.join(batch).join(item))
        }
        _ => None,
    }
}

async fn is_directory(path: &Path) -> io::Result<bool> {
    match fs::symlink_metadata(path).await {
        Ok(metadata) => Ok(metadata.is_dir()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(false),
        Err(error) => Err(error),
    }
}

async fn remove_item(path: &Path) -> io::Result<()> {
    if is_directory(path).await? {
        match fs::remove_dir_all(path).await {
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            result => result,
        }
    } else {
        Ok(())
    }
}

async fn remove_empty_batch(path: &Path) -> io::Result<()> {
    match fs::remove_dir(path).await {
        Err(error)
            if matches!(
                error.kind(),
                ErrorKind::NotFound | ErrorKind::DirectoryNotEmpty
            ) =>
        {
            Ok(())
        }
        result => result,
    }
}

pub(super) async fn release(local_files: &Path, source: &str) -> io::Result<()> {
    let cache = local_files.join(".farink-cache");
    let Some(item) = staged_item(&cache, Path::new(source)) else {
        return Ok(());
    };
    let batch = item.parent().expect("staged item has a batch directory");
    if is_directory(&cache).await? && is_directory(batch).await? {
        remove_item(&item).await?;
        remove_empty_batch(batch).await?;
    }
    Ok(())
}

pub(super) async fn prune(local_files: &Path, sources: &[String]) -> io::Result<()> {
    let cache = local_files.join(".farink-cache");
    if !is_directory(&cache).await? {
        return Ok(());
    }
    let retained: HashSet<_> = sources
        .iter()
        .filter_map(|source| staged_item(&cache, Path::new(source)))
        .collect();
    let mut batches = fs::read_dir(cache).await?;
    while let Some(batch) = batches.next_entry().await? {
        if !batch.file_name().to_str().is_some_and(is_batch) || !batch.file_type().await?.is_dir() {
            continue;
        }
        let batch = batch.path();
        let mut items = fs::read_dir(&batch).await?;
        while let Some(item) = items.next_entry().await? {
            if item.file_name().to_str().is_some_and(is_uuid) && !retained.contains(&item.path()) {
                remove_item(&item.path()).await?;
            }
        }
        drop(items);
        remove_empty_batch(&batch).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn cleanup_preserves_pending_uploads_and_unrelated_paths() {
        let root = std::env::temp_dir().join(format!("farink-drop-test-{}", Uuid::new_v4()));
        let cache = root.join(".farink-cache");
        let batch = cache.join(format!("drop-{}", Uuid::new_v4()));
        let pending = batch.join(Uuid::new_v4().to_string()).join("pending.log");
        let abandoned = batch.join(Uuid::new_v4().to_string()).join("abandoned.log");
        let unrelated = cache
            .join("other")
            .join(Uuid::new_v4().to_string())
            .join("file");
        for path in [&pending, &abandoned, &unrelated] {
            fs::create_dir_all(path.parent().unwrap()).await.unwrap();
            fs::write(path, b"data").await.unwrap();
        }
        let source = pending.to_string_lossy().into_owned();
        prune(&root, std::slice::from_ref(&source)).await.unwrap();
        assert!(pending.exists());
        assert!(!abandoned.exists());
        assert!(unrelated.exists());

        release(&root, &unrelated.to_string_lossy()).await.unwrap();
        release(&root, &source).await.unwrap();
        assert!(!batch.exists());
        assert!(unrelated.exists());
        fs::remove_dir_all(root).await.unwrap();
    }
}
