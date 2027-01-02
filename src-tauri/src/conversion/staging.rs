//! Private FFmpeg staging: hidden per-attempt directories, sweeping abandoned
//! stages (including partial output), and no-replace publication as
//! `<base>_converted[_N].<ext>`. No placeholder is created before a
//! conversion, so a crash or kill leaves no junk at the final name; the name
//! is chosen only when publishing.

use crate::ffmpeg_args;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::Duration;

const STAGE_PREFIX: &str = ".conv2-stage-v2-";
const LEASE: &[u8] = b"CONV2 stage v2\n";
const STAGE_FILE_STEM: &str = "output";
/// GIF palette written beside the staged output.
pub(super) const PALETTE_FILE: &str = "palette.png";
/// Attempts per candidate name for errors other than "already exists".
const INSTALL_ATTEMPTS: u32 = 3;
/// Suffixes that may fail with such errors before publishing gives up.
const MAX_FAILED_NAMES: u32 = 3;

/// Sleeps (ms) between removal attempts in `Drop`: about 1.5 s in total.
const DROP_REMOVE_BACKOFF: &[u64] = &[50, 100, 200, 400, 800];
/// Sleeps (ms) between removal attempts at batch end.
const BATCH_END_REMOVE_BACKOFF: &[u64] = &[100, 300];

static SEQUENCE: AtomicU64 = AtomicU64::new(0);
/// Stage directories `Drop` could not remove, retried by
/// `retry_pending_removals`.
static PENDING_REMOVALS: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

pub(super) fn private_directory(parent: &Path, prefix: &str) -> std::io::Result<tempfile::TempDir> {
    let mut builder = tempfile::Builder::new();
    builder.prefix(prefix);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    builder.tempdir_in(parent)
}

/// A private staging area for one FFmpeg attempt. FFmpeg writes here only;
/// the result is installed under a free public name after verification.
pub struct StagedOutput {
    dir: PathBuf,
    file: PathBuf,
    keep: bool,
    lease: Option<std::fs::File>,
}

impl StagedOutput {
    pub fn create(output_dir: &Path, extension: &str) -> Result<Self, String> {
        use std::io::Write;
        let stage = private_directory(output_dir, STAGE_PREFIX)
            .map_err(|e| format!("Could not create private stage: {e}"))?;
        let mut lock =
            std::fs::File::create_new(stage.path().join("lease")).map_err(|e| e.to_string())?;
        // An unlocked or unsupported lease must never authorize a later sweep.
        let lease = if lock.try_lock().is_ok() {
            lock.write_all(LEASE).map_err(|e| e.to_string())?;
            Some(lock)
        } else {
            None
        };
        let dir = stage.keep();
        set_hidden(&dir, true);
        Ok(Self {
            file: dir.join(format!("{STAGE_FILE_STEM}.{extension}")),
            dir,
            keep: false,
            lease,
        })
    }

    pub fn path(&self) -> &Path {
        &self.file
    }

    /// Verify the staged result, then install it under the first free
    /// `<base>_converted[_N].<ext>`. A finished encode is never deleted on an
    /// install failure: it is moved somewhere visible and reported instead.
    pub fn publish(
        mut self,
        output_dir: &Path,
        base: &str,
        extension: &str,
    ) -> Result<PathBuf, String> {
        let metadata = std::fs::symlink_metadata(&self.file).map_err(|error| {
            format!(
                "Could not verify staged output {}: {error}",
                self.file.display()
            )
        })?;
        if !metadata.file_type().is_file() || metadata.len() == 0 {
            return Err("FFmpeg reported success but produced no output file.".to_string());
        }
        let mut last_error = None;
        let mut failed_names = 0;
        'names: for suffix in 0..=ffmpeg_args::MAX_OUTPUT_SUFFIX {
            let candidate = output_dir.join(ffmpeg_args::output_file_name(base, suffix, extension));
            for attempt in 0..INSTALL_ATTEMPTS {
                match install_no_replace(&self.file, &candidate) {
                    Ok(()) => return Ok(candidate),
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        continue 'names
                    }
                    Err(error) => {
                        // A vanished source cannot be fixed by retrying.
                        if !self.file.exists() {
                            return Err(format!("Staged output disappeared: {error}"));
                        }
                        last_error = Some(error);
                        if attempt + 1 < INSTALL_ATTEMPTS {
                            std::thread::sleep(Duration::from_millis(150 * u64::from(attempt + 1)));
                        }
                    }
                }
            }
            failed_names += 1;
            if failed_names >= MAX_FAILED_NAMES {
                break;
            }
        }
        let error = last_error
            .map(|error| error.to_string())
            .unwrap_or_else(|| "no free output name".to_string());
        let kept = self.keep_visible();
        Err(format!(
            "Could not save the converted file: {error}. It was kept at {}",
            kept.display()
        ))
    }

    /// Move the staged result out of the sweepable stage name, if possible.
    fn keep_visible(&mut self) -> PathBuf {
        self.keep = true;
        let recovered = self.dir.with_file_name(format!(
            "conv2-recovered-{}-{}",
            std::process::id(),
            SEQUENCE.fetch_add(1, Ordering::Relaxed)
        ));
        let moved = install_no_replace(&self.dir, &recovered).or_else(|_| {
            if matches!(
                std::fs::symlink_metadata(&recovered),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound
            ) {
                std::fs::rename(&self.dir, &recovered)
            } else {
                Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists))
            }
        });
        match moved {
            Ok(()) => {
                set_hidden(&recovered, false);
                recovered.join(self.file.file_name().unwrap_or_default())
            }
            Err(_) => {
                // Keep a finished file that stayed in the stage out of reach of sweeps.
                if let Some(lease) = self.lease.as_mut() {
                    let _ = lease.set_len(0);
                    let _ = std::fs::remove_file(self.dir.join("lease"));
                }
                self.file.clone()
            }
        }
    }
}

impl Drop for StagedOutput {
    fn drop(&mut self) {
        drop(self.lease.take());
        if !self.keep && !remove_dir_retrying(&self.dir, DROP_REMOVE_BACKOFF) {
            // Held open (antivirus, indexer): retry at batch end.
            PENDING_REMOVALS
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .push(self.dir.clone());
        }
    }
}

/// Removes `dir`, retrying with the given sleeps between attempts. A directory
/// that is already gone counts as removed.
fn remove_dir_retrying(dir: &Path, backoff: &[u64]) -> bool {
    let mut attempt = 0;
    loop {
        match std::fs::remove_dir_all(dir) {
            Ok(()) => return true,
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => return true,
            Err(_) => match backoff.get(attempt) {
                Some(millis) => {
                    std::thread::sleep(Duration::from_millis(*millis));
                    attempt += 1;
                }
                None => return false,
            },
        }
    }
}

/// Retries stage directories whose removal failed in `Drop`; call at batch
/// end. Still-present ones stay queued for the next batch and are logged.
pub fn retry_pending_removals() {
    let pending = std::mem::take(
        &mut *PENDING_REMOVALS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner()),
    );
    let mut remaining = Vec::new();
    for dir in pending {
        if !remove_dir_retrying(&dir, BATCH_END_REMOVE_BACKOFF) {
            crate::logging::warn(&format!(
                "Could not remove staging directory {}; will retry at batch end.",
                dir.display()
            ));
            remaining.push(dir);
        }
    }
    if !remaining.is_empty() {
        PENDING_REMOVALS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .extend(remaining);
    }
}

/// Sets or clears the hidden attribute on Windows, where dot-prefixed names
/// are not hidden. Failure is ignored: the entry works either way.
fn set_hidden(path: &Path, hidden: bool) {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        use windows_sys::Win32::Storage::FileSystem::{
            GetFileAttributesW, SetFileAttributesW, FILE_ATTRIBUTE_HIDDEN, INVALID_FILE_ATTRIBUTES,
        };
        let wide: Vec<u16> = path.as_os_str().encode_wide().chain(Some(0)).collect();
        // SAFETY: `wide` is a NUL-terminated buffer that lives for both calls.
        unsafe {
            let current = GetFileAttributesW(wide.as_ptr());
            if current != INVALID_FILE_ATTRIBUTES {
                let next = if hidden {
                    current | FILE_ATTRIBUTE_HIDDEN
                } else {
                    current & !FILE_ATTRIBUTE_HIDDEN
                };
                SetFileAttributesW(wide.as_ptr(), next);
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (path, hidden);
}

/// Atomically move `staged` to `destination`, failing with `AlreadyExists`
/// instead of replacing anything.
#[cfg(any(target_os = "linux", target_os = "macos"))]
pub(super) fn install_no_replace(staged: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::unix::ffi::OsStrExt;
    let from = std::ffi::CString::new(staged.as_os_str().as_bytes())
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    let to = std::ffi::CString::new(destination.as_os_str().as_bytes())
        .map_err(|error| std::io::Error::new(std::io::ErrorKind::InvalidInput, error))?;
    #[cfg(target_os = "linux")]
    // SAFETY: both pointers are NUL-terminated and outlive the call.
    let result = unsafe {
        libc::renameat2(
            libc::AT_FDCWD,
            from.as_ptr(),
            libc::AT_FDCWD,
            to.as_ptr(),
            libc::RENAME_NOREPLACE,
        )
    };
    #[cfg(target_os = "macos")]
    // SAFETY: both pointers are NUL-terminated and outlive the call.
    let result = unsafe { libc::renamex_np(from.as_ptr(), to.as_ptr(), libc::RENAME_EXCL) };
    if result == 0 {
        return Ok(());
    }
    let error = std::io::Error::last_os_error();
    match error.raw_os_error() {
        // The filesystem lacks the no-replace flag: hard-link (atomic, fails
        // if the name exists). Preserve the stage if that also fails.
        Some(code)
            if code == libc::ENOTSUP
                || code == libc::EOPNOTSUPP
                || code == libc::ENOSYS
                || code == libc::EINVAL =>
        {
            install_without_flag(staged, destination)
        }
        _ => Err(error),
    }
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
fn install_without_flag(staged: &Path, destination: &Path) -> std::io::Result<()> {
    match std::fs::hard_link(staged, destination) {
        Ok(()) => {
            let _ = std::fs::remove_file(staged);
            Ok(())
        }
        Err(error)
            // ENOTSUP equals EOPNOTSUPP on Linux only, so they cannot share a pattern.
            if error.raw_os_error().is_some_and(|code| {
                code == libc::ENOTSUP
                    || code == libc::EOPNOTSUPP
                    || code == libc::EPERM
                    || code == libc::ENOSYS
                    || code == libc::EINVAL
            }) =>
        {
            match std::fs::symlink_metadata(destination) {
                Ok(_) => Err(std::io::Error::from(std::io::ErrorKind::AlreadyExists)),
                Err(meta_err) if meta_err.kind() == std::io::ErrorKind::NotFound => {
                    std::fs::rename(staged, destination)
                }
                Err(meta_err) => Err(meta_err),
            }
        }
        Err(error) => Err(error),
    }
}

#[cfg(windows)]
pub(super) fn install_no_replace(staged: &Path, destination: &Path) -> std::io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{MoveFileExW, MOVEFILE_WRITE_THROUGH};
    let from: Vec<u16> = staged.as_os_str().encode_wide().chain(Some(0)).collect();
    let to: Vec<u16> = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect();
    // Without MOVEFILE_REPLACE_EXISTING an occupied name fails atomically.
    // SAFETY: both buffers are NUL-terminated and outlive the call.
    if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } != 0 {
        Ok(())
    } else {
        Err(std::io::Error::last_os_error())
    }
}

#[cfg(not(any(target_os = "linux", target_os = "macos", windows)))]
pub(super) fn install_no_replace(staged: &Path, destination: &Path) -> std::io::Result<()> {
    std::fs::hard_link(staged, destination)?;
    let _ = std::fs::remove_file(staged);
    Ok(())
}

/// Sweep abandoned stages whose lease is valid and unlocked and that hold only
/// `lease`, regular files with stem `output`, and the GIF palette. Any other
/// entry or link leaves the whole stage untouched.
pub fn sweep_stale(output_dir: &Path) {
    use std::ffi::OsStr;
    use std::io::Read;
    let Ok(entries) = std::fs::read_dir(output_dir) else {
        return;
    };
    for entry in entries.flatten() {
        if !entry
            .file_name()
            .to_string_lossy()
            .starts_with(STAGE_PREFIX)
            || !entry.file_type().is_ok_and(|kind| kind.is_dir())
        {
            continue;
        }
        let dir = entry.path();
        let marker = dir.join("lease");
        if !std::fs::symlink_metadata(&marker)
            .is_ok_and(|m| m.is_file() && m.len() == LEASE.len() as u64)
        {
            continue;
        }
        let Ok(mut lease) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&marker)
        else {
            continue;
        };
        if lease.try_lock().is_err() {
            continue;
        }
        let mut bytes = [0; LEASE.len()];
        if lease.read_exact(&mut bytes).is_err() || bytes != LEASE {
            continue;
        }
        let Ok(items) = std::fs::read_dir(&dir) else {
            continue;
        };
        let mut outputs = Vec::new();
        let mut valid = true;
        for item in items {
            let Ok(item) = item else {
                valid = false;
                break;
            };
            let Ok(kind) = item.file_type() else {
                valid = false;
                break;
            };
            let name = item.file_name();
            if name == "lease" {
                if !kind.is_file() {
                    valid = false;
                    break;
                }
            } else if kind.is_file()
                && (name == PALETTE_FILE
                    || Path::new(&name).file_stem() == Some(OsStr::new(STAGE_FILE_STEM)))
            {
                outputs.push(item.path());
            } else {
                valid = false;
                break;
            }
        }
        if !valid {
            continue;
        }
        let mut cleaned = true;
        for path in outputs {
            if std::fs::remove_file(&path).is_err() && std::fs::symlink_metadata(&path).is_ok() {
                cleaned = false;
            }
        }
        if !cleaned {
            continue;
        }
        let _ = std::fs::remove_file(&marker);
        drop(lease);
        let _ = std::fs::remove_dir(&dir);
    }
}
