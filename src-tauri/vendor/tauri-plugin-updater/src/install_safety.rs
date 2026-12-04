// Copyright 2019-2023 Tauri Programme within The Commons Conservancy
// SPDX-License-Identifier: Apache-2.0
// SPDX-License-Identifier: MIT

//! Shared install-path and helper-binary checks used by the platform updaters.
//! Keep this module free of extra crate dependencies so unit tests can run
//! without elevation.

#![allow(dead_code)]

use std::path::{Component, Path, PathBuf};

/// AppleScript used for privileged macOS bundle replacement.
///
/// Paths and identity are handler arguments, quoted before reaching the
/// shell. Every candidate must have the expected bundle identifier,
/// executable, and Resources directory. Only `Contents` moves: the outer
/// `.app` directory keeps its file id, which the Dock item points at. `$BAK`
/// holds the old `Contents` and is removed only after its identity has been
/// verified and a complete replacement is live.
pub const MACOS_PRIVILEGED_INSTALL_SCRIPT: &str = r#"
on installUpdate(srcPath, archivePath, backupPath, bundleIdentifier, executableName, digest, archiveLength, liveFileId)
  do shell script "ARCHIVE=" & quoted form of archivePath & "; SRC=" & quoted form of srcPath & "; BAK=" & quoted form of backupPath & "; BID=" & quoted form of bundleIdentifier & "; EXE=" & quoted form of executableName & "; DIGEST=" & quoted form of digest & "; LENGTH=" & quoted form of archiveLength & "; LIVE_ID=" & quoted form of liveFileId & "; set -eu
umask 077
valid_bundle() {
    B=\"$1\"
    for dir in \"$B\" \"$B/Contents\" \"$B/Contents/Resources\" \"$B/Contents/MacOS\"; do
        /bin/test -d \"$dir\" && /bin/test ! -L \"$dir\" || return 1
    done
    plist=\"$B/Contents/Info.plist\"
    /bin/test -f \"$plist\" && /bin/test ! -L \"$plist\" || return 1
    /bin/test \"$(/usr/libexec/PlistBuddy -c 'Print :CFBundleIdentifier' \"$plist\")\" = \"$BID\" || return 1
    /bin/test \"$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' \"$plist\")\" = \"$EXE\" || return 1
    for name in \"$EXE\" conv2-ffmpeg conv2-ffprobe; do
        file=\"$B/Contents/MacOS/$name\"
        /bin/test ! -L \"$file\" && /bin/test -f \"$file\" && /bin/test -s \"$file\" && /bin/test -x \"$file\" || return 1
    done
}
exchange() {
    /usr/bin/osascript -l JavaScript -e 'ObjC.import(\"Foundation\"); ObjC.bindFunction(\"renamex_np\", [\"int\", [\"char *\", \"char *\", \"unsigned int\"]]); function run(argv) { if ($.renamex_np(argv[0],argv[1],2)) throw new Error(\"Contents exchange failed\"); }' \"$1\" \"$2\"
}
# Pin all destination writes to the already opened application directory.
cd -P \"$SRC\"
/bin/test \"$(/usr/bin/stat -f '%d:%i' .)\" = \"$LIVE_ID\" || exit 1
SRC=.
# Foundation creates a private replacement directory on the destination volume.
work=$(/usr/bin/osascript -l JavaScript -e 'ObjC.import(\"Foundation\"); function run(argv) { let err = Ref(); let url = $.NSFileManager.defaultManager.URLForDirectoryInDomainAppropriateForURLCreateError($.NSItemReplacementDirectory, $.NSUserDomainMask, $.NSURL.fileURLWithPath(argv[0]), true, err); if (url.isNil()) throw new Error(\"No replacement directory\"); return ObjC.unwrap(url.path); }' \"$(pwd -P)\")
/bin/test -d \"$work\" && /bin/test ! -L \"$work\" || exit 1
/bin/test \"$(/usr/bin/stat -f %u \"$work\")\" = \"$(/usr/bin/id -u)\" || exit 1
/bin/chmod 700 \"$work\"
trap '/bin/rm -rf \"$work\"' EXIT
/usr/bin/head -c \"$LENGTH\" \"$ARCHIVE\" > \"$work/package.tar\"
actual=$(/usr/bin/shasum -a 256 < \"$work/package.tar\")
/bin/test \"${actual%% *}\" = \"$DIGEST\" || exit 1
/bin/mkdir \"$work/tree\"
NEW=\"$work/tree/CONV2.app\"
umask 022
/usr/bin/tar -xf \"$work/package.tar\" -C \"$work/tree\" --no-same-owner --no-same-permissions
valid_bundle \"$NEW\" || exit 1
/usr/bin/codesign --verify --deep --strict --all-architectures \"$NEW\"
if ! valid_bundle \"$SRC\"; then
    valid_bundle \"$BAK\" || exit 1
    /usr/bin/codesign --verify --deep --strict --all-architectures \"$BAK\"
    # Earlier updaters could leave an empty or incomplete live bundle.
    if /bin/test ! -e \"$SRC/Contents\" && /bin/test ! -L \"$SRC/Contents\"; then
        /bin/mv \"$NEW/Contents\" \"$SRC/Contents\"
        valid_bundle \"$SRC\"
        exit
    fi
fi
exchange \"$NEW/Contents\" \"$SRC/Contents\"
if ! valid_bundle \"$SRC\"; then
    # Preserve the old tree if the filesystem refuses rollback.
    trap - EXIT
    exchange \"$NEW/Contents\" \"$SRC/Contents\" || exit 1
    /bin/rm -rf \"$work\"
    exit 1
fi" with administrator privileges
end installUpdate
"#;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MacosBundleIdentity {
    pub bundle_identifier: String,
    pub executable: String,
}

/// Read the identity required to compare live, staged, and recovery bundles.
pub fn macos_app_bundle_identity(path: &Path) -> Option<MacosBundleIdentity> {
    let info = path.join("Contents/Info.plist");
    let metadata = std::fs::symlink_metadata(&info).ok()?;
    if !metadata.is_file() || metadata.file_type().is_symlink() {
        return None;
    }
    let bundle_identifier = read_plist_string(&info, "CFBundleIdentifier")?;
    let executable = read_plist_string(&info, "CFBundleExecutable")?;
    if !safe_bundle_identifier(&bundle_identifier) || !safe_executable_name(&executable) {
        return None;
    }
    Some(MacosBundleIdentity {
        bundle_identifier,
        executable,
    })
}

fn safe_bundle_identifier(value: &str) -> bool {
    !value.is_empty()
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-'))
}

fn safe_executable_name(value: &str) -> bool {
    !value.is_empty()
        && value != "."
        && value != ".."
        && !value.contains('/')
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
}

fn xml_plist_string(contents: &str, key: &str) -> Option<String> {
    let key = format!("<key>{key}</key>");
    let after_key = contents.split_once(&key)?.1;
    let start = after_key.find("<string>")? + "<string>".len();
    let value = &after_key[start..];
    let end = value.find("</string>")?;
    Some(
        value[..end]
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .replace("&quot;", "\"")
            .replace("&apos;", "'"),
    )
}

fn read_plist_string(path: &Path, key: &str) -> Option<String> {
    if let Ok(contents) = std::fs::read_to_string(path)
        && let Some(value) = xml_plist_string(&contents, key)
    {
        return Some(value);
    }
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/usr/libexec/PlistBuddy")
            .arg("-c")
            .arg(format!("Print :{key}"))
            .arg(path)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let value = String::from_utf8(output.stdout).ok()?.trim().to_string();
        if value.is_empty() {
            None
        } else {
            Some(value)
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Require a readable identity, an executable file, and the required
/// resources tree. Symlinked top-level bundle components are not complete.
pub fn macos_app_bundle_complete(path: &Path) -> bool {
    let Some(identity) = macos_app_bundle_identity(path) else {
        return false;
    };
    let Ok(bundle_metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    let Ok(contents_metadata) = std::fs::symlink_metadata(path.join("Contents")) else {
        return false;
    };
    let Ok(resources_metadata) = std::fs::symlink_metadata(path.join("Contents/Resources")) else {
        return false;
    };
    let macos_path = path.join("Contents/MacOS");
    let Ok(macos_metadata) = std::fs::symlink_metadata(&macos_path) else {
        return false;
    };
    let executable = macos_path.join(identity.executable);
    if bundle_metadata.file_type().is_symlink()
        || !bundle_metadata.is_dir()
        || contents_metadata.file_type().is_symlink()
        || !contents_metadata.is_dir()
        || resources_metadata.file_type().is_symlink()
        || !resources_metadata.is_dir()
        || macos_metadata.file_type().is_symlink()
        || !macos_metadata.is_dir()
        || !macos_bundle_executable_complete(&executable)
    {
        return false;
    }
    ["conv2-ffmpeg", "conv2-ffprobe"]
        .iter()
        .all(|name| macos_bundle_executable_complete(&macos_path.join(name)))
}

fn macos_bundle_executable_complete(path: &Path) -> bool {
    let Ok(metadata) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if metadata.file_type().is_symlink() || !metadata.is_file() || metadata.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

#[cfg(target_os = "macos")]
fn is_rosetta_translated() -> bool {
    let mut ret: libc::c_int = 0;
    let mut size: libc::size_t = std::mem::size_of_val(&ret);
    let name = c"sysctl.proc_translated";
    let res = unsafe {
        libc::sysctlbyname(
            name.as_ptr(),
            &mut ret as *mut _ as *mut libc::c_void,
            &mut size,
            std::ptr::null_mut(),
            0,
        )
    };
    res == 0 && ret == 1
}

#[cfg(not(target_os = "macos"))]
fn is_rosetta_translated() -> bool {
    false
}

/// Z02.4: verifies that a Mach-O executable supports the host architecture
/// before swapping into place.
pub fn macos_bundle_executable_supports_host_arch(path: &Path) -> bool {
    macos_executable_supports_runtime_host(path, std::env::consts::ARCH, is_rosetta_translated())
}

pub fn macos_executable_supports_runtime_host(
    path: &Path,
    compile_arch: &str,
    rosetta_translated: bool,
) -> bool {
    let Ok(mut file) = std::fs::File::open(path) else {
        return false;
    };
    use std::io::Read;
    let mut header = [0u8; 4096];
    let Ok(n) = file.read(&mut header) else {
        return false;
    };
    macho_bytes_support_runtime_host(&header[..n], compile_arch, rosetta_translated)
}

pub fn macos_bundle_supports_runtime_host(
    bundle_path: &Path,
    compile_arch: &str,
    rosetta_translated: bool,
) -> bool {
    let Some(identity) = macos_app_bundle_identity(bundle_path) else {
        return false;
    };
    let macos_dir = bundle_path.join("Contents/MacOS");
    let executable = macos_dir.join(&identity.executable);
    if !macos_executable_supports_runtime_host(&executable, compile_arch, rosetta_translated) {
        return false;
    }
    ["conv2-ffmpeg", "conv2-ffprobe"]
        .iter()
        .all(|sidecar| {
            macos_executable_supports_runtime_host(
                &macos_dir.join(sidecar),
                compile_arch,
                rosetta_translated,
            )
        })
}

pub fn macho_bytes_support_host_arch(bytes: &[u8]) -> bool {
    macho_bytes_support_runtime_host(bytes, std::env::consts::ARCH, is_rosetta_translated())
}

pub fn macho_bytes_support_runtime_host(
    bytes: &[u8],
    compile_arch: &str,
    rosetta_translated: bool,
) -> bool {
    match compile_arch {
        "aarch64" => macho_bytes_support_arch(bytes, "aarch64"),
        "x86_64" if rosetta_translated => {
            macho_bytes_support_arch(bytes, "aarch64") || macho_bytes_support_arch(bytes, "x86_64")
        }
        "x86_64" => macho_bytes_support_arch(bytes, "x86_64"),
        _ => false,
    }
}

pub fn macho_bytes_support_arch(bytes: &[u8], target_arch: &str) -> bool {
    const MH_MAGIC_64: [u8; 4] = [0xcf, 0xfa, 0xed, 0xfe];
    const MH_CIGAM_64: [u8; 4] = [0xfe, 0xed, 0xfa, 0xcf];
    const FAT_MAGIC: [u8; 4] = [0xca, 0xfe, 0xba, 0xbe];
    const FAT_CIGAM: [u8; 4] = [0xbe, 0xba, 0xfe, 0xca];
    const FAT_MAGIC_64: [u8; 4] = [0xca, 0xfe, 0xba, 0xbf];
    const FAT_CIGAM_64: [u8; 4] = [0xbf, 0xba, 0xfe, 0xca];

    const CPU_TYPE_X86_64: u32 = 0x01000007;
    const CPU_TYPE_ARM64: u32 = 0x0100000c;

    let expected_cputype = match target_arch {
        "aarch64" | "arm64" => CPU_TYPE_ARM64,
        "x86_64" | "amd64" => CPU_TYPE_X86_64,
        _ => return false,
    };

    if bytes.len() < 8 {
        return false;
    }

    if bytes.starts_with(&MH_MAGIC_64) {
        let cputype = u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        return cputype == expected_cputype;
    }
    if bytes.starts_with(&MH_CIGAM_64) {
        let cputype = u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]]);
        return cputype == expected_cputype;
    }
    if bytes.starts_with(&FAT_MAGIC) || bytes.starts_with(&FAT_CIGAM) {
        let is_be = bytes.starts_with(&FAT_MAGIC);
        let nfat = if is_be {
            u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]])
        } else {
            u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]])
        };
        let count = (nfat as usize).min(64);
        for i in 0..count {
            let Some(offset) = i.checked_mul(20).and_then(|o| o.checked_add(8)) else {
                return false;
            };
            let Some(slice) = bytes.get(offset..offset + 4) else {
                return false;
            };
            let cputype = if is_be {
                u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]])
            } else {
                u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]])
            };
            if cputype == expected_cputype {
                return true;
            }
        }
        return false;
    }
    if bytes.starts_with(&FAT_MAGIC_64) || bytes.starts_with(&FAT_CIGAM_64) {
        let is_be = bytes.starts_with(&FAT_MAGIC_64);
        let nfat = if is_be {
            u32::from_be_bytes([bytes[4], bytes[5], bytes[6], bytes[7]])
        } else {
            u32::from_le_bytes([bytes[4], bytes[5], bytes[6], bytes[7]])
        };
        let count = (nfat as usize).min(64);
        for i in 0..count {
            let Some(offset) = i.checked_mul(32).and_then(|o| o.checked_add(8)) else {
                return false;
            };
            let Some(slice) = bytes.get(offset..offset + 4) else {
                return false;
            };
            let cputype = if is_be {
                u32::from_be_bytes([slice[0], slice[1], slice[2], slice[3]])
            } else {
                u32::from_le_bytes([slice[0], slice[1], slice[2], slice[3]])
            };
            if cputype == expected_cputype {
                return true;
            }
        }
        return false;
    }

    false
}

/// Session variables pkexec, zenity, and polkit agents need after `env_clear`.
/// Never includes `PATH`.
pub const LINUX_PRIVILEGED_ENV_ALLOWLIST: &[&str] = &[
    "HOME",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XAUTHORITY",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_RUNTIME_DIR",
    "XDG_SESSION_TYPE",
    "XDG_CURRENT_DESKTOP",
];

/// App- and install-scoped sibling backup, on the same volume as the live `.app`.
pub fn macos_update_backup_path(extract_path: &Path) -> Option<PathBuf> {
    let parent = extract_path.parent()?;
    let app_name = extract_path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("app")
        .chars()
        .map(|character| {
            if character.is_ascii_alphanumeric() || character == '-' {
                character
            } else {
                '-'
            }
        })
        .collect::<String>();
    let hash = extract_path
        .as_os_str()
        .to_string_lossy()
        .bytes()
        .fold(0xcbf29ce484222325_u64, |hash, byte| {
            (hash ^ u64::from(byte)).wrapping_mul(0x100000001b3)
        });
    Some(parent.join(format!(".{app_name}.conv2-update-backup-{hash:016x}")))
}

/// Serialize all in-process macOS bundle swaps and their recovery steps.
pub fn with_macos_update_install_lock<T>(operation: impl FnOnce() -> T) -> T {
    static INSTALL_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
    let _guard = INSTALL_LOCK
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    operation()
}

/// ShellExecuteW returns a value `<= 32` on failure (Win32).
pub fn shell_execute_launch_ok(result: isize) -> bool {
    result > 32
}

/// True when `rename` failed because source and destination are on different devices.
pub fn is_cross_device(err: &std::io::Error) -> bool {
    match err.raw_os_error() {
        // Unix EXDEV
        Some(18) => true,
        // Windows ERROR_NOT_SAME_DEVICE
        Some(17) if cfg!(windows) => true,
        _ => false,
    }
}

/// Skip the archive's first path component (Tauri `.app.tar.gz` wrapper), then
/// reject `Prefix` / `RootDir` / `ParentDir`. Remaining components must be
/// relative and contained.
pub fn confined_tar_member_relative(entry_path: &Path) -> Result<PathBuf, ConfinedPathError> {
    let mut components = entry_path.components();
    match components.next() {
        Some(Component::Normal(_)) | Some(Component::CurDir) => {}
        Some(Component::Prefix(_))
        | Some(Component::RootDir)
        | Some(Component::ParentDir)
        | None => {
            return Err(ConfinedPathError::Unconfined);
        }
    }

    let mut relative = PathBuf::new();
    for component in components {
        match component {
            Component::Normal(part) => relative.push(part),
            Component::CurDir => {}
            Component::Prefix(_) | Component::RootDir | Component::ParentDir => {
                return Err(ConfinedPathError::Unconfined);
            }
        }
    }
    Ok(relative)
}

/// Create `dest`'s parent directories under `root` without following symlinks.
pub fn create_confined_parent_dirs(root: &Path, dest: &Path) -> std::io::Result<()> {
    let Some(parent) = dest.parent() else {
        return Ok(());
    };
    if !path_is_inside(root, parent) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "parent path is not confined",
        ));
    }
    if parent == root {
        return Ok(());
    }
    let relative = parent.strip_prefix(root).map_err(|_| {
        std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "parent path is not confined",
        )
    })?;
    let mut current = root.to_path_buf();
    for component in relative.components() {
        let std::path::Component::Normal(part) = component else {
            return Err(std::io::Error::new(
                std::io::ErrorKind::InvalidInput,
                "parent path is not confined",
            ));
        };
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "refusing to create updater files through a symlink parent",
                ));
            }
            Ok(meta) if meta.is_dir() => {}
            Ok(_) => {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    "updater extract parent is not a directory",
                ));
            }
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
                std::fs::create_dir(&current)?;
            }
            Err(err) => return Err(err),
        }
    }
    Ok(())
}

/// Lexical containment: `candidate` must be `root` or a descendant without `..`.
pub fn path_is_inside(root: &Path, candidate: &Path) -> bool {
    if candidate == root {
        return true;
    }
    let Ok(rest) = candidate.strip_prefix(root) else {
        return false;
    };
    rest.components()
        .all(|component| matches!(component, Component::Normal(_) | Component::CurDir))
}

/// Symlink targets must be relative and stay inside `root` when resolved from
/// the symlink's parent directory.
pub fn confined_symlink_target(root: &Path, link_parent: &Path, target: &Path) -> bool {
    if target.as_os_str().is_empty() {
        return false;
    }
    if !path_is_inside(root, link_parent) {
        return false;
    }

    let mut resolved = link_parent.to_path_buf();
    for component in target.components() {
        match component {
            Component::Normal(part) => resolved.push(part),
            Component::CurDir => {}
            Component::ParentDir => {
                if resolved == root || !resolved.pop() {
                    return false;
                }
            }
            Component::Prefix(_) | Component::RootDir => return false,
        }
        if !path_is_inside(root, &resolved) {
            return false;
        }
    }
    path_is_inside(root, &resolved)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConfinedPathError {
    Unconfined,
}

impl std::fmt::Display for ConfinedPathError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            ConfinedPathError::Unconfined => {
                write!(f, "updater archive member path is not confined")
            }
        }
    }
}

impl std::error::Error for ConfinedPathError {}

/// Candidate absolute paths for a Linux helper. Never search `PATH`.
pub fn trusted_system_helper_candidates(name: &str) -> [PathBuf; 2] {
    [
        PathBuf::from("/usr/bin").join(name),
        PathBuf::from("/bin").join(name),
    ]
}

pub fn helper_name_is_safe(name: &str) -> bool {
    !name.is_empty()
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

/// Root-owned regular file, not group/world-writable.
pub fn unix_metadata_is_trusted_helper(uid: u32, mode: u32, is_regular_file: bool) -> bool {
    is_regular_file && uid == 0 && (mode & 0o022) == 0
}

/// Trust check for the directory entry at a helper path before following it.
///
/// Regular files must be root-owned and not group/world-writable. Symlink
/// inodes must be root-owned; their mode is ignored because Linux always
/// reports 0777 on symlinks and never uses those bits (`man 7 symlink`).
/// Rejecting 0777 would refuse `/usr/bin/sh` -> `dash` and any distro helper
/// that is an alias.
pub fn unix_directory_entry_is_trusted_helper(uid: u32, mode: u32, is_symlink: bool) -> bool {
    if uid != 0 {
        return false;
    }
    if is_symlink {
        return true;
    }
    (mode & 0o022) == 0
}

#[cfg(unix)]
pub fn unix_helper_is_trusted(path: &Path) -> bool {
    use std::os::unix::fs::MetadataExt;

    let Ok(link_meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    // The directory entry must be root-owned. A user-owned /usr/bin symlink
    // cannot be swapped in. Writable-bit checks apply to regular files only.
    if !unix_directory_entry_is_trusted_helper(
        link_meta.uid(),
        link_meta.mode(),
        link_meta.file_type().is_symlink(),
    ) {
        return false;
    }
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    unix_metadata_is_trusted_helper(meta.uid(), meta.mode(), meta.is_file())
}

#[cfg(unix)]
pub fn resolve_trusted_system_helper(name: &str) -> std::io::Result<PathBuf> {
    if !helper_name_is_safe(name) {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            "invalid helper name",
        ));
    }
    for candidate in trusted_system_helper_candidates(name) {
        if unix_helper_is_trusted(&candidate) {
            return Ok(candidate);
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::NotFound,
        format!("trusted helper {name} not found"),
    ))
}

/// Recursively copy a directory tree onto `dst` (for EXDEV fallback).
pub fn copy_dir_all(src: &Path, dst: &Path) -> std::io::Result<()> {
    std::fs::create_dir_all(dst)?;
    for entry in std::fs::read_dir(src)? {
        let entry = entry?;
        let from = entry.path();
        let to = dst.join(entry.file_name());
        let file_type = entry.file_type()?;
        if file_type.is_dir() {
            copy_dir_all(&from, &to)?;
        } else if file_type.is_symlink() {
            let target = std::fs::read_link(&from)?;
            #[cfg(unix)]
            std::os::unix::fs::symlink(target, &to)?;
            #[cfg(not(unix))]
            {
                let _ = target;
                return Err(std::io::Error::new(
                    std::io::ErrorKind::Unsupported,
                    "symlink copy is not supported on this platform",
                ));
            }
        } else {
            std::fs::copy(&from, &to)?;
        }
    }
    Ok(())
}

/// Move a directory onto an absent `dst`. On EXDEV, copy into a unique sibling
/// staging directory, then rename. Existing staging data is never removed.
pub fn move_dir_replacing(src: &Path, dst: &Path) -> std::io::Result<()> {
    if dst.exists() {
        return Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "updater destination must be absent before replacement",
        ));
    }
    match std::fs::rename(src, dst) {
        Ok(()) => Ok(()),
        Err(err) if is_cross_device(&err) => {
            if let Some(parent) = dst.parent() {
                let staging = tempfile::Builder::new()
                    .prefix(".conv2-update-staging-")
                    .tempdir_in(parent)?;
                copy_dir_all(src, staging.path())?;
                std::fs::rename(staging.path(), dst)?;
                let _ = std::fs::remove_dir_all(src);
                Ok(())
            } else {
                Err(err)
            }
        }
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    #[cfg(unix)]
    fn write_round2_complete_app_bundle(path: &Path) {
        use std::os::unix::fs::PermissionsExt;

        let macos = path.join("Contents/MacOS");
        std::fs::create_dir_all(path.join("Contents/Resources")).unwrap();
        std::fs::create_dir_all(&macos).unwrap();
        std::fs::write(
            path.join("Contents/Info.plist"),
            "<plist><dict><key>CFBundleIdentifier</key><string>run.rosie.conv2</string><key>CFBundleExecutable</key><string>conv2</string></dict></plist>",
        )
        .unwrap();
        for name in ["conv2", "conv2-ffmpeg", "conv2-ffprobe"] {
            let binary = macos.join(name);
            std::fs::write(&binary, b"round2 sidecar fixture").unwrap();
            std::fs::set_permissions(&binary, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn round2_macos_bundle_requires_all_three_executable_sidecars() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let bundle = temp.path().join("CONV2.app");
        write_round2_complete_app_bundle(&bundle);
        assert!(macos_app_bundle_complete(&bundle));

        for name in ["conv2-ffmpeg", "conv2-ffprobe"] {
            let sidecar = bundle.join("Contents/MacOS").join(name);
            std::fs::remove_file(&sidecar).unwrap();
            assert!(
                !macos_app_bundle_complete(&bundle),
                "bundle missing {name} must be incomplete"
            );
            std::fs::write(&sidecar, b"round2 sidecar fixture").unwrap();
            std::fs::set_permissions(&sidecar, std::fs::Permissions::from_mode(0o755)).unwrap();
        }

        let ffprobe = bundle.join("Contents/MacOS/conv2-ffprobe");
        std::fs::set_permissions(&ffprobe, std::fs::Permissions::from_mode(0o644)).unwrap();
        assert!(
            !macos_app_bundle_complete(&bundle),
            "non-executable sidecar must be incomplete"
        );
    }

    #[test]
    fn round2_privileged_validator_checks_all_critical_sidecars() {
        let script = MACOS_PRIVILEGED_INSTALL_SCRIPT;
        assert!(script.contains("for name in \\\"$EXE\\\" conv2-ffmpeg conv2-ffprobe; do"));
        assert!(script.contains("file=\\\"$B/Contents/MacOS/$name\\\""));
        for condition in ["! -L", "-f", "-s", "-x"] {
            assert!(script.contains(&format!("/bin/test {condition} \\\"$file\\\"")));
        }
    }

    #[test]
    fn macos_script_quotes_handler_args_and_restores_backup() {
        assert!(MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("quoted form of"));
        assert!(MACOS_PRIVILEGED_INSTALL_SCRIPT.contains("backupPath"));
        for check in ["shasum -a 256", "codesign --verify --deep --strict", "renamex_np",
                      "Contents/Resources", "Contents/MacOS", "conv2-ffmpeg", "conv2-ffprobe"] {
            assert!(MACOS_PRIVILEGED_INSTALL_SCRIPT.contains(check), "{check}");
        }
        let digest = MACOS_PRIVILEGED_INSTALL_SCRIPT.find("shasum -a 256").unwrap();
        let extract = MACOS_PRIVILEGED_INSTALL_SCRIPT.find("/usr/bin/tar -xf").unwrap();
        let swap = MACOS_PRIVILEGED_INSTALL_SCRIPT.find("exchange \\\"$NEW/Contents").unwrap();
        assert!(digest < extract && extract < swap);
        let malicious = "/Applications/Don't '; touch /tmp/pwned; '.app";
        assert!(!MACOS_PRIVILEGED_INSTALL_SCRIPT.contains(malicious));
    }

    #[test]
    fn backup_path_is_scoped_to_the_app_and_installation() {
        let first_app = Path::new("/Applications/CONV2.app");
        let other_app = Path::new("/Applications/Helper.app");
        let second_install = Path::new("/Volumes/Applications/CONV2.app");
        let first_backup = macos_update_backup_path(first_app).unwrap();

        assert_eq!(first_backup.parent(), first_app.parent());
        assert_ne!(first_backup, macos_update_backup_path(other_app).unwrap());
        assert_ne!(
            first_backup,
            macos_update_backup_path(second_install).unwrap()
        );
        assert!(first_backup
            .file_name()
            .unwrap()
            .to_string_lossy()
            .contains("CONV2"));
    }

    struct TestDirectory(PathBuf);

    fn super_test_id() -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("{}-{nanos}", std::process::id())
    }

    impl TestDirectory {
        fn new() -> Self {
            let path = std::env::temp_dir()
                .join(format!("tauri-updater-install-safety-{}", super_test_id()));
            std::fs::create_dir(&path).expect("create isolated updater directory");
            Self(path)
        }
    }

    impl Drop for TestDirectory {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn write_test_bundle(path: &Path, bundle_id: &str, executable: &str) {
        let contents = path.join("Contents");
        let macos = contents.join("MacOS");
        std::fs::create_dir_all(&macos).expect("create bundle executable directory");
        std::fs::create_dir_all(contents.join("Resources")).expect("create bundle resources");
        std::fs::write(
            contents.join("Info.plist"),
            format!(
                "<plist><dict><key>CFBundleIdentifier</key><string>{bundle_id}</string><key>CFBundleExecutable</key><string>{executable}</string></dict></plist>"
            ),
        )
        .expect("write bundle identity");
        let executable_path = macos.join(executable);
        std::fs::write(&executable_path, b"test executable").expect("write bundle executable");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&executable_path, std::fs::Permissions::from_mode(0o755))
                .expect("mark bundle executable");
        }
        for name in ["conv2-ffmpeg", "conv2-ffprobe"] {
            let sidecar = macos.join(name);
            std::fs::write(&sidecar, b"test sidecar").expect("write required bundle sidecar");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(&sidecar, std::fs::Permissions::from_mode(0o755))
                    .expect("mark required bundle sidecar executable");
            }
        }
    }

    #[test]
    fn complete_bundle_requires_identity_executable_and_resources() {
        let directory = TestDirectory::new();
        let complete = directory.0.join("CONV2.app");
        write_test_bundle(&complete, "run.rosie.conv2", "CONV2");
        assert!(macos_app_bundle_complete(&complete));
        assert_eq!(
            macos_app_bundle_identity(&complete),
            Some(MacosBundleIdentity {
                bundle_identifier: "run.rosie.conv2".into(),
                executable: "CONV2".into(),
            })
        );

        let partial = directory.0.join("Partial.app");
        std::fs::create_dir_all(partial.join("Contents")).expect("create partial Contents");
        assert!(!macos_app_bundle_complete(&partial));

        let missing_executable = directory.0.join("MissingExecutable.app");
        write_test_bundle(&missing_executable, "run.rosie.conv2", "CONV2");
        std::fs::remove_file(missing_executable.join("Contents/MacOS/CONV2"))
            .expect("remove expected executable");
        assert!(!macos_app_bundle_complete(&missing_executable));

        let empty_executable = directory.0.join("EmptyExecutable.app");
        write_test_bundle(&empty_executable, "run.rosie.conv2", "CONV2");
        std::fs::write(empty_executable.join("Contents/MacOS/CONV2"), b"")
            .expect("truncate expected executable");
        assert!(!macos_app_bundle_complete(&empty_executable));

        #[cfg(unix)]
        {
            let symlinked_macos = directory.0.join("SymlinkedMacos.app");
            write_test_bundle(&symlinked_macos, "run.rosie.conv2", "CONV2");
            let external_macos = directory.0.join("external-macos");
            std::fs::create_dir(&external_macos).expect("create external MacOS directory");
            std::fs::copy(
                symlinked_macos.join("Contents/MacOS/CONV2"),
                external_macos.join("CONV2"),
            )
            .expect("copy external executable");
            std::fs::remove_dir_all(symlinked_macos.join("Contents/MacOS"))
                .expect("remove original MacOS directory");
            std::os::unix::fs::symlink(&external_macos, symlinked_macos.join("Contents/MacOS"))
                .expect("replace MacOS directory with symlink");
            assert!(!macos_app_bundle_complete(&symlinked_macos));
        }

        let different_identity = directory.0.join("Other.app");
        write_test_bundle(&different_identity, "run.example.other", "Other");
        assert_ne!(
            macos_app_bundle_identity(&complete),
            macos_app_bundle_identity(&different_identity)
        );
    }

    #[test]
    fn install_lock_serializes_bundle_replacement_work() {
        let active = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let maximum = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let first_active = std::sync::Arc::clone(&active);
        let first_maximum = std::sync::Arc::clone(&maximum);
        let first = std::thread::spawn(move || {
            with_macos_update_install_lock(|| {
                let now = first_active.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                first_maximum.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(30));
                first_active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            });
        });
        let second_active = std::sync::Arc::clone(&active);
        let second_maximum = std::sync::Arc::clone(&maximum);
        let second = std::thread::spawn(move || {
            with_macos_update_install_lock(|| {
                let now = second_active.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
                second_maximum.fetch_max(now, std::sync::atomic::Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(30));
                second_active.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            });
        });
        first.join().expect("first install operation completes");
        second.join().expect("second install operation completes");
        assert_eq!(maximum.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[test]
    fn shell_execute_rejects_win32_error_codes() {
        assert!(!shell_execute_launch_ok(0));
        assert!(!shell_execute_launch_ok(2));
        assert!(!shell_execute_launch_ok(32));
        assert!(shell_execute_launch_ok(33));
        assert!(shell_execute_launch_ok(42));
    }

    #[test]
    fn tar_paths_reject_parent_root_and_prefix() {
        assert_eq!(
            confined_tar_member_relative(Path::new("Zinnia.app/Contents/MacOS/zinnia")).unwrap(),
            PathBuf::from("Contents/MacOS/zinnia")
        );
        assert!(confined_tar_member_relative(Path::new("Zinnia.app"))
            .unwrap()
            .as_os_str()
            .is_empty());
        assert!(confined_tar_member_relative(Path::new("Zinnia.app/../etc/passwd")).is_err());
        assert!(confined_tar_member_relative(Path::new("/etc/passwd")).is_err());
        assert!(confined_tar_member_relative(Path::new("Zinnia.app/Contents/../../etc")).is_err());
        assert!(confined_tar_member_relative(Path::new("..")).is_err());
    }

    #[test]
    fn symlink_targets_must_stay_inside_extract_root() {
        let root = Path::new("/tmp/extract");
        let parent = Path::new("/tmp/extract/Contents/MacOS");
        assert!(confined_symlink_target(
            root,
            parent,
            Path::new("../Resources/icon.icns")
        ));
        assert!(!confined_symlink_target(
            root,
            parent,
            Path::new("/etc/passwd")
        ));
        assert!(!confined_symlink_target(
            root,
            parent,
            Path::new("../../../../etc/passwd")
        ));
        assert!(!confined_symlink_target(root, parent, Path::new("")));
    }

    #[test]
    fn trusted_helpers_never_search_path() {
        let old = std::env::var("PATH").ok();
        // SAFETY: this test is the only code in the test binary that changes PATH, and it restores it below.
        unsafe { std::env::set_var("PATH", "/tmp/hostile-updater-path:/opt/evil/bin") };
        let candidates = trusted_system_helper_candidates("pkexec");
        assert_eq!(candidates[0], PathBuf::from("/usr/bin/pkexec"));
        assert_eq!(candidates[1], PathBuf::from("/bin/pkexec"));
        assert!(helper_name_is_safe("dpkg"));
        assert!(helper_name_is_safe("rpm"));
        assert!(helper_name_is_safe("sudo"));
        assert!(!helper_name_is_safe("../usr/bin/pkexec"));
        assert!(!helper_name_is_safe("/usr/bin/pkexec"));
        assert!(!helper_name_is_safe("pkexec/../../bin/sh"));
        #[cfg(unix)]
        {
            let resolved = resolve_trusted_system_helper("sh").expect("sh should exist");
            assert!(
                resolved == PathBuf::from("/bin/sh") || resolved == PathBuf::from("/usr/bin/sh"),
                "hostile PATH must not change trusted helper resolution, got {resolved:?}"
            );
        }
        // SAFETY: restores the PATH value saved above.
        match old {
            Some(value) => unsafe { std::env::set_var("PATH", value) },
            None => unsafe { std::env::remove_var("PATH") },
        }
    }

    #[test]
    fn linux_privileged_env_keep_session_display_and_dbus() {
        assert!(LINUX_PRIVILEGED_ENV_ALLOWLIST.contains(&"DISPLAY"));
        assert!(LINUX_PRIVILEGED_ENV_ALLOWLIST.contains(&"WAYLAND_DISPLAY"));
        assert!(LINUX_PRIVILEGED_ENV_ALLOWLIST.contains(&"DBUS_SESSION_BUS_ADDRESS"));
        assert!(LINUX_PRIVILEGED_ENV_ALLOWLIST.contains(&"XDG_RUNTIME_DIR"));
        assert!(!LINUX_PRIVILEGED_ENV_ALLOWLIST.contains(&"PATH"));
    }

    #[cfg(unix)]
    #[test]
    fn confined_parent_dirs_refuse_symlink_parents() {
        let root = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let link = root.path().join("link");
        std::os::unix::fs::symlink(outside.path(), &link).unwrap();
        let dest = link.join("evil");
        let err = create_confined_parent_dirs(root.path(), &dest).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    }

    #[test]
    fn helper_mode_rejects_group_or_world_writable_and_non_root() {
        assert!(unix_metadata_is_trusted_helper(0, 0o755, true));
        assert!(unix_metadata_is_trusted_helper(0, 0o750, true));
        assert!(!unix_metadata_is_trusted_helper(0, 0o775, true));
        assert!(!unix_metadata_is_trusted_helper(0, 0o757, true));
        assert!(!unix_metadata_is_trusted_helper(501, 0o755, true));
        assert!(!unix_metadata_is_trusted_helper(0, 0o755, false));
        // Linux symlink inodes are always 0777; a root-owned link must still
        // be a valid helper directory entry.
        assert!(unix_directory_entry_is_trusted_helper(0, 0o777, true));
        assert!(unix_directory_entry_is_trusted_helper(0, 0o755, true));
        assert!(!unix_directory_entry_is_trusted_helper(501, 0o777, true));
        assert!(!unix_directory_entry_is_trusted_helper(0, 0o777, false));
        assert!(!unix_directory_entry_is_trusted_helper(0, 0o775, false));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_sh_from_system_roots_without_elevation() {
        let resolved =
            resolve_trusted_system_helper("sh").expect("sh should exist as a root helper");
        assert!(
            resolved == PathBuf::from("/bin/sh") || resolved == PathBuf::from("/usr/bin/sh"),
            "unexpected sh path {resolved:?}"
        );
        assert!(unix_helper_is_trusted(&resolved));
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let directory = tempfile::tempdir().unwrap();
        let hostile = directory.path().join("pkexec");
        std::fs::write(&hostile, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&hostile, std::fs::Permissions::from_mode(0o777)).unwrap();
        assert!(!unix_helper_is_trusted(&hostile));
        let link = directory.path().join("sh-link");
        std::os::unix::fs::symlink(&resolved, &link).unwrap();
        let root_owned = std::fs::symlink_metadata(&link).unwrap().uid() == 0;
        assert_eq!(unix_helper_is_trusted(&link), root_owned);
        assert!(resolve_trusted_system_helper("definitely-not-a-zinnia-helper").is_err());
    }
}
