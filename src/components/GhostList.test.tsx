import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { GhostList } from "./GhostList";
import type { GhostView } from "../types";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

// GhostCard はサムネイル解決等の依存を持つため、表示有無の検証用に最小モック化する
vi.mock("./GhostCard", () => ({
  GhostCard: ({ ghost, selected }: { ghost: GhostView; selected?: boolean }) => (
    <div data-testid="ghost-card" data-selected={selected ? "true" : undefined}>{ghost.name}</div>
  ),
}));

function makeGhost(name: string): GhostView {
  return {
    name,
    directory_name: name.toLowerCase(),
    path: `/${name}`,
    source: "ssp",
  };
}

const baseProps = {
  sspPath: "C:/SSP",
  searchQuery: "",
  searchLoading: false,
  error: null as string | null,
  loadedStart: 0,
  onLoadMore: vi.fn(),
  selectedIndex: 0,
  selectionVisible: true,
  onClearSearch: vi.fn(),
};

describe("GhostList - スキャン中のキャッシュ表示（stale-while-revalidate）", () => {
  it("スキャン中（loading=true）でもキャッシュ済みゴーストがあれば一覧を表示する", () => {
    const ghosts = [makeGhost("Reimu"), makeGhost("Marisa")];
    render(<GhostList {...baseProps} ghosts={ghosts} total={2} loading={true} />);

    // スピナーではなく一覧（件数表示 + カード）を表示する
    expect(screen.queryByText("list.loading")).not.toBeInTheDocument();
    expect(screen.getByText("list.count")).toBeInTheDocument();
    expect(screen.getAllByTestId("ghost-card")).toHaveLength(2);
  });

  it("スキャン中でキャッシュが空（total=0）のときはスピナーを表示する", () => {
    render(<GhostList {...baseProps} ghosts={[]} total={0} loading={true} />);

    expect(screen.getByText("list.loading")).toBeInTheDocument();
    expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
  });

  it("検索解決中（searchLoading）でキャッシュが空ならスピナーを出し、空表示を早合点しない", () => {
    render(<GhostList {...baseProps} ghosts={[]} total={0} loading={false} searchLoading={true} />);

    expect(screen.getByText("list.loading")).toBeInTheDocument();
    expect(screen.queryByTestId("empty-state")).not.toBeInTheDocument();
  });

  it("スキャン完了後（loading=false）にゴーストが無ければ空状態を表示する", () => {
    render(<GhostList {...baseProps} ghosts={[]} total={0} loading={false} />);

    expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    expect(screen.getByText("list.empty")).toBeInTheDocument();
  });

  it("selectedIndex のカードにハイライト（data-selected）が付く", () => {
    const ghosts = [makeGhost("Reimu"), makeGhost("Marisa")];
    render(<GhostList {...baseProps} ghosts={ghosts} total={2} loading={false} selectedIndex={1} />);

    const cards = screen.getAllByTestId("ghost-card");
    expect(cards[0]).not.toHaveAttribute("data-selected");
    expect(cards[1]).toHaveAttribute("data-selected", "true");
  });
});

describe("GhostList - 空状態の描き分け", () => {
  it("検索クエリがあり0件のときは検索専用の空表示とクリアボタンを出す", () => {
    const onClearSearch = vi.fn();
    render(
      <GhostList {...baseProps} ghosts={[]} total={0} loading={false} searchQuery="foo" onClearSearch={onClearSearch} />,
    );

    expect(screen.getByTestId("empty-state")).toBeInTheDocument();
    expect(screen.getByText("list.emptySearch")).toBeInTheDocument();
    expect(screen.queryByText("list.empty")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("list.clearSearch"));
    expect(onClearSearch).toHaveBeenCalledTimes(1);
  });

  it("検索クエリが無く0件のときは通常の空表示（クリアボタンなし）", () => {
    render(<GhostList {...baseProps} ghosts={[]} total={0} loading={false} searchQuery="" />);

    expect(screen.getByText("list.empty")).toBeInTheDocument();
    expect(screen.queryByText("list.emptySearch")).not.toBeInTheDocument();
    expect(screen.queryByText("list.clearSearch")).not.toBeInTheDocument();
  });
});

describe("GhostList - 先読み判定", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function manyGhosts(count: number): GhostView[] {
    return Array.from({ length: count }, (_, i) => makeGhost(`G${i}`));
  }

  it("全件読込済みなら先読みを要求しない（先頭も末尾も、これ以上読むものがない）", () => {
    const onLoadMore = vi.fn();
    render(<GhostList {...baseProps} ghosts={manyGhosts(300)} total={300} loading={false} onLoadMore={onLoadMore} />);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it("読込済み範囲が先頭に達していて表示も先頭付近なら、先読みを要求しない", () => {
    const onLoadMore = vi.fn();
    render(<GhostList {...baseProps} ghosts={manyGhosts(840)} total={100_000} loading={false} onLoadMore={onLoadMore} />);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(onLoadMore).not.toHaveBeenCalled();
  });

  it("読込済み範囲の手前に未読込の行があり、表示がその端に近ければ先読みを要求する", () => {
    const onLoadMore = vi.fn();
    // 表示は先頭（startIndex=0）、読込済みは 50 以降 → 手前 50 行が未読込
    render(
      <GhostList {...baseProps} ghosts={manyGhosts(500)} total={100_000} loadedStart={50} loading={false} onLoadMore={onLoadMore} />,
    );

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(onLoadMore).toHaveBeenCalledWith(0);
  });

  it("読込済み範囲の先に未読込の行があり、表示がその端に近ければ先読みを要求する", () => {
    const onLoadMore = vi.fn();
    // 読込済みは先頭 90 行のみ。表示範囲の終端が端から 100 行以内に入る
    render(<GhostList {...baseProps} ghosts={manyGhosts(90)} total={100_000} loading={false} onLoadMore={onLoadMore} />);

    act(() => {
      vi.advanceTimersByTime(500);
    });

    expect(onLoadMore).toHaveBeenCalledWith(0);
  });
});

// 起動から一覧が見えるまでの計測（e2e/startup-render.perf.ts）は、件数表示に付けた Element Timing の
// 印を読む。印が消えると計測が黙って空になるため、仮想化の有無の両方の描画経路で縛る
describe("GhostList - 起動計測の印（Element Timing）", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", vi.fn(function () { return { observe: vi.fn(), disconnect: vi.fn() }; }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["仮想化しない", 2],
    ["仮想化する", 200],
  ])("%s一覧の件数表示に elementtiming=ghost-list が付く", (_label, total) => {
    const ghosts = Array.from({ length: Math.min(total, 50) }, (_, i) => makeGhost(`G${i}`));
    render(<GhostList {...baseProps} ghosts={ghosts} total={total} loading={false} />);
    expect(screen.getByText("list.count")).toHaveAttribute("elementtiming", "ghost-list");
  });
});
