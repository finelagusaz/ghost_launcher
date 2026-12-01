import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, act, fireEvent, waitFor } from "@testing-library/react";
import { GhostCard } from "./GhostCard";
import type { GhostView } from "../types";

// t は既定（ja）ではキーをそのまま返す。lang を変えると「{lang}:{key}」を返し、
// 再描画で言語切替に追従したかを見分けられる
const i18nState = vi.hoisted(() => ({ lang: "ja" }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => (i18nState.lang === "ja" ? key : `${i18nState.lang}:${key}`),
  }),
}));

// 起動の成否とトースト通知をテストごとに制御する
const mocks = vi.hoisted(() => ({
  launchGhostSpy: vi.fn(),
  launcherToasts: {
    notifySuccess: vi.fn(),
    notifyError: vi.fn(),
    notifyWarning: vi.fn(),
  },
}));
vi.mock("../lib/sspClient", () => ({
  launchGhost: (...args: unknown[]) => mocks.launchGhostSpy(...args),
}));
vi.mock("../hooks/useLauncherToasts", () => ({
  useLauncherToasts: () => mocks.launcherToasts,
  TOASTER_ID: "test-toaster",
}));

const makeGhost = (overrides?: Partial<GhostView>): GhostView => ({
  name: "テストゴースト",
  sakura_name: "",
  kero_name: "",
  craftman: "",
  craftmanw: "",
  directory_name: "test_ghost",
  path: "/test/path",
  source: "ssp",
  thumbnail_path: "",
  thumbnail_use_self_alpha: false,
  thumbnail_kind: "",
  name_lower: "",
  sakura_name_lower: "",
  kero_name_lower: "",
  craftman_lower: "",
  craftmanw_lower: "",
  directory_name_lower: "",
  ...overrides,
});

describe("GhostCard の TruncatedText: ウィンドウリサイズ対応", () => {
  let resizeCallbacks: ResizeObserverCallback[];

  beforeEach(() => {
    resizeCallbacks = [];
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function (cb: ResizeObserverCallback) {
        resizeCallbacks.push(cb);
        return { observe: vi.fn(), disconnect: vi.fn() };
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("初期状態でテキストが収まっているときはツールチップを表示しない", () => {
    render(<GhostCard ghost={makeGhost()} sspPath="C:/SSP" />);
    const nameEl = screen.getByTestId("ghost-name");
    // jsdom は scrollWidth = clientWidth = 0 → 切り詰めなし
    expect(nameEl).not.toHaveAttribute("aria-label");
  });

  it("リサイズ後にテキストが切れたらツールチップが表示される", () => {
    render(<GhostCard ghost={makeGhost({ name: "非常に長いゴースト名前" })} sspPath="C:/SSP" />);

    // 初期状態はツールチップなし
    expect(screen.getByTestId("ghost-name")).not.toHaveAttribute("aria-label");

    // 切り詰めをシミュレート（scrollWidth > clientWidth）
    const nameElBefore = screen.getByTestId("ghost-name");
    Object.defineProperty(nameElBefore, "scrollWidth", { get: () => 300, configurable: true });
    Object.defineProperty(nameElBefore, "clientWidth", { get: () => 100, configurable: true });

    // ResizeObserver のコールバックをトリガー
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });

    // 再レンダリング後の要素を再取得して確認
    // Tooltip(relationship="label") が aria-label を付与する
    expect(screen.getByTestId("ghost-name")).toHaveAttribute("aria-label");
  });

  it("リサイズ後にテキストが収まるようになったらツールチップが消える", () => {
    render(<GhostCard ghost={makeGhost({ name: "短い名前" })} sspPath="C:/SSP" />);

    // check() クロージャが参照する el = 初回マウント時の要素
    const initialEl = screen.getByTestId("ghost-name");

    // まず切り詰め状態にする
    Object.defineProperty(initialEl, "scrollWidth", { get: () => 300, configurable: true });
    Object.defineProperty(initialEl, "clientWidth", { get: () => 100, configurable: true });
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });
    expect(screen.getByTestId("ghost-name")).toHaveAttribute("aria-label");

    // 次に収まる状態にする（幅が広がった）
    // el クロージャは initialEl を参照したまま → 同じオブジェクトに設定する
    Object.defineProperty(initialEl, "scrollWidth", { get: () => 50, configurable: true });
    Object.defineProperty(initialEl, "clientWidth", { get: () => 200, configurable: true });
    act(() => {
      resizeCallbacks.forEach((cb) => cb([], {} as ResizeObserver));
    });

    expect(screen.getByTestId("ghost-name")).not.toHaveAttribute("aria-label");
  });
});

describe("GhostCard の起動フィードバック", () => {
  beforeEach(() => {
    // GhostCard は TruncatedText 経由で ResizeObserver を使う
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function () {
        return { observe: vi.fn(), disconnect: vi.fn() };
      }),
    );
    mocks.launchGhostSpy.mockReset();
    mocks.launcherToasts.notifySuccess.mockReset();
    mocks.launcherToasts.notifyError.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("起動成功時に成功トーストを出す", async () => {
    mocks.launchGhostSpy.mockResolvedValue(undefined);
    render(<GhostCard ghost={makeGhost({ name: "Reimu" })} sspPath="C:/SSP" />);

    fireEvent.click(screen.getByTestId("launch-button"));

    await waitFor(() =>
      expect(mocks.launcherToasts.notifySuccess).toHaveBeenCalledWith("card.launchSuccess"),
    );
    expect(mocks.launchGhostSpy).toHaveBeenCalled();
  });

  it("起動失敗時は成功トーストを出さず、カード内にエラーを表示する（非破壊）", async () => {
    mocks.launchGhostSpy.mockRejectedValue(new Error("boom"));
    render(<GhostCard ghost={makeGhost({ name: "Marisa" })} sspPath="C:/SSP" />);

    fireEvent.click(screen.getByTestId("launch-button"));

    // 失敗時はカード内 role="alert" にインライン表示（既存挙動を維持）
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(mocks.launcherToasts.notifySuccess).not.toHaveBeenCalled();
  });

  it("カード内の起動エラーは言語の切替に追従する", async () => {
    mocks.launchGhostSpy.mockRejectedValue(new Error("boom"));
    const { rerender } = render(<GhostCard ghost={makeGhost()} sspPath="C:/SSP" />);

    fireEvent.click(screen.getByTestId("launch-button"));
    expect(await screen.findByRole("alert")).toHaveTextContent("card.launchError");

    try {
      i18nState.lang = "en";
      rerender(<GhostCard ghost={makeGhost()} sspPath="C:/SSP" />);
      expect(screen.getByRole("alert")).toHaveTextContent("en:card.launchError");
    } finally {
      i18nState.lang = "ja";
    }
  });
});

describe("GhostCard: ホバーでサムネイルを出す", () => {
  const thumbGhost = makeGhost({ thumbnail_path: "C:/SSP/ghost/a/thumbnail.png", thumbnail_use_self_alpha: true });

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "ResizeObserver",
      vi.fn(function () {
        return { observe: vi.fn(), disconnect: vi.fn() };
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  // 止まったカーソルの下へカードが差し込まれる（検索で一覧が入れ替わる）と、ブラウザは差し込まれた
  // 要素へ mouseover だけを送り、外れた要素からの mouseout は送らない。React の onMouseEnter は
  // mouseout 側で組み立てられるため、このとき発火しない
  it("カーソルの下に現れたカードでも、カード内でマウスが動けばサムネイルが出る", () => {
    render(
      <div data-testid="outside">
        <GhostCard ghost={thumbGhost} sspPath="C:/SSP" />
      </div>,
    );
    const outside = screen.getByTestId("outside");
    const name = screen.getByTestId("ghost-name");

    fireEvent.mouseOver(name, { relatedTarget: outside });
    act(() => {
      vi.advanceTimersByTime(150);
    });

    expect(screen.getByTestId("thumbnail-overlay")).toBeInTheDocument();
  });

  it("カード内の移動で遅延タイマーを張り直さない（動かし続けても 150 ms で出る）", () => {
    render(<GhostCard ghost={thumbGhost} sspPath="C:/SSP" />);
    const name = screen.getByTestId("ghost-name");
    const button = screen.getByTestId("launch-button");

    fireEvent.mouseOver(name);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseOver(button, { relatedTarget: name });
    act(() => {
      vi.advanceTimersByTime(50);
    });

    expect(screen.getByTestId("thumbnail-overlay")).toBeInTheDocument();
  });

  it("カードから出るとサムネイルを消し、出る前に始めた遅延表示も取り消す", () => {
    render(
      <div data-testid="outside">
        <GhostCard ghost={thumbGhost} sspPath="C:/SSP" />
      </div>,
    );
    const outside = screen.getByTestId("outside");
    const name = screen.getByTestId("ghost-name");

    fireEvent.mouseOver(name);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.getByTestId("thumbnail-overlay")).toBeInTheDocument();

    fireEvent.mouseOut(name, { relatedTarget: outside });
    expect(screen.queryByTestId("thumbnail-overlay")).toBeNull();

    // 出る前に始まった遅延は、出たあとに表示を起こさない
    fireEvent.mouseOver(name, { relatedTarget: outside });
    fireEvent.mouseOut(name, { relatedTarget: outside });
    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(screen.queryByTestId("thumbnail-overlay")).toBeNull();
  });
});
