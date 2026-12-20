//! Pin every directory component. No later operation follows a replaced ancestor.
use anyhow::{Context, Result, ensure};
use rustix::fs::{AtFlags, Mode, OFlags, RenameFlags, openat, renameat_with, statat, unlinkat};
use std::{
    fs::{self, File},
    io::{Read, Write},
    os::unix::{ffi::OsStrExt, fs::MetadataExt},
    path::{Component, Path, PathBuf},
};
use uuid::Uuid;

pub(super) fn directory(path: &Path) -> Result<File> {
    ensure!(path.is_absolute(), "Expected an absolute directory");
    #[cfg(target_os = "linux")]
    let search = OFlags::PATH;
    #[cfg(target_os = "macos")]
    let search = OFlags::from_bits_retain(libc::O_SEARCH as _);
    let mut parent = File::open("/")?;
    for component in path.components().skip(1) {
        let Component::Normal(name) = component else {
            anyhow::bail!("Invalid directory")
        };
        parent = openat(
            &parent,
            name,
            search | OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )?
        .into();
    }
    Ok(parent)
}

pub(super) fn open_source(path: &Path) -> Result<File> {
    let dir = directory(path.parent().context("Missing parent")?)?;
    Ok(openat(
        &dir,
        path.file_name().context("Missing filename")?,
        OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
        Mode::empty(),
    )?
    .into())
}

pub(super) struct Stage {
    parent: File,
    named: Option<Named>,
}

struct Named {
    dir: File,
    name: String,
    marker: PathBuf,
    _lock: File,
}

fn name(id: Uuid) -> String {
    format!(".devspace-{id}.part")
}

fn identity(dir: &File) -> Result<[u8; 16]> {
    let meta = dir.metadata()?;
    let mut data = [0; 16];
    data[..8].copy_from_slice(&meta.dev().to_le_bytes());
    data[8..].copy_from_slice(&meta.ino().to_le_bytes());
    Ok(data)
}

// A locked record in the executor's private state lets another process distinguish
// interrupted uploads from those still in progress. Never scan a checkout for files to delete.
pub(crate) fn recover(state: &Path) -> Result<()> {
    let records = state.join("pending-uploads");
    fs::create_dir_all(&records)?;
    for item in fs::read_dir(records.canonicalize()?)? {
        let item = item?;
        let Ok(id) = Uuid::parse_str(&item.file_name().to_string_lossy()) else {
            continue;
        };
        let Ok(mut record) = open_source(&item.path()) else {
            continue;
        };
        if record.try_lock().is_err() {
            continue;
        }
        let mut bytes = Vec::new();
        record.read_to_end(&mut bytes)?;
        let Some((expected, raw)) = bytes.split_at_checked(16) else {
            continue;
        };
        let path = Path::new(std::ffi::OsStr::from_bytes(raw));
        if let Ok(dir) = directory(path)
            && identity(&dir)? == expected
            && matches!(
                unlinkat(&dir, name(id), AtFlags::empty()),
                Ok(()) | Err(rustix::io::Errno::NOENT)
            )
        {
            fs::remove_file(item.path())?;
        }
    }
    Ok(())
}

impl Stage {
    pub(super) fn new(state: &Path, dest: &Path) -> Result<(Self, File)> {
        let parent_path = dest.parent().context("Missing parent")?;
        let parent = directory(parent_path)?;
        ensure!(
            matches!(
                statat(
                    &parent,
                    dest.file_name().context("Missing filename")?,
                    AtFlags::SYMLINK_NOFOLLOW
                ),
                Err(rustix::io::Errno::NOENT)
            ),
            "Destination already exists"
        );
        #[cfg(target_os = "linux")]
        if let Ok(file) = openat(
            &parent,
            ".",
            OFlags::TMPFILE | OFlags::RDWR | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        ) {
            return Ok((
                Self {
                    parent,
                    named: None,
                },
                file.into(),
            ));
        }
        Self::named(state, parent, parent_path)
    }

    fn named(state: &Path, parent: File, parent_path: &Path) -> Result<(Self, File)> {
        let records = state.join("pending-uploads").canonicalize()?;
        #[cfg(target_os = "macos")]
        let private = directory(&records)?;
        #[cfg(target_os = "macos")]
        let (dir, path) = if private.metadata()?.dev() == parent.metadata()?.dev() {
            (private, records.as_path())
        } else {
            (parent.try_clone()?, parent_path)
        };
        #[cfg(target_os = "linux")]
        let (dir, path) = (parent.try_clone()?, parent_path);
        let id = Uuid::new_v4();
        let marker = records.join(id.to_string());
        let mut record = tempfile::NamedTempFile::new_in(&records)?;
        record.as_file().try_lock()?;
        record.write_all(&identity(&dir)?)?;
        record.write_all(path.as_os_str().as_bytes())?;
        let lock = record.persist_noclobber(&marker)?;
        let name = name(id);
        let file = openat(
            &dir,
            &name,
            OFlags::CREATE | OFlags::EXCL | OFlags::RDWR | OFlags::CLOEXEC,
            Mode::RUSR | Mode::WUSR,
        )
        .inspect_err(|_| {
            let _ = fs::remove_file(&marker);
        })?;
        Ok((
            Self {
                parent,
                named: Some(Named {
                    dir,
                    name,
                    marker,
                    _lock: lock,
                }),
            },
            file.into(),
        ))
    }

    pub(super) fn publish(&self, dest: &Path, file: &File) -> Result<()> {
        let current = directory(dest.parent().context("Missing parent")?)?.metadata()?;
        let pinned = self.parent.metadata()?;
        ensure!(
            (current.dev(), current.ino()) == (pinned.dev(), pinned.ino()),
            "Destination changed"
        );
        let dest = dest.file_name().context("Missing filename")?;
        let Some(named) = &self.named else {
            #[cfg(target_os = "linux")]
            {
                use std::os::fd::AsRawFd;
                let path = format!("/proc/self/fd/{}", file.as_raw_fd());
                rustix::fs::linkat(
                    rustix::fs::CWD,
                    path,
                    &self.parent,
                    dest,
                    AtFlags::SYMLINK_FOLLOW,
                )?;
                return Ok(());
            }
            #[cfg(target_os = "macos")]
            unreachable!()
        };
        let staged = statat(&named.dir, &named.name, AtFlags::SYMLINK_NOFOLLOW)?;
        let expected = file.metadata()?;
        ensure!(
            staged.st_ino == expected.ino() && expected.nlink() == 1,
            "Staging file changed"
        );
        renameat_with(
            &named.dir,
            &named.name,
            &self.parent,
            dest,
            RenameFlags::NOREPLACE,
        )?;
        Ok(())
    }
}

impl Drop for Named {
    fn drop(&mut self) {
        if matches!(
            unlinkat(&self.dir, &self.name, AtFlags::empty()),
            Ok(()) | Err(rustix::io::Errno::NOENT)
        ) {
            let _ = fs::remove_file(&self.marker);
        }
    }
}

#[test]
fn recover_only_abandoned_uploads() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    recover(&root).unwrap();
    let (active, _) = Stage::named(&root, directory(&root).unwrap(), &root).unwrap();
    let active = active.named.unwrap();
    let (abandoned, _) = Stage::named(&root, directory(&root).unwrap(), &root).unwrap();
    let abandoned = abandoned.named.unwrap();
    let part = if cfg!(target_os = "macos") {
        abandoned.marker.parent().unwrap()
    } else {
        &root
    }
    .join(&abandoned.name);
    assert!(part.exists());
    let unrelated = root.join(".devspace-unrelated.part");
    fs::write(&unrelated, b"keep").unwrap();
    abandoned._lock.unlock().unwrap();
    recover(&root).unwrap();
    assert!(!part.exists() && !abandoned.marker.exists());
    assert!(active.marker.exists());
    assert!(unrelated.exists());
}

#[test]
fn swapped_ancestor_is_never_followed() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let outside = tempfile::tempdir().unwrap();
    let parent = root.join("parent");
    fs::create_dir(&parent).unwrap();
    recover(&root).unwrap();
    let path = parent.join("new");
    let (stage, file) = Stage::new(&root, &path).unwrap();
    fs::rename(&parent, root.join("moved")).unwrap();
    std::os::unix::fs::symlink(outside.path(), &parent).unwrap();
    fs::write(outside.path().join("existing"), b"outside").unwrap();
    assert!(open_source(&parent.join("existing")).is_err());
    assert!(stage.publish(&path, &file).is_err());
    assert!(!outside.path().join("new").exists());
    fs::remove_file(&parent).unwrap();
    fs::create_dir(&parent).unwrap();
    assert!(stage.publish(&path, &file).is_err());
}

#[test]
fn traverse_without_directory_listing() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let inner = root.join("inner");
    fs::create_dir(&inner).unwrap();
    fs::write(inner.join("file"), b"ok").unwrap();
    fs::set_permissions(&inner, fs::Permissions::from_mode(0o300)).unwrap();
    let source = open_source(&inner.join("file"));
    fs::set_permissions(&inner, fs::Permissions::from_mode(0o700)).unwrap();
    assert!(source.is_ok());
}

#[test]
fn recovery_does_not_unlink_in_a_replaced_directory() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().canonicalize().unwrap();
    let state = root.join("state");
    recover(&state).unwrap();
    let stage = root.join("stage");
    fs::create_dir(&stage).unwrap();
    let id = Uuid::new_v4();
    let marker = state.join("pending-uploads").join(id.to_string());
    let mut bytes = identity(&directory(&stage).unwrap()).unwrap().to_vec();
    bytes.extend(stage.as_os_str().as_bytes());
    fs::write(&marker, bytes).unwrap();
    fs::rename(&stage, root.join("moved")).unwrap();
    fs::create_dir(&stage).unwrap();
    let replacement = stage.join(name(id));
    fs::write(&replacement, b"unrelated").unwrap();
    recover(&state).unwrap();
    assert!(marker.exists() && replacement.exists());
}
