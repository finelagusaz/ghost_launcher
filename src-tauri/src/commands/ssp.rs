use std::path::{Component, Path};
use std::process::Command;

use crate::commands::error::CommandError;
use crate::local_path::is_local_drive_path;

/// SSP へ渡すゴースト指定引数（`/g`）を、webview から受け取った値を検証してから構築する。
/// SSP 内ゴースト（source == "ssp"）はディレクトリ名のみ、外部ゴーストはフルパス。
///
/// `/g` はフルパスも受けるため、乗っ取られた webview が UNC を渡すとリモートのゴースト
/// （SHIORI DLL）を読ませられる。これを防ぐため、ファイルシステムに触れる前に字句で絞る。
/// - ディレクトリ名は単一の名前に限る（`Path::join` は絶対パスを渡すと丸ごと置き換えるので、
///   外部ゴーストでも必要）
/// - 外部ゴーストの追加フォルダはローカルのドライブ文字で始まる絶対パスに限る（`local_path`）
fn build_ghost_arg(ghost_source: &str, ghost_directory_name: &str) -> Result<String, CommandError> {
    if !is_single_name(ghost_directory_name) {
        return Err(CommandError::GhostDirectoryNameInvalid {
            name: ghost_directory_name.to_string(),
        });
    }
    if ghost_source == "ssp" {
        return Ok(ghost_directory_name.to_string());
    }
    let source = Path::new(ghost_source);
    if !is_local_drive_path(source) {
        return Err(CommandError::GhostSourceNotLocal {
            path: ghost_source.to_string(),
        });
    }
    Ok(source
        .join(ghost_directory_name)
        .to_string_lossy()
        .into_owned())
}

/// 区切り文字・`.`・`..`・プレフィックスを含まない、単一のフォルダ名か。
/// `components()` は末尾の区切りや途中の `.` を畳むため、成分が入力全体と一致することまで確かめる
/// （`foo\`・`foo/.` も 1 成分に見える）。
fn is_single_name(name: &str) -> bool {
    let mut components = Path::new(name).components();
    matches!(
        (components.next(), components.next()),
        (Some(Component::Normal(only)), None) if only == name
    ) && !name.contains(['/', '\\'])
}

/// SSP フォルダのパスを検証する（ssp.exe の存在確認）
#[tauri::command]
pub fn validate_ssp_path(ssp_path: String) -> Result<(), CommandError> {
    ensure_local_ssp_path(&ssp_path)?;
    let ssp_exe = Path::new(&ssp_path).join("ssp.exe");
    if !ssp_exe.exists() {
        return Err(CommandError::SspExeNotFound {
            path: ssp_exe.display().to_string(),
        });
    }
    Ok(())
}

/// SSP.exe を指定したゴーストで起動する
#[tauri::command]
pub fn launch_ghost(
    ssp_path: String,
    ghost_directory_name: String,
    ghost_source: String,
) -> Result<(), CommandError> {
    ensure_local_ssp_path(&ssp_path)?;
    // 検証はファイルシステムに触れる（ssp.exe の存在確認）前に済ませる
    let ghost_arg = build_ghost_arg(&ghost_source, &ghost_directory_name)?;
    let ssp_exe = Path::new(&ssp_path).join("ssp.exe");

    if !ssp_exe.exists() {
        return Err(CommandError::SspExeNotFound {
            path: ssp_exe.display().to_string(),
        });
    }

    Command::new(&ssp_exe)
        .arg("/g")
        .arg(&ghost_arg)
        .current_dir(&ssp_path)
        .spawn()
        .map_err(|e| CommandError::SspLaunchFailed {
            detail: e.to_string(),
        })?;

    Ok(())
}

/// webview から受け取った SSP フォルダを、ローカルのドライブ文字で始まる絶対パスに限る。
///
/// 乗っ取られた webview が `\\attacker\share` を渡すと、リモート共有上の `ssp.exe` を
/// 起動できてしまう。UNC は `exists()` の時点で SMB 接続も起こすため、ファイルシステムに
/// 触れる前に弾く（判定の中身は `local_path` が単一権威）。
fn ensure_local_ssp_path(ssp_path: &str) -> Result<(), CommandError> {
    if is_local_drive_path(Path::new(ssp_path)) {
        Ok(())
    } else {
        Err(CommandError::SspPathNotLocal {
            path: ssp_path.to_string(),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::{
        CommandError, build_ghost_arg, ensure_local_ssp_path, launch_ghost, validate_ssp_path,
    };

    #[test]
    fn ローカルでないsspフォルダは渡したパスを載せた種別で拒否する() {
        let path = "\\\\attacker.invalid\\share";
        assert_eq!(
            ensure_local_ssp_path(path),
            Err(CommandError::SspPathNotLocal {
                path: path.to_string()
            })
        );
    }

    #[test]
    #[cfg(windows)]
    fn ドライブ文字で始まる絶対パスのsspフォルダは通す() {
        for path in ["C:\\SSP", "Z:\\Apps\\SSP", "c:/ssp", "\\\\?\\C:\\SSP"] {
            assert_eq!(ensure_local_ssp_path(path), Ok(()), "{path}");
        }
    }

    /// UNC への `exists()` 自体が SMB 接続を起こすため、存在確認より前に拒否する。
    /// 存在確認が先に走れば `SspExeNotFound` が返り、この試験は落ちる。
    #[test]
    fn validate_ssp_path_はunc形式を存在確認より前に拒否する() {
        let result = validate_ssp_path("\\\\attacker.invalid\\share".to_string());
        assert!(
            matches!(result, Err(CommandError::SspPathNotLocal { .. })),
            "{result:?}"
        );
    }

    #[test]
    fn launch_ghost_はunc形式を存在確認より前に拒否する() {
        let result = launch_ghost(
            "\\\\attacker.invalid\\share".to_string(),
            "my_ghost".to_string(),
            "ssp".to_string(),
        );
        assert!(
            matches!(result, Err(CommandError::SspPathNotLocal { .. })),
            "{result:?}"
        );
    }

    #[test]
    fn ssp内ゴーストはディレクトリ名のみを渡す() {
        assert_eq!(
            build_ghost_arg("ssp", "my_ghost"),
            Ok("my_ghost".to_string())
        );
    }

    #[test]
    #[cfg(windows)]
    fn 外部ゴーストはsourceと結合したフルパスを渡す() {
        assert_eq!(
            build_ghost_arg("C:\\Ghosts\\Extra", "my_ghost"),
            Ok("C:\\Ghosts\\Extra\\my_ghost".to_string())
        );
    }

    #[test]
    fn ディレクトリ名は日本語や記号を含む単一の名前なら通す() {
        for name in ["さくら", "サムネ 記号 #%+&=;", "ghost.v2", "my_ghost"] {
            assert_eq!(build_ghost_arg("ssp", name), Ok(name.to_string()), "{name}");
        }
    }

    /// `/g` は名前を SSP の ghost フォルダからの相対で解くが、フルパスも受ける。乗っ取られた webview が
    /// UNC を渡すとリモートのゴースト（SHIORI DLL）を読ませられるため、単一の名前に限る。
    /// 外部ゴーストでも `Path::join` は絶対パスを渡すと丸ごと置き換えるので、両経路で拒否する。
    #[test]
    fn 単一の名前でないディレクトリ名はsspと外部ゴーストの両方で拒否する() {
        let names = [
            "",
            ".",
            "..",
            "foo\\",
            "foo/",
            "foo/.",
            "a\\b",
            "a/b",
            "..\\evil",
            "C:foo",
            "C:",
            "\\foo",
            "/foo",
            "\\\\attacker.invalid\\share\\evil",
            "//attacker.invalid/share/evil",
            "\\\\?\\C:\\evil",
        ];
        for source in ["ssp", "C:\\Ghosts\\Extra"] {
            for name in names {
                assert_eq!(
                    build_ghost_arg(source, name),
                    Err(CommandError::GhostDirectoryNameInvalid {
                        name: name.to_string()
                    }),
                    "source={source} name={name}"
                );
            }
        }
    }

    /// `//server/share` は Windows 以外では絶対パスなので、Windows でだけ確かめる
    #[test]
    #[cfg(windows)]
    fn ローカルのドライブでない追加フォルダのゴーストは拒否する() {
        for source in [
            "\\\\attacker.invalid\\share",
            "//attacker.invalid/share",
            "\\\\?\\UNC\\attacker.invalid\\share",
            "Ghosts",
            "C:Ghosts",
            "C:\\Ghosts\\..\\Other",
        ] {
            assert_eq!(
                build_ghost_arg(source, "my_ghost"),
                Err(CommandError::GhostSourceNotLocal {
                    path: source.to_string()
                }),
                "{source}"
            );
        }
    }

    /// 拒否は `ssp.exe` の存在確認（と spawn）より前に来る。後に来れば `SspExeNotFound` が返り落ちる。
    #[test]
    #[cfg(windows)]
    fn launch_ghost_はゴースト指定を存在確認より前に拒否する() {
        let ssp_path = "C:\\__ghost_launcher_no_such_dir__".to_string();
        let by_name = launch_ghost(
            ssp_path.clone(),
            "\\\\attacker.invalid\\share\\evil".to_string(),
            "ssp".to_string(),
        );
        assert!(
            matches!(by_name, Err(CommandError::GhostDirectoryNameInvalid { .. })),
            "{by_name:?}"
        );
        let by_source = launch_ghost(
            ssp_path,
            "my_ghost".to_string(),
            "\\\\attacker.invalid\\share".to_string(),
        );
        assert!(
            matches!(by_source, Err(CommandError::GhostSourceNotLocal { .. })),
            "{by_source:?}"
        );
    }

    #[test]
    fn validate_ssp_path_はssp_exe不在でエラーを返す() {
        let result = validate_ssp_path("C:\\__ghost_launcher_no_such_dir__".to_string());
        assert!(matches!(result, Err(CommandError::SspExeNotFound { .. })));
    }
}
