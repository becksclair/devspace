//! Stage each update beside its destination. Hermes reads three separate
//! files, so retain the previous set until every replacement succeeds.
use std::{
    fs::{self, DirBuilder, File},
    io::{ErrorKind, Write},
    os::unix::fs::{DirBuilderExt, PermissionsExt},
    path::Path,
};

use anyhow::{Context, Result, ensure};
use serde_json::Value;

pub fn check_destination(path: &Path) -> Result<bool> {
    match path.symlink_metadata() {
        Ok(meta) => {
            ensure!(
                meta.is_file(),
                "Destination is not a regular file: {}",
                path.display()
            );
            Ok(true)
        }
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
        Err(e) => Err(e.into()),
    }
}

pub fn write_json(entries: &[(&Path, &Value)]) -> Result<()> {
    let dir = entries[0].0.parent().context("Missing output directory")?;
    DirBuilder::new().recursive(true).mode(0o700).create(dir)?;
    let staging = tempfile::Builder::new()
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(dir)?;
    let mut files = Vec::new();
    for (index, &(path, value)) in entries.iter().enumerate() {
        let exists = check_destination(path)?;
        let mut file = tempfile::NamedTempFile::new_in(staging.path())?;
        serde_json::to_writer_pretty(&mut file, value)?;
        writeln!(file)?;
        file.as_file().sync_all()?;

        let backup = staging.path().join(index.to_string());
        if exists && entries.len() > 1 {
            fs::hard_link(path, &backup)?;
        }
        files.push((file, path, backup));
    }

    let mut published: Vec<(&Path, std::path::PathBuf)> = Vec::new();
    for (file, path, backup) in files {
        if let Err(error) = file.persist(path) {
            for (dest, old) in published.into_iter().rev() {
                let restored = if old.exists() {
                    fs::rename(old, dest)
                } else {
                    fs::remove_file(dest)
                };
                if let Err(e) = restored {
                    let recovery = staging.keep();
                    return Err(e).with_context(|| {
                        format!("Restore previous files from {}", recovery.display())
                    });
                }
            }
            return Err(error.error).with_context(|| format!("Cannot replace {}", path.display()));
        }
        published.push((path, backup));
    }
    File::open(dir)?.sync_all()?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn failed_publication_restores_old_files_and_removes_new_ones() {
        let dir = tempfile::tempdir().unwrap();
        let existing = dir.path().join("old.json");
        let new = dir.path().join("new.json");
        let missing_parent = dir.path().join("missing/other.json");
        fs::write(&existing, "original").unwrap();

        let value = json!({"replacement": true});
        assert!(
            write_json(&[
                (&existing, &value),
                (&new, &value),
                (&missing_parent, &value)
            ])
            .is_err()
        );
        assert_eq!(fs::read_to_string(existing).unwrap(), "original");
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }
}
