// TS 専用型（フロントエンド固有）

export type ThumbnailKind = "surface" | "thumbnail" | "";

export type SortOrder = "name" | "recent" | "frequency" | "random";

/** DB クエリ結果。一覧の描画と起動に使う列だけを持つ（検索用 _lower 列群などは SELECT しない） */
export interface GhostView {
  name: string;
  craftman: string;
  directory_name: string;
  path: string;
  source: string;
  thumbnail_path: string;
  thumbnail_use_self_alpha: boolean;
  thumbnail_kind: ThumbnailKind;
  ghost_identity_key: string;
}
