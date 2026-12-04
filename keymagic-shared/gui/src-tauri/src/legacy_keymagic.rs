//! The old KeyMagic (1.x) on macOS and Linux: find it, and remove it if the
//! person agrees. (On Windows the KeyMagic 3 installer offers to uninstall
//! KeyMagic 2 instead.)
//!
//! Old keyboards in ~/.keymagic are never touched.

use serde::Serialize;
use std::path::{Path, PathBuf};
use std::process::Command;

#[derive(Debug, Serialize)]
pub struct LegacyKeyMagic {
    /// The old version's number, if it can be read.
    pub version: Option<String>,
    /// Where it's installed.
    pub paths: Vec<String>,
    /// Removing it asks for an administrator password.
    pub needs_password: bool,
    /// Linux: the packages that removing it uninstalls.
    pub packages: Vec<String>,
    /// Set when KeyMagic can't remove it, explaining how to remove it by hand.
    pub manual: Option<String>,
}

/// Find the old KeyMagic, if it's installed.
#[tauri::command]
pub fn find_legacy_keymagic() -> Option<LegacyKeyMagic> {
    imp::find()
}

/// Remove the old KeyMagic. Returns false if the person cancelled the
/// password prompt.
#[tauri::command]
pub async fn remove_legacy_keymagic() -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(imp::remove)
        .await
        .map_err(|e| e.to_string())?
}

fn command_output(program: &str, args: &[&str]) -> Option<String> {
    let output = Command::new(program).args(args).output().ok()?;
    output
        .status
        .success()
        .then(|| String::from_utf8_lossy(&output.stdout).trim().to_string())
}

#[cfg(target_os = "macos")]
mod imp {
    use super::*;

    /// Bundle ID of the old KeyMagic input method.
    const LEGACY_BUNDLE_ID: &str = "org.keymagic.inputmethod.KeyMagic";

    fn plist_value(bundle: &Path, key: &str) -> Option<String> {
        let plist = bundle.join("Contents").join("Info.plist");
        command_output(
            "/usr/libexec/PlistBuddy",
            &["-c", &format!("Print :{key}"), plist.to_str()?],
        )
    }

    /// Copies of the old input method, for all users or the current user.
    /// Only bundles with the old bundle ID count, so nothing else named
    /// KeyMagic.app is touched.
    fn installs() -> Vec<PathBuf> {
        let home = std::env::var("HOME").unwrap_or_else(|_| "/".to_string());
        [
            PathBuf::from("/Library/Input Methods/KeyMagic.app"),
            PathBuf::from(home).join("Library/Input Methods/KeyMagic.app"),
        ]
        .into_iter()
        .filter(|path| plist_value(path, "CFBundleIdentifier").as_deref() == Some(LEGACY_BUNDLE_ID))
        .collect()
    }

    pub fn find() -> Option<LegacyKeyMagic> {
        let paths = installs();
        let first = paths.first()?;
        // KeyMagic 1.5.6 only sets CFBundleVersion.
        let version = plist_value(first, "CFBundleShortVersionString")
            .or_else(|| plist_value(first, "CFBundleVersion"));
        Some(LegacyKeyMagic {
            version,
            needs_password: paths.iter().any(|p| p.starts_with("/Library")),
            paths: paths.iter().map(|p| p.display().to_string()).collect(),
            packages: vec![],
            manual: None,
        })
    }

    pub fn remove() -> Result<bool, String> {
        let paths = installs();
        if paths.is_empty() {
            return Ok(true);
        }

        // Quit the old input method if it's running. It's going away, so apps
        // using it switch to another input source.
        let _ = Command::new("osascript")
            .args([
                "-e",
                &format!("if application id \"{id}\" is running then tell application id \"{id}\" to quit", id = LEGACY_BUNDLE_ID),
            ])
            .output();

        let (system, user): (Vec<_>, Vec<_>) =
            paths.into_iter().partition(|p| p.starts_with("/Library"));
        for path in user {
            std::fs::remove_dir_all(&path)
                .map_err(|e| format!("Couldn't remove {}: {e}", path.display()))?;
        }
        if system.is_empty() {
            return Ok(true);
        }

        // The copy in /Library needs an administrator; macOS asks for a password.
        let quoted: Vec<String> = system
            .iter()
            .map(|p| format!("quoted form of \"{}\"", p.display()))
            .collect();
        let script = format!(
            "do shell script \"/bin/rm -rf \" & {} with administrator privileges \
             with prompt \"KeyMagic wants to remove the old KeyMagic input method.\"",
            quoted.join(" & \" \" & ")
        );
        let output = Command::new("osascript")
            .args(["-e", &script])
            .output()
            .map_err(|e| e.to_string())?;
        if output.status.success() {
            return Ok(true);
        }
        let error = String::from_utf8_lossy(&output.stderr);
        // -128: the password prompt was cancelled.
        if error.contains("-128") {
            return Ok(false);
        }
        Err(format!(
            "Couldn't remove the old KeyMagic: {}",
            error.trim()
        ))
    }
}

#[cfg(target_os = "linux")]
mod imp {
    use super::*;

    /// The old engine's IBus component name. KeyMagic 3's is ...KeyMagic3.
    const COMPONENT_NAME: &str = "<name>org.freedesktop.IBus.KeyMagic</name>";
    const COMPONENT_DIRS: [&str; 2] = [
        "/usr/share/ibus/component",
        "/usr/local/share/ibus/component",
    ];
    /// The old engine's name in input source lists.
    const ENGINE_NAME: &str = "keymagic";

    #[derive(Clone, Copy, PartialEq)]
    enum Manager {
        Dpkg,
        Rpm,
    }

    /// IBus component files of the old engine.
    fn components() -> Vec<PathBuf> {
        COMPONENT_DIRS
            .iter()
            .filter_map(|dir| std::fs::read_dir(dir).ok())
            .flatten()
            .flatten()
            .map(|entry| entry.path())
            .filter(|path| path.extension().is_some_and(|ext| ext == "xml"))
            .filter(|path| {
                std::fs::read_to_string(path).is_ok_and(|text| text.contains(COMPONENT_NAME))
            })
            .collect()
    }

    /// The package that installed a file, if a package manager knows it.
    fn owner(path: &Path) -> Option<(Manager, String)> {
        let path = path.to_str()?;
        // "ibus-keymagic:arm64: /usr/share/ibus/component/keymagic.xml"
        if let Some(out) = command_output("dpkg-query", &["-S", path]) {
            let package = out.split(": ").next()?.split(',').next()?.trim();
            let package = package.split(':').next()?.to_string();
            return Some((Manager::Dpkg, package));
        }
        command_output("rpm", &["-qf", "--qf", "%{NAME}", path]).map(|name| (Manager::Rpm, name))
    }

    /// Installed packages: the engine plus its keyboard packages
    /// (ibus-keymagic-pyidaungsu and so on), which depend on it.
    fn packages(manager: Manager, main: &str) -> Vec<String> {
        let mut names = vec![main.to_string()];
        let listed = match manager {
            Manager::Dpkg => command_output(
                "dpkg-query",
                &[
                    "-W",
                    "-f",
                    "${Package} ${db:Status-Abbrev}\\n",
                    &format!("{main}-*"),
                ],
            )
            .map(|out| {
                out.lines()
                    .filter(|line| line.ends_with("ii") || line.contains(" ii"))
                    .filter_map(|line| line.split_whitespace().next().map(String::from))
                    .collect::<Vec<_>>()
            }),
            Manager::Rpm => {
                command_output("rpm", &["-qa", "--qf", "%{NAME}\\n", &format!("{main}-*")])
                    .map(|out| out.lines().map(String::from).collect())
            }
        };
        for name in listed.unwrap_or_default() {
            if !name.is_empty() && !names.contains(&name) {
                names.push(name);
            }
        }
        names
    }

    fn version(manager: Manager, package: &str) -> Option<String> {
        match manager {
            // "1.4-1~exp1" -> "1.4": drop the epoch and the packaging revision.
            Manager::Dpkg => command_output("dpkg-query", &["-W", "-f", "${Version}", package])
                .map(|v| {
                    let v = v.split_once(':').map_or(v.as_str(), |(_, rest)| rest);
                    v.rsplit_once('-')
                        .map_or(v, |(upstream, _)| upstream)
                        .to_string()
                }),
            Manager::Rpm => command_output("rpm", &["-q", "--qf", "%{VERSION}", package]),
        }
        .filter(|v| !v.is_empty())
    }

    /// The engine program a component file runs.
    fn engine_program(component: &Path) -> Option<String> {
        let text = std::fs::read_to_string(component).ok()?;
        let start = text.find("<exec>")? + "<exec>".len();
        let end = start + text[start..].find("</exec>")?;
        text[start..end].split_whitespace().next().map(String::from)
    }

    pub fn find() -> Option<LegacyKeyMagic> {
        let components = components();
        let first = components.first()?;
        let mut paths: Vec<String> = components.iter().map(|p| p.display().to_string()).collect();

        if let Some((manager, package)) = owner(first) {
            return Some(LegacyKeyMagic {
                version: version(manager, &package),
                paths,
                needs_password: true,
                packages: packages(manager, &package),
                manual: None,
            });
        }

        // Built from source: no package manager can remove it safely.
        if let Some(program) = engine_program(first) {
            paths.push(program);
        }
        let manual = format!(
            "It was installed from source, so KeyMagic can't remove it. Run \"sudo make uninstall\" in its source folder, or delete these files: {}",
            paths.join(", ")
        );
        Some(LegacyKeyMagic {
            version: None,
            paths,
            needs_password: true,
            packages: vec![],
            manual: Some(manual),
        })
    }

    pub fn remove() -> Result<bool, String> {
        let Some(first) = components().into_iter().next() else {
            return Ok(true);
        };
        let Some((manager, package)) = owner(&first) else {
            return Err(
                "The old KeyMagic was installed from source, so KeyMagic can't remove it.".into(),
            );
        };
        let packages = packages(manager, &package);

        let (program, mut args): (&str, Vec<&str>) = match manager {
            Manager::Dpkg => ("apt-get", vec!["remove", "-y"]),
            Manager::Rpm if command_output("which", &["dnf"]).is_some() => {
                ("dnf", vec!["remove", "-y"])
            }
            Manager::Rpm if command_output("which", &["zypper"]).is_some() => {
                ("zypper", vec!["--non-interactive", "remove"])
            }
            Manager::Rpm => ("rpm", vec!["-e"]),
        };
        args.extend(packages.iter().map(String::as_str));

        // pkexec shows the system's password prompt.
        let output = Command::new("pkexec")
            .arg(program)
            .args(&args)
            .output()
            .map_err(|e| format!("Couldn't ask for permission to remove the old KeyMagic: {e}"))?;
        match output.status.code() {
            Some(0) => {}
            // 126: the password prompt was dismissed.
            Some(126) => return Ok(false),
            // 127: not authorized, or no password prompt could be shown.
            Some(127) => {
                return Err(format!(
                    "KeyMagic couldn't get permission to remove it. To remove it yourself, run this in a terminal: sudo {program} {}",
                    args.join(" ")
                ))
            }
            _ => {
                let error = String::from_utf8_lossy(&output.stderr);
                return Err(format!("Couldn't remove the old KeyMagic: {}", error.trim()));
            }
        }

        remove_input_source();
        Ok(true)
    }

    /// Take the old engine out of GNOME's input sources, if it's listed.
    fn remove_input_source() {
        const SCHEMA: &str = "org.gnome.desktop.input-sources";
        let Some(current) = command_output("gsettings", &["get", SCHEMA, "sources"]) else {
            return;
        };
        if let Some(updated) = super::without_engine(&current, ENGINE_NAME) {
            let _ = Command::new("gsettings")
                .args(["set", SCHEMA, "sources", &updated])
                .output();
        }
    }
}

#[cfg(not(any(target_os = "macos", target_os = "linux")))]
mod imp {
    use super::*;

    pub fn find() -> Option<LegacyKeyMagic> {
        None
    }

    pub fn remove() -> Result<bool, String> {
        Ok(true)
    }
}

/// The gsettings list without ('ibus', engine), or None if it isn't there.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn without_engine(list: &str, engine: &str) -> Option<String> {
    let target = format!("('ibus', '{engine}')");
    let inner = list.trim().strip_prefix('[')?.strip_suffix(']')?;
    let items: Vec<&str> = inner.split("), ").map(str::trim).collect();
    let normalized = |item: &str| {
        let item = item.trim();
        if item.ends_with(')') {
            item.to_string()
        } else {
            format!("{item})")
        }
    };
    let kept: Vec<String> = items
        .iter()
        .map(|i| normalized(i))
        .filter(|i| *i != target)
        .collect();
    (kept.len() != items.len()).then(|| format!("[{}]", kept.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::without_engine;

    #[test]
    fn removes_only_the_old_engine() {
        assert_eq!(
            without_engine(
                "[('xkb', 'us'), ('ibus', 'keymagic'), ('ibus', 'keymagic3')]",
                "keymagic"
            )
            .as_deref(),
            Some("[('xkb', 'us'), ('ibus', 'keymagic3')]")
        );
        assert_eq!(
            without_engine("[('ibus', 'keymagic')]", "keymagic").as_deref(),
            Some("[]")
        );
        assert_eq!(
            without_engine("[('xkb', 'us'), ('ibus', 'keymagic3')]", "keymagic"),
            None
        );
    }
}
