//! Resolve the system Node.js runtime for the bundled CLI script.

use std::ffi::OsStr;
use std::path::{Path, PathBuf};

const NODE_PROGRAM: &str = if cfg!(windows) { "node.exe" } else { "node" };

pub(super) fn required_major() -> &'static str {
    include_str!("../../../cli-ts/.node-version").trim()
}

/// Do not let process spawning or a shell prepend the current directory.
/// In particular, no file in a user-selected vault can shadow the system Node.
pub(super) fn find_node(path: Option<&OsStr>) -> Result<PathBuf, String> {
    path.into_iter()
        .flat_map(std::env::split_paths)
        .filter(|directory| directory.is_absolute())
        .map(|directory| directory.join(NODE_PROGRAM))
        .find(|candidate| candidate.is_file())
        .ok_or_else(|| {
            format!(
                "Node.js was not found in PATH. Install Node.js {}.x, add it to PATH, and restart the app.",
                required_major()
            )
        })
}

pub(super) fn require_supported_version(executable: &Path, reported: &str) -> Result<(), String> {
    let reported = reported.trim();
    let mut parts = reported.strip_prefix('v').unwrap_or("").split('.');
    let decimal = |part: &str| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit());
    let supported = parts.next() == Some(required_major())
        && parts.next().is_some_and(decimal)
        && parts.next().is_some_and(decimal)
        && parts.next().is_none();
    if supported {
        Ok(())
    } else {
        Err(format!(
            "Expected Node.js {}.x at '{}', but --version reported {:?}. Put a supported Node.js first in PATH and restart the app.",
            required_major(),
            executable.display(),
            reported
        ))
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::*;

    struct TempDir(PathBuf);

    impl TempDir {
        fn new() -> Self {
            static NEXT: AtomicUsize = AtomicUsize::new(0);
            let path = std::env::temp_dir().join(format!(
                "obsidian-node-runtime-{}-{}",
                std::process::id(),
                NEXT.fetch_add(1, Ordering::Relaxed)
            ));
            fs::create_dir(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn path_lookup_returns_first_node_in_an_absolute_directory() {
        let root = TempDir::new();
        let not_a_file = root.0.join("node directory");
        let first = root.0.join("Node 中文 with spaces");
        let second = root.0.join("later Node");
        fs::create_dir_all(not_a_file.join(NODE_PROGRAM)).unwrap();
        fs::create_dir(&first).unwrap();
        fs::create_dir(&second).unwrap();
        fs::write(first.join(NODE_PROGRAM), []).unwrap();
        fs::write(second.join(NODE_PROGRAM), []).unwrap();

        let path =
            std::env::join_paths([Path::new(""), Path::new("."), &not_a_file, &first, &second])
                .unwrap();
        assert_eq!(find_node(Some(&path)), Ok(first.join(NODE_PROGRAM)));
    }

    #[test]
    fn path_lookup_never_falls_back_to_the_current_directory_and_explains_recovery() {
        let only_relative = std::env::join_paths(["", ".", "scripts"]).unwrap();
        for path in [None, Some(only_relative.as_os_str())] {
            let error = find_node(path).unwrap_err();
            assert!(error.contains("PATH"), "{error}");
            assert!(error.contains("24.x"), "{error}");
            assert!(error.contains("restart"), "{error}");
        }
    }

    #[test]
    fn accepts_supported_stable_release_and_preserves_path_and_actual_version_in_errors() {
        let executable = Path::new("Node 中文 with spaces").join(NODE_PROGRAM);
        assert_eq!(
            require_supported_version(&executable, "v24.20.0\r\n"),
            Ok(())
        );
        for version in ["v22.9.0", "v25.0.0", "v24.0.0-rc.1", "v24.0", "not node"] {
            let error = require_supported_version(&executable, version).unwrap_err();
            assert!(error.contains(version), "{error}");
            assert!(error.contains("24.x"), "{error}");
            assert!(error.contains(&*executable.to_string_lossy()), "{error}");
        }
    }
}
