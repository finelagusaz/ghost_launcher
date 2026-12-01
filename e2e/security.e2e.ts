import type { WebDriver } from "selenium-webdriver";
import { test, expect } from "./helpers/test";
import path from "node:path";
import { fixtureSspPath, SPECIAL_GHOSTS } from "./helpers/fixture";
import { waitForAppReady, waitForGhosts } from "./helpers/ui";

// webview に渡した権限が設計どおり狭いことを、実際に拒否されることで確かめる。
// 既定の開始状態: 試験用 SSP を設定した日本語の状態

/// アプリが ghosts.db を開く接続文字列（src/lib/ghostDatabase.ts の loadDb と同じ値）。
const APP_DB = "sqlite:ghosts.db?mode=ro";

type InvokeResult = { ok: true; value: unknown } | { ok: false; error: unknown };

/// webview の中から Tauri のコマンドを直接呼ぶ（画面の操作を経ない、乗っ取られた JS の立場）。
/// エラーは文字列化せずそのまま返す（プラグインは文字列、アプリのコマンドは種別つきの
/// オブジェクト `CommandError` で reject する）。
async function invokeFromWebview(driver: WebDriver, cmd: string, args: Record<string, unknown>): Promise<InvokeResult> {
  return driver.executeScript(
    `return window.__TAURI_INTERNALS__.invoke(arguments[0], arguments[1]).then(
       (value) => ({ ok: true, value }),
       (error) => ({ ok: false, error }),
     );`,
    cmd,
    args,
  );
}

test("SQL: JS からの読み取りは通るが、書き込みは権限と読み取り専用の接続の両方で拒否される", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);
  await waitForGhosts(driver);

  // 対照: 同じ経路で読み取りは通る（以下の拒否が、呼び出し経路の不備によるものでないことの確認）
  const read = await invokeFromWebview(driver, "plugin:sql|select", {
    db: APP_DB,
    query: "SELECT COUNT(*) AS n FROM ghosts",
    values: [],
  });
  expect(read).toMatchObject({ ok: true });

  // execute コマンドは権限で拒否される
  const execute = await invokeFromWebview(driver, "plugin:sql|execute", {
    db: APP_DB,
    query: "DELETE FROM ghosts",
    values: [],
  });
  expect(execute.ok).toBe(false);
  expect(execute.ok ? "" : String(execute.error)).toMatch(/not allowed/i);

  // select は任意の文を流せるため、書き込みは接続が読み取り専用であることで止める
  const writeViaSelect = await invokeFromWebview(driver, "plugin:sql|select", {
    db: APP_DB,
    query: "DELETE FROM ghosts",
    values: [],
  });
  expect(writeViaSelect.ok).toBe(false);
  expect(writeViaSelect.ok ? "" : String(writeViaSelect.error)).toMatch(/readonly|read-only/i);
});

test("SQL: JS は別の接続を開けない（書き込み可能な接続・任意の場所のファイルを作れない）", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);
  await waitForGhosts(driver);

  // load が通ると、起動履歴の user-data.db を書き込み可能で開けるうえ、"sqlite:" 以降は
  // データ置き場への push なので、絶対パスで任意の場所に SQLite ファイルを作れる
  for (const db of ["sqlite:user-data.db", "sqlite:ghosts.db"]) {
    const load = await invokeFromWebview(driver, "plugin:sql|load", { db });
    expect(load.ok, db).toBe(false);
    expect(load.ok ? "" : String(load.error), db).toMatch(/not allowed/i);
  }
});

test("CSP: 後から差し込んだインラインスクリプトは実行されない", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);

  // WebDriver のスクリプト実行自体は CSP を受けないので、そこから DOM へ <script> を差し込み、
  // ページの CSP の下でインラインスクリプトとして評価させる。
  // Tauri は自前の初期化スクリプトのハッシュを script-src に足すため、script-src に
  // 'unsafe-inline' を書いても無視される（この試験はそれを区別しない）。CSP を外した
  // ビルド（csp: null）では落ちることを確かめてある
  const ran = await driver.executeScript(`
    window.__inlineScriptRan = false;
    const script = document.createElement("script");
    script.textContent = "window.__inlineScriptRan = true;";
    document.head.appendChild(script);
    return window.__inlineScriptRan;
  `);
  expect(ran).toBe(false);
});

// SSP フォルダはドライブ文字で始まるローカルのパスに限る。乗っ取られた JS が UNC を渡すと、
// リモート共有上の ssp.exe を起動できてしまうため。ホスト名は予約済みの .invalid にする
// （拒否が外れて退行しても、実在のホストへは接続しない）
const UNC_SSP_PATHS = ["\\\\attacker.invalid\\share", "//attacker.invalid/share", "\\\\?\\UNC\\attacker.invalid\\share"];

test("SSP フォルダ: validate_ssp_path は UNC を拒否し、ローカルの試験用 SSP は通す", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);

  // 対照: 同じ経路でローカルの SSP は通る（以下の拒否が、呼び出し経路の不備によるものでないことの確認）
  const local = await invokeFromWebview(driver, "validate_ssp_path", { sspPath: fixtureSspPath() });
  expect(local).toEqual({ ok: true, value: null });

  for (const sspPath of UNC_SSP_PATHS) {
    const result = await invokeFromWebview(driver, "validate_ssp_path", { sspPath });
    expect(result, sspPath).toEqual({ ok: false, error: { kind: "sspPathNotLocal", path: sspPath } });
  }
});

test("SSP フォルダ: launch_ghost は UNC 上の ssp.exe を起動しない", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);

  for (const sspPath of UNC_SSP_PATHS) {
    const result = await invokeFromWebview(driver, "launch_ghost", {
      sspPath,
      ghostDirectoryName: "ghost_e2e",
      ghostSource: "ssp",
    });
    expect(result, sspPath).toEqual({ ok: false, error: { kind: "sspPathNotLocal", path: sspPath } });
  }
});

// ゴースト指定（SSP の /g 引数）も webview から受け取った値をそのまま渡さない。/g はフルパスも受けるため、
// 乗っ取られた JS が UNC を渡すとリモートのゴースト（SHIORI DLL）を読ませられる。
// SSP フォルダには ssp.exe の無いローカルのフォルダ（試験用 SSP の ghost フォルダ）を使う。検証は
// 存在確認より前に来るので拒否の種別が返り、検証が外れれば sspExeNotFound が返って落ちる
// （どちらでも spawn には届かない）
test("ゴースト指定: launch_ghost は単一の名前でないフォルダ名と、ローカルでない追加フォルダを拒否する", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);
  const sspPath = path.join(fixtureSspPath(), "ghost");

  // 対照: 正規の指定は検証を通り、存在確認まで進む（以下の拒否が、呼び出し経路の不備によるものでないことの確認）
  for (const ghostSource of ["ssp", fixtureSspPath()]) {
    const legit = await invokeFromWebview(driver, "launch_ghost", {
      sspPath,
      ghostDirectoryName: SPECIAL_GHOSTS.ascii.dir,
      ghostSource,
    });
    expect(legit, ghostSource).toMatchObject({ ok: false, error: { kind: "sspExeNotFound" } });
  }

  // フォルダ名に UNC やパスを渡しても、SSP 内・外部ゴーストのどちらでも拒否する
  for (const ghostSource of ["ssp", fixtureSspPath()]) {
    for (const ghostDirectoryName of ["\\\\attacker.invalid\\share\\evil", "//attacker.invalid/share/evil", "..\\evil"]) {
      const result = await invokeFromWebview(driver, "launch_ghost", { sspPath, ghostDirectoryName, ghostSource });
      expect(result, `${ghostSource} ${ghostDirectoryName}`).toEqual({
        ok: false,
        error: { kind: "ghostDirectoryNameInvalid", name: ghostDirectoryName },
      });
    }
  }

  // 外部ゴーストの追加フォルダが UNC なら拒否する
  for (const ghostSource of UNC_SSP_PATHS) {
    const result = await invokeFromWebview(driver, "launch_ghost", {
      sspPath,
      ghostDirectoryName: "evil",
      ghostSource,
    });
    expect(result, ghostSource).toEqual({ ok: false, error: { kind: "ghostSourceNotLocal", path: ghostSource } });
  }
});

// 字句の検証は ASCII の区切り文字しか見ない。SSP が受け取った文字列をコードページへ変換すると
// 別の文字が区切りに化けうる（cp932 の ¥ → \ 等）ため、指定は実在するゴーストフォルダに縛る。
// SSP フォルダには ssp.exe のある試験用 SSP を使う（実在の確認は ssp.exe の存在確認の後に来る）。
// 正しいビルドでは spawn に届かない
test("ゴースト指定: launch_ghost は実在しないゴーストフォルダを指す指定で SSP を起動しない", async ({ harness }) => {
  const { driver } = harness;
  await waitForAppReady(driver);
  const sspPath = fixtureSspPath();

  for (const ghostDirectoryName of ["¥¥attacker.invalid¥share¥evil", "no_such_ghost"]) {
    const result = await invokeFromWebview(driver, "launch_ghost", { sspPath, ghostDirectoryName, ghostSource: "ssp" });
    expect(result, ghostDirectoryName).toEqual({
      ok: false,
      error: { kind: "ghostDirectoryNotFound", path: path.join(sspPath, "ghost", ghostDirectoryName) },
    });
  }
});
