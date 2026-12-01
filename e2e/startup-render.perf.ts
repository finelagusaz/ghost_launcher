import { execFileSync } from "node:child_process";
import { test } from "@playwright/test";
import { By, type WebDriver } from "selenium-webdriver";
import { THUMBNAIL_GHOSTS } from "./helpers/fixture";
import { createHarness, disposeHarness, type Harness } from "./helpers/harness";
import { clearSearchAndWait, searchAndWait, waitForGhosts } from "./helpers/ui";

// 起動と描画の計測（E2E 専用ビルドを操作する）。アサーションを持たない計測なので、
// 通常の E2E（*.e2e.ts）には含めず、playwright.perf.config.ts から明示的に走らせる。
// 値は console へ JSON で出す（1 行 1 計測、接頭辞 [perf]）。

const RUNS = Number(process.env.PERF_RUNS ?? 3);

const VIEWPORT = "[data-testid='ghost-list-viewport']";

function report(kind: string, data: Record<string, unknown>): void {
  console.log(`[perf] ${JSON.stringify({ kind, ...data })}`);
}

type CpuRow = { pid: number; type: string; cpuMs: number; startMs: number };

/// 本体と WebView2 のプロセス群の CPU 時間と開始時刻（e2e/perf/cpu-snapshot.ps1。アプリのプロセスの
/// 見分け方はこのスクリプトだけが持つ）。
function processSnapshot(): CpuRow[] {
  const out = execFileSync(
    "powershell",
    ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "e2e/perf/cpu-snapshot.ps1"],
    { encoding: "utf8" },
  ).trim();
  return out ? (JSON.parse(out) as CpuRow[]) : [];
}

type Startup = {
  timeOrigin: number;
  viewport: { width: number; height: number; dpr: number };
  nav: { responseEnd: number; domInteractive: number; dcl: number; load: number } | undefined;
  paint: [string, number][];
  listPaint: number[];
  resources: { name: string; start: number; end: number; bytes: number }[];
  longTasks: unknown[];
};

/// 起動の時系列をページ内から集める。IPC（Tauri は ipc.localhost への fetch）は Resource Timing に
/// 残るため、設定・DB・スキャン・SELECT のウォーターフォールをコードを変えずに取れる。
async function collectStartup(driver: WebDriver): Promise<Startup> {
  const raw = await driver.executeAsyncScript<string>(`
    const done = arguments[arguments.length - 1];
    // 一覧の件数表示（GhostList の elementtiming="ghost-list"）が初めて描かれた時刻
    const listPaint = [];
    try {
      new PerformanceObserver((l) => { for (const e of l.getEntries()) if (e.identifier === "ghost-list") listPaint.push(Math.round(e.renderTime || e.loadTime)); })
        .observe({ type: "element", buffered: true });
    } catch (e) {}
    // 起動中の長いアニメーションフレーム（LoAF・50 ms 超）。buffered で起動時の分も取れ、
    // フレームを占めたスクリプトの内訳（呼び出し元・関数名・時間）を持つ
    const longTasks = [];
    try {
      new PerformanceObserver((l) => { for (const e of l.getEntries()) longTasks.push(e); })
        .observe({ type: "long-animation-frame", buffered: true });
    } catch (e) {}
    // buffered の記録が observer へ届くのを待ってから読む
    setTimeout(() => {
      const nav = performance.getEntriesByType("navigation")[0];
      const r = (x) => Math.round(x * 10) / 10;
      done(JSON.stringify({
        timeOrigin: performance.timeOrigin,
        // 描いている大きさ（CSS px と拡大率）。ウィンドウの大きさ・拡大率を変えた計測の較正に使う
        viewport: { width: innerWidth, height: innerHeight, dpr: devicePixelRatio },
        nav: nav && { responseEnd: r(nav.responseEnd), domInteractive: r(nav.domInteractive), dcl: r(nav.domContentLoadedEventEnd), load: r(nav.loadEventEnd) },
        paint: performance.getEntriesByType("paint").map((e) => [e.name, r(e.startTime)]),
        listPaint,
        resources: performance.getEntriesByType("resource").map((e) => ({
          name: decodeURIComponent(e.name.replace(/^[a-z]+:\\/\\/[^/]+\\//, "")).slice(0, 60),
          start: r(e.startTime), end: r(e.responseEnd), bytes: e.decodedBodySize,
        })),
        longTasks: longTasks.map((e) => ({
          start: r(e.startTime), dur: r(e.duration), blocking: r(e.blockingDuration),
          render: r(e.renderStart ? e.startTime + e.duration - e.renderStart : 0),
          scripts: (e.scripts || []).map((x) => ({
            invoker: x.invoker, fn: x.sourceFunctionName, src: (x.sourceURL || "").split("/").pop(),
            dur: r(x.duration), forcedLayout: r(x.forcedStyleAndLayoutDuration),
          })),
        })),
      }));
    }, 300);
  `);
  return JSON.parse(raw) as Startup;
}

/// rAF ごとに一覧を step px ずつ送り、フレーム間隔と long task を集める。
/// busyFrame >= 0 のとき、そのフレームで busyMs のビジーループを挟む（計器の較正用）。
/// settleMs は送り終えてから long task の記録を待つ時間（CPU の計測では経過時間を水増ししないよう 0 にする）。
async function measureScroll(
  driver: WebDriver,
  { steps, step, busyFrame = -1, busyMs = 0, settleMs = 500 }:
    { steps: number; step: number; busyFrame?: number; busyMs?: number; settleMs?: number },
): Promise<{ frames: number[]; longTasks: number[]; scrolled: number }> {
  const raw = await driver.executeAsyncScript<string>(
    `
    const [selector, steps, step, busyFrame, busyMs, settleMs] = arguments;
    const done = arguments[arguments.length - 1];
    const vp = document.querySelector(selector);
    vp.scrollTop = 0;
    const longTasks = [];
    let po = null;
    try {
      po = new PerformanceObserver((l) => { for (const e of l.getEntries()) longTasks.push(Math.round(e.duration)); });
      po.observe({ type: "longtask" });
    } catch (e) {}
    const frames = [];
    let last = 0, i = 0;
    const tick = (t) => {
      if (last) frames.push(Math.round((t - last) * 10) / 10);
      last = t;
      if (i === busyFrame) { const s = performance.now(); while (performance.now() - s < busyMs) {} }
      vp.scrollTop += step;
      i++;
      if (i < steps) requestAnimationFrame(tick);
      else setTimeout(() => { if (po) po.disconnect(); done(JSON.stringify({ frames, longTasks, scrolled: vp.scrollTop })); }, settleMs);
    };
    // 2 フレーム待ってから始める（直前の処理のフレームを混ぜない）
    requestAnimationFrame(() => requestAnimationFrame(tick));
  `,
    VIEWPORT,
    steps,
    step,
    busyFrame,
    busyMs,
    settleMs,
  );
  return JSON.parse(raw);
}

/// 読込済みの範囲の外へ一気に飛び、表示範囲にカードが描かれるまでの時間を測る
/// （Skeleton → 取得 → カード）。
async function measureJump(driver: WebDriver, fraction: number): Promise<{ ms: number; frames: number[] }> {
  const raw = await driver.executeAsyncScript<string>(
    `
    const [selector, fraction] = arguments;
    const done = arguments[arguments.length - 1];
    const vp = document.querySelector(selector);
    const visibleCard = () => {
      const box = vp.getBoundingClientRect();
      return [...vp.querySelectorAll("[data-testid='launch-button']")].some((el) => {
        const r = el.getBoundingClientRect();
        return r.bottom > box.top && r.top < box.bottom;
      });
    };
    const frames = [];
    let last = 0;
    const start = performance.now();
    vp.scrollTop = (vp.scrollHeight - vp.clientHeight) * fraction;
    const loop = (t) => {
      if (last) frames.push(Math.round((t - last) * 10) / 10);
      last = t;
      if (visibleCard() && performance.now() - start > 20) done(JSON.stringify({ ms: Math.round(performance.now() - start), frames }));
      else if (performance.now() - start > 10000) done(JSON.stringify({ ms: -1, frames }));
      else requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  `,
    VIEWPORT,
    fraction,
  );
  return JSON.parse(raw);
}

/// 検索を空にし、一覧が試験用 SSP の全件に戻るまで待つ。スクロールは全件の一覧で測る
/// （1 件に絞られたまま測ると何も描かない。CPU の計測で実際に踏んだ）。
async function restoreFullList(driver: WebDriver): Promise<void> {
  await clearSearchAndWait(driver, async () =>
    (await driver.executeScript<number>(
      "const vp = document.querySelector(arguments[0]); return vp ? vp.scrollHeight - vp.clientHeight : 0;",
      VIEWPORT,
    )) > 10_000);
}

type HoverResult = {
  appearMs: number | null;
  drawnMs: number | null;
  frames: number[];
  longTasks: number[];
  tag: string | null;
  size: number | null;
};

/// ホバー表示の準備: ゴーストを名前で検索して 1 件にし、マウスを検索欄の上へ逃がす（前の表示を閉じる）。
async function prepareHover(driver: WebDriver, name: string): Promise<void> {
  await searchAndWait(driver, name, (found) => found.length === 1 && found[0] === name);
  await driver.actions().move({ origin: await driver.findElement(By.css("[data-testid='search-input']")) }).perform();
  await driver.sleep(400);
}

/// カードにマウスを載せてサムネイルのホバー表示を出し、表示の中身（img の読込完了か、canvas の描画）が
/// 揃うまでの時間と、その間のフレーム間隔を測る。準備は prepareHover が済ませておく。
async function measureHover(driver: WebDriver): Promise<HoverResult> {
  await driver.executeScript(`
    const rec = { frames: [], longTasks: [], appearMs: null, drawnMs: null, stop: false, t0: performance.now() };
    window.__perfHover = rec;
    try {
      rec.po = new PerformanceObserver((l) => { for (const e of l.getEntries()) rec.longTasks.push(Math.round(e.duration)); });
      rec.po.observe({ type: "longtask" });
    } catch (e) {}
    let last = 0;
    const loop = (t) => {
      if (last) rec.frames.push(Math.round((t - last) * 10) / 10);
      last = t;
      const el = document.querySelector("[data-testid='thumbnail-overlay'] img, [data-testid='thumbnail-overlay'] canvas");
      if (el && rec.appearMs === null) rec.appearMs = Math.round(performance.now() - rec.t0);
      const drawn = el && (el.tagName === "CANVAS" ? el.width > 0 : el.complete && el.naturalWidth > 0);
      if (drawn && rec.drawnMs === null) rec.drawnMs = Math.round(performance.now() - rec.t0);
      if (!rec.stop) requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  `);
  await driver.actions().move({ origin: await driver.findElement(By.css("[data-testid='ghost-name']")) }).perform();
  await driver.sleep(1000);
  const raw = await driver.executeScript<string>(`
    const rec = window.__perfHover;
    rec.stop = true;
    if (rec.po) rec.po.disconnect();
    const el = document.querySelector("[data-testid='thumbnail-overlay'] img, [data-testid='thumbnail-overlay'] canvas");
    return JSON.stringify({ appearMs: rec.appearMs, drawnMs: rec.drawnMs, frames: rec.frames, longTasks: rec.longTasks,
      tag: el && el.tagName, size: el && (el.tagName === "CANVAS" ? el.width : el.naturalWidth) });
  `);
  return JSON.parse(raw) as HoverResult;
}

/// 2 つのスナップショットの差（プロセスの種類ごと）。間に生まれたプロセスは全量を数え、
/// 消えたプロセスは数えない（終わる前の分が取れないため。計測中に消えたら vanished に残す）。
function cpuDelta(before: CpuRow[], after: CpuRow[]): { totalMs: number; byType: Record<string, number>; vanished: number } {
  const prev = new Map(before.map((r) => [r.pid, r.cpuMs]));
  const byType: Record<string, number> = {};
  let totalMs = 0;
  for (const r of after) {
    const d = r.cpuMs - (prev.get(r.pid) ?? 0);
    byType[r.type] = Math.round(((byType[r.type] ?? 0) + d) * 10) / 10;
    totalMs += d;
  }
  const alive = new Set(after.map((r) => r.pid));
  return { totalMs: Math.round(totalMs), byType, vanished: before.filter((r) => !alive.has(r.pid)).length };
}

/// 場面を 1 つ実行し、その間に本体と WebView2 が使った CPU 時間を測る。
/// coresUsed = CPU 時間 / 経過時間（1.0 で CPU 1 コアを使い切った量）。
async function measureCpu<T>(label: string, run: number, scenario: () => Promise<T>): Promise<T> {
  const before = processSnapshot();
  const t0 = Date.now();
  const result = await scenario();
  const wallMs = Date.now() - t0;
  const delta = cpuDelta(before, processSnapshot());
  report("cpu", { label, run, wallMs, coresUsed: Math.round((delta.totalMs / wallMs) * 1000) / 1000, ...delta });
  return result;
}

function summarize(frames: number[]): Record<string, number> {
  const sorted = [...frames].sort((a, b) => a - b);
  const q = (p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];
  return {
    n: frames.length,
    p50: q(0.5),
    p95: q(0.95),
    max: sorted[sorted.length - 1],
    over20ms: frames.filter((f) => f > 20).length,
  };
}

/// 起動を 1 回測って報告し、起動したインスタンスを返す（片付けは呼び出し側）。
/// warm=false はデータ置き場を初期化した初回起動（キャッシュなし・全件スキャン）、
/// warm=true は前回の DB のまま起動する 2 回目の起動（Layer 1 hit・キャッシュ即時表示）。
async function measureLaunch(warm: boolean, run: number): Promise<Harness> {
  const harness = await createHarness({ keepAppData: warm });
  await waitForGhosts(harness.driver);
  const startup = await collectStartup(harness.driver);
  const processStart = processSnapshot().find((r) => r.type === "app")?.startMs;
  report("startup", {
    label: warm ? "warm" : "cold",
    run,
    nativeToNavigationMs: processStart ? Math.round(startup.timeOrigin - processStart) : null,
    ...startup,
  });
  return harness;
}

/// CPU（PERF_CPU=1）: 何もしない・スクロール・ホバー表示の各場面で、本体と WebView2 が使った CPU 時間を測る。
async function runCpu(driver: WebDriver): Promise<void> {
  await driver.sleep(2000); // 起動直後の処理を落ち着かせる
  // 較正: 描画プロセスで 1000 ms のビジーループを回し、renderer の CPU 時間が約 1000 ms 増えること
  await measureCpu("calibration-busy1000", 1, () =>
    driver.executeScript("const s = performance.now(); while (performance.now() - s < 1000) {}"));
  for (let r = 1; r <= RUNS; r++) {
    await measureCpu("idle-4s", r, () => driver.sleep(4000));
    const scroll = await measureCpu("scroll-600frames", r, () =>
      measureScroll(driver, { steps: 600, step: 30, settleMs: 0 }));
    // 送った量（一覧が絞られたまま測ると 0 になる）
    report("cpu-scroll-distance", { run: r, scrolled: scroll.scrolled });
    await prepareHover(driver, THUMBNAIL_GHOSTS.keyColor.name);
    await measureCpu("hover-keycolor", r, () => measureHover(driver));
    await restoreFullList(driver);
  }
}

/// 描画: スクロール・遠くへ飛ぶ・ホバー表示のフレーム間隔を測る。
async function runRender(driver: WebDriver): Promise<void> {
  // 較正: 50 ms のビジーループを 1 フレームに挟み、長いフレームと long task として映ることを確かめる
  const calib = await measureScroll(driver, { steps: 60, step: 0, busyFrame: 30, busyMs: 50 });
  report("scroll-calibration", { busyMs: 50, frames: summarize(calib.frames), longTasks: calib.longTasks });

  // 静止（step=0）: 何も描かないときのフレーム間隔（ディスプレイの周期）
  const idle = await measureScroll(driver, { steps: 120, step: 0 });
  report("scroll-idle", { frames: summarize(idle.frames), longTasks: idle.longTasks });

  for (const step of [30, 120]) {
    for (let r = 1; r <= RUNS; r++) {
      const s = await measureScroll(driver, { steps: 240, step });
      report("scroll", { step, run: r, scrolled: s.scrolled, frames: summarize(s.frames), longTasks: s.longTasks });
    }
  }

  for (let r = 1; r <= RUNS; r++) {
    await driver.executeScript("document.querySelector(arguments[0]).scrollTop = 0;", VIEWPORT);
    await driver.sleep(500);
    const jump = await measureJump(driver, 0.95);
    report("jump", { run: r, ms: jump.ms, frames: summarize(jump.frames) });
  }

  // サムネイルのホバー表示（150 ms の遅延 → 画像の読込 → canvas ならキーカラー抜き → フェードイン）
  for (const ghost of [THUMBNAIL_GHOSTS.keyColor, THUMBNAIL_GHOSTS.selfAlpha]) {
    for (let r = 1; r <= RUNS; r++) {
      await prepareHover(driver, ghost.name);
      const h = await measureHover(driver);
      report("hover", { ghost: ghost.dir, run: r, ...h, frames: summarize(h.frames) });
      await restoreFullList(driver);
    }
  }
}

test("起動と描画の計測", async () => {
  // 初回起動と 2 回目の起動を交互に測る。最後の 2 回目の起動のインスタンスを描画・CPU の計測に残す
  let last: Harness | null = null;
  for (let run = 1; run <= RUNS; run++) {
    // 同時に動くインスタンスは常に 1 つ（初回起動はデータ置き場を消すため、前のインスタンスを先に閉じる）
    if (last) await disposeHarness(last);
    await disposeHarness(await measureLaunch(false, run));
    last = await measureLaunch(true, run);
  }
  if (!last) throw new Error("PERF_RUNS が 1 以上でない");

  try {
    if (process.env.PERF_CPU) await runCpu(last.driver);
    else if (!process.env.PERF_SKIP_RENDER) await runRender(last.driver);
  } finally {
    await disposeHarness(last);
  }
});
