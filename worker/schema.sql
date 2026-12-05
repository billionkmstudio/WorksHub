CREATE TABLE IF NOT EXISTS items (
  id        TEXT PRIMARY KEY,
  url       TEXT UNIQUE,
  source    TEXT NOT NULL DEFAULT 'web',
  title     TEXT NOT NULL DEFAULT '',
  summary   TEXT NOT NULL DEFAULT '',
  text      TEXT NOT NULL DEFAULT '',
  note      TEXT NOT NULL DEFAULT '',
  category  TEXT NOT NULL DEFAULT '未分類',
  tags      TEXT NOT NULL DEFAULT '[]',
  ai        INTEGER NOT NULL DEFAULT 0,
  saved_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_items_saved ON items (saved_at DESC);

-- 自訂分類（Worker 第一次用會自動起表同填預設，呢度只係記錄結構）
CREATE TABLE IF NOT EXISTS categories (
  name TEXT PRIMARY KEY,
  pos  INTEGER NOT NULL DEFAULT 0
);

-- 收藏（痛點／靈感）跨裝置同步（Worker 第一次用會自動起表）
CREATE TABLE IF NOT EXISTS favorites (
  id       TEXT PRIMARY KEY,
  kind     TEXT NOT NULL,
  day      TEXT NOT NULL DEFAULT '',
  saved_at TEXT NOT NULL,
  item     TEXT NOT NULL
);
