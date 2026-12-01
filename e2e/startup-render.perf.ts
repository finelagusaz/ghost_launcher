import { execFileSync } from "node:child_process";
import { test } from "@playwright/test";
import type { WebDriver } from "selenium-webdriver";
import { createHarness, disposeHarness } from "./helpers/harness";
import { waitForGhosts } from "./helpers/ui";

// 起動と描画の計測（E2E 専用ビルドを操作する）。アサーションを持たない計測なので、
// 通常の E2E（*.e2e.ts）には含めず、playwright.perf.config.ts から明示的に走らせる。
// 値は console へ JSON で出す（1 行 1 計測、接頭辞 [perf]）。

const RUNS = Number(process.env.PERF_RUNS ?? 3);

function report(kind: string, data: unknown): void {
  console.log(`[perf] ${JSON.stringify({ kind, ...(data as object) })}`);
}

/// ghost-launcher.exe のプロセス開始時刻（epoch ms）。webview の timeOrigin との差が、
/// プロセス開始から webview のナビゲーション開始までのネイティブ側の時間になる。
function appProcessStartMs(): number | null {
  try {
    const out = execFileSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        "(Get-Process ghost-launcher | Sort-Object StartTime -Descending | Select-Object -First 1).StartTime.ToUniversalTime().ToString('o')",
      ],
      { encoding: "utf8" },
    ).trim();
    return out ? Date.parse(out) : null;
  } catch {
    return null;
  }
}

/// 起動の時系列をページ内から集める。IPC（Tauri は ipc.localhost への fetch）は Resource Timing に
/// 残るため、設定・DB・スキャン・SELECT のウォーターフォールをコードを変えずに取れる。
async function collectStartup(driver: WebDriver): Promise<Record<string, unknown>> {
  const raw = await driver.executeAsyncScript<string>(`
    const done = arguments[arguments.length - 1];
    const lcp = [];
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
    try {
      const po = new PerformanceObserver((l) => {
        for (const e of l.getEntries()) lcp.push({ t: Math.round(e.startTime), size: e.size, tag: e.element && e.element.tagName });
      });
      po.observe({ type: "largest-contentful-paint", buffered: true });
      setTimeout(() => { po.disconnect(); finish(); }, 300);
    } catch (e) { finish(); }
    function finish() {
      const nav = performance.getEntriesByType("navigation")[0];
      const r = (x) => Math.round(x * 10) / 10;
      done(JSON.stringify({
        timeOrigin: performance.timeOrigin,
        nav: nav && { responseEnd: r(nav.responseEnd), domInteractive: r(nav.domInteractive), dcl: r(nav.domContentLoadedEventEnd), load: r(nav.loadEventEnd) },
        paint: performance.getEntriesByType("paint").map((e) => [e.name, r(e.startTime)]),
        lcp,
        resources: performance.getEntriesByType("resource").map((e) => ({
          name: decodeURIComponent(e.name.replace(/^[a-z]+:\\/\\/[^/]+\\//, "")).slice(0, 60),
          start: r(e.startTime), end: r(e.responseEnd), bytes: e.decodedBodySize,
        })),
        listPaint,
        // ページが見える状態になった時刻（Chromium の VisibilityStateEntry）。描画はこれより前に出ない
        visibility: performance.getEntriesByType("visibility-state").map((e) => [e.name, r(e.startTime)]),
        longTasks: longTasks.map((e) => ({
          start: r(e.startTime), dur: r(e.duration), blocking: r(e.blockingDuration),
          render: r(e.renderStart ? e.startTime + e.duration - e.renderStart : 0),
          scripts: (e.scripts || []).map((x) => ({
            invoker: x.invoker, fn: x.sourceFunctionName, src: (x.sourceURL || "").split("/").pop(),
            dur: r(x.duration), forcedLayout: r(x.forcedStyleAndLayoutDuration),
          })),
        })),
        supported: PerformanceObserver.supportedEntryTypes,
      }));
    }
  `);
  return JSON.parse(raw);
}

/// rAF ごとに一覧を step px ずつ送り、フレーム間隔と long task を集める。
/// busyFrame >= 0 のとき、そのフレームで busyMs のビジーループを挟む（計器の較正用）。
async function measureScroll(
  driver: WebDriver,
  opts: { steps: number; step: number; busyFrame: number; busyMs: number },
): Promise<{ frames: number[]; longTasks: number[]; scrolled: number }> {
  const raw = await driver.executeAsyncScript<string>(
    `
    const [steps, step, busyFrame, busyMs] = arguments;
    const done = arguments[arguments.length - 1];
    const vp = document.querySelector("[data-testid='ghost-list-viewport']");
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
      else setTimeout(() => { if (po) po.disconnect(); done(JSON.stringify({ frames, longTasks, scrolled: vp.scrollTop })); }, 500);
    };
    // 2 フレーム待ってから始める（直前の処理のフレームを混ぜない）
    requestAnimationFrame(() => requestAnimationFrame(tick));
  `,
    opts.steps,
    opts.step,
    opts.busyFrame,
    opts.busyMs,
  );
  return JSON.parse(raw);
}

/// 読込済みの範囲の外へ一気に飛び、表示範囲にカードが描かれるまでの時間を測る
/// （Skeleton → 取得 → カード）。
async function measureJump(driver: WebDriver, fraction: number): Promise<{ ms: number; frames: number[] }> {
  const raw = await driver.executeAsyncScript<string>(
    `
    const [fraction] = arguments;
    const done = arguments[arguments.length - 1];
    const vp = document.querySelector("[data-testid='ghost-list-viewport']");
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
    fraction,
  );
  return JSON.parse(raw);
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

async function measureLaunch(label: string, keepAppData: boolean, run: number): Promise<WebDriver | null> {
  const t0 = Date.now();
  const harness = await createHarness({ keepAppData });
  const harnessMs = Date.now() - t0;
  const processStart = appProcessStartMs();
  await waitForGhosts(harness.driver);
  const startup = await collectStartup(harness.driver);
  const timeOrigin = startup.timeOrigin as number;
  report("startup", {
    label,
    run,
    harnessMs,
    nativeToNavigationMs: processStart ? Math.round(timeOrigin - processStart) : null,
    ...startup,
  });
  if (label === "warm" && run === RUNS) {
    // 最後の warm 起動のインスタンスで描画を測る（呼び出し側が閉じる）
    (globalThis as { __perfHarness?: unknown }).__perfHarness = harness;
    return harness.driver;
  }
  await disposeHarness(harness);
  return null;
}

test("起動と描画の計測", async () => {
  test.setTimeout(600_000);

  // 1 回目: データ置き場を初期化した初回起動（キャッシュなし・全件スキャン）
  // 2 回目以降: 前回の DB のまま起動（Layer 1 hit・キャッシュ即時表示）
  for (let run = 1; run <= RUNS; run++) {
    await measureLaunch("cold", false, run);
    await measureLaunch("warm", true, run);
  }

  if (process.env.PERF_SKIP_RENDER) {
    const h = (globalThis as { __perfHarness?: Awaited<ReturnType<typeof createHarness>> }).__perfHarness;
    if (h) await disposeHarness(h);
    return;
  }
  const harness = (globalThis as { __perfHarness?: Awaited<ReturnType<typeof createHarness>> }).__perfHarness;
  if (!harness) throw new Error("描画の計測に使う起動が無い");
  const { driver } = harness;
  try {
    // 較正: 50 ms のビジーループを 1 フレームに挟み、長いフレームと long task として映ることを確かめる
    const calib = await measureScroll(driver, { steps: 60, step: 0, busyFrame: 30, busyMs: 50 });
    report("scroll-calibration", { busyMs: 50, frames: summarize(calib.frames), longTasks: calib.longTasks });

    // 静止（step=0）: 何も描かないときのフレーム間隔（ディスプレイの周期）
    const idle = await measureScroll(driver, { steps: 120, step: 0, busyFrame: -1, busyMs: 0 });
    report("scroll-idle", { frames: summarize(idle.frames), longTasks: idle.longTasks });

    for (const step of [30, 120]) {
      for (let r = 1; r <= RUNS; r++) {
        const s = await measureScroll(driver, { steps: 240, step, busyFrame: -1, busyMs: 0 });
        report("scroll", { step, run: r, scrolled: s.scrolled, frames: summarize(s.frames), longTasks: s.longTasks });
      }
    }

    for (let r = 1; r <= RUNS; r++) {
      await measureScroll(driver, { steps: 2, step: 0, busyFrame: -1, busyMs: 0 }); // 先頭へ戻す
      await driver.sleep(500);
      const jump = await measureJump(driver, 0.95);
      report("jump", { run: r, ms: jump.ms, frames: summarize(jump.frames) });
    }
  } finally {
    await disposeHarness(harness);
  }
});
