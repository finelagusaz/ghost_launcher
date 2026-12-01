import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import {
  Badge,
  Button,
  Card,
  Text,
  Tooltip,
  makeStyles,
  mergeClasses,
  tokens,
} from "@fluentui/react-components";
import { PlayRegular } from "@fluentui/react-icons";
import { getSourceFolderLabel } from "../lib/ghostLaunchUtils";
import { formatErrorDetail, type CaughtError } from "../lib/errorMessages";
import { applyKeyColorAlpha } from "../lib/keyColorAlpha";
import { thumbnailUrl } from "../lib/thumbnailUrl";
import { launchGhost } from "../lib/sspClient";
import { useLauncherToasts } from "../hooks/useLauncherToasts";
import type { GhostView } from "../types";

interface Props {
  ghost: GhostView;
  sspPath: string;
  // キーボード選択中のハイライト対象か
  selected?: boolean;
}

const useStyles = makeStyles({
  card: {
    padding: "12px 16px",
    borderRadius: tokens.borderRadiusLarge,
    border: `1px solid ${tokens.colorNeutralStroke1}`,
    backgroundColor: tokens.colorNeutralBackground1,
    boxShadow: tokens.shadow4,
    display: "flex",
    flexDirection: "column",
    gap: "8px",
    transitionDuration: tokens.durationNormal,
    transitionProperty: "background-color, box-shadow",
    transitionTimingFunction: tokens.curveEasyEase,
    // hover は「操作できる」合図（＝一時的・中立）。selected のブランド印とは種類が
    // 違うため、浮き（影）ではなく中立色の淡い塗りに留め、両者を混同させない
    ":hover": {
      backgroundColor: tokens.colorNeutralBackground1Hover,
    },
  },
  // キーボード選択中の行。色だけに頼らないよう、選択背景（明度差）＋左端アクセントバー
  // （形状の手がかり）＋ブランド枠で示す。hover 時も card 側の hover 背景に上書きされない
  // よう選択背景とアクセントを維持する
  cardSelected: {
    border: `1px solid ${tokens.colorBrandStroke1}`,
    backgroundColor: tokens.colorNeutralBackground1Selected,
    boxShadow: `${tokens.shadow4}, inset 3px 0 0 0 ${tokens.colorBrandStroke1}`,
    // hover しても起動対象の見た目（選択背景＋アクセント）を維持し、浮きも出さない
    ":hover": {
      backgroundColor: tokens.colorNeutralBackground1Selected,
      boxShadow: `${tokens.shadow4}, inset 3px 0 0 0 ${tokens.colorBrandStroke1}`,
    },
  },
  row: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) auto",
    gap: "16px",
    alignItems: "center",
    "@media (max-width: 600px)": {
      gridTemplateColumns: "1fr",
      gap: "12px",
      alignItems: "stretch",
    },
  },
  info: {
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    gap: "8px",
  },
  name: {
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    overflow: "hidden",
  },
  meta: {
    display: "flex",
    alignItems: "center",
    gap: "8px",
    minWidth: 0,
    overflow: "hidden",
    color: tokens.colorNeutralForeground3,
  },
  sourceBadge: {
    flexShrink: 0,
  },
  metaText: {
    whiteSpace: "nowrap",
    textOverflow: "ellipsis",
    overflow: "hidden",
    minWidth: 0,
  },
  launchButton: {
    flexShrink: 0,
    "@media (max-width: 600px)": {
      width: "100%",
    },
  },
  error: {
    color: tokens.colorPaletteRedForeground1,
  },
  content: {
    display: "flex",
    flexDirection: "row",
    alignItems: "center",
    gap: "12px",
    minWidth: 0,
  },
  overlay: {
    position: "fixed",
    pointerEvents: "none" as const,
    zIndex: 10000,
    animationName: {
      from: { opacity: 0 },
      to: { opacity: 1 },
    },
    animationDuration: tokens.durationNormal,
    animationTimingFunction: tokens.curveEasyEase,
    animationFillMode: "forwards",
    boxShadow: tokens.shadow16,
  },
  thumbnailRounded: {
    borderRadius: tokens.borderRadiusXLarge,
  },
});

const overlayMaxSize: React.CSSProperties = { maxHeight: "50vh", maxWidth: "40vw" };

// テキストが溢れているときだけ Tooltip を表示するヘルパー
const TruncatedText = memo(function TruncatedText({
  content,
  className,
  weight,
  testId,
}: {
  content: string;
  className?: string;
  weight?: "regular" | "medium" | "semibold" | "bold";
  testId?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const [isTruncated, setIsTruncated] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const check = () => setIsTruncated(el.scrollWidth > el.clientWidth);
    check();
    const observer = new ResizeObserver(check);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const text = (
    <Text ref={ref} className={className} weight={weight} data-testid={testId}>
      {content}
    </Text>
  );

  if (!isTruncated) return text;

  return (
    <Tooltip content={content} relationship="label">
      {text}
    </Tooltip>
  );
});

// KeyColor 透過: 左上ピクセルをキーカラーとして透明化する canvas コンポーネント
const ThumbnailCanvas = memo(function ThumbnailCanvas({ src, className }: { src: string; className?: string }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    let cancelled = false;
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      if (cancelled) return;
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      ctx.drawImage(img, 0, 0);
      try {
        const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
        applyKeyColorAlpha(imageData.data);
        ctx.putImageData(imageData, 0, 0);
      } catch {
        // CORS 等で getImageData が失敗した場合はそのまま表示
      }
    };
    img.src = src;
    return () => { cancelled = true; };
  }, [src]);
  return <canvas ref={canvasRef} className={className} style={overlayMaxSize} />;
});

export const GhostCard = memo(function GhostCard({ ghost, sspPath, selected }: Props) {
  const styles = useStyles();
  const { t } = useTranslation();
  const { notifySuccess } = useLauncherToasts();
  const [launching, setLaunching] = useState(false);
  // 文言は描画時に組み立てる（言語を切り替えたら表示中のエラーも切り替わる）
  const [error, setError] = useState<CaughtError | null>(null);
  const [showOverlay, setShowOverlay] = useState(false);
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sourceFolderLabel = ghost.source !== "ssp" ? getSourceFolderLabel(ghost.source) : null;

  // カーソルがカード内にあるか。表示の遅延はカードに入って最初の 1 回だけ始める
  const hoveringRef = useRef(false);

  // 入りの検出に onMouseEnter を使わない。止まったカーソルの下へカードが差し込まれる（検索で
  // 一覧が入れ替わる）と、ブラウザは差し込まれた要素へ mouseover だけを送り、外れた要素からの
  // mouseout を送らない。React の onMouseEnter は mouseout 側で組み立てられるため発火せず、
  // その後カード内で動かしても入ったことにならない。カード内の mouseover は必ず届く
  const handleMouseOver = useCallback(() => {
    if (hoveringRef.current) return;
    hoveringRef.current = true;
    hoverTimerRef.current = setTimeout(() => setShowOverlay(true), 150);
  }, []);

  const handleMouseLeave = useCallback(() => {
    hoveringRef.current = false;
    if (hoverTimerRef.current) {
      clearTimeout(hoverTimerRef.current);
      hoverTimerRef.current = null;
    }
    setShowOverlay(false);
  }, []);

  useEffect(() => {
    return () => {
      if (hoverTimerRef.current) clearTimeout(hoverTimerRef.current);
    };
  }, []);

  const handleLaunch = async () => {
    setLaunching(true);
    setError(null);
    try {
      await launchGhost(sspPath, ghost);
      notifySuccess(t("card.launchSuccess", { name: ghost.name }));
    } catch (e) {
      setError({ cause: e });
    } finally {
      setLaunching(false);
    }
  };

  const metaContent = ghost.craftman
    ? `${ghost.directory_name} | ${ghost.craftman}`
    : ghost.directory_name;

  const thumbnailSrc = ghost.thumbnail_path ? thumbnailUrl(ghost.thumbnail_path) : null;

  const overlayPositionStyle: React.CSSProperties = {
    bottom: ghost.thumbnail_kind === "surface" ? 0 : "20px",
    right: ghost.thumbnail_kind === "surface" ? 0 : "20px",
  };

  const shouldRoundCorners = ghost.thumbnail_kind !== "surface";
  const roundedClass = shouldRoundCorners ? styles.thumbnailRounded : undefined;

  return (
    <Card
      className={mergeClasses(styles.card, selected && styles.cardSelected)}
      appearance="outline"
      data-selected={selected ? "true" : undefined}
      onMouseOver={handleMouseOver}
      onMouseLeave={handleMouseLeave}
    >
      <div className={styles.row}>
        <div className={styles.content}>
          <div className={styles.info}>
            <TruncatedText
              weight="semibold"
              content={ghost.name}
              className={styles.name}
              testId="ghost-name"
            />
            <div className={styles.meta}>
              {sourceFolderLabel && (
                <Badge appearance="outline" className={styles.sourceBadge}>
                  {sourceFolderLabel}
                </Badge>
              )}
              <TruncatedText content={metaContent} className={styles.metaText} />
            </div>
          </div>
        </div>
        <Button
          className={styles.launchButton}
          icon={<PlayRegular />}
          appearance="outline"
          onClick={handleLaunch}
          disabled={launching}
          data-testid="launch-button"
        >
          {launching ? t("card.launching") : t("card.launch")}
        </Button>
      </div>
      {error && (
        <Text role="alert" className={styles.error}>
          {t("card.launchError", { detail: formatErrorDetail(error.cause, t) })}
        </Text>
      )}
      {showOverlay && thumbnailSrc && createPortal(
        <div className={styles.overlay} style={overlayPositionStyle} data-testid="thumbnail-overlay">
          {Boolean(ghost.thumbnail_use_self_alpha) ? (
            <img src={thumbnailSrc} alt="" className={roundedClass} style={overlayMaxSize} />
          ) : (
            <ThumbnailCanvas src={thumbnailSrc} className={roundedClass} />
          )}
        </div>,
        document.body
      )}
    </Card>
  );
});
