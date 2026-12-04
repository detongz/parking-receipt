import { DatabaseSync } from 'node:sqlite'

export function openDatabase(path: string) {
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;
    PRAGMA secure_delete = ON;
    CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, wechat_id TEXT UNIQUE NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), expires INTEGER NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS merchants (id TEXT PRIMARY KEY, name TEXT NOT NULL, aliases TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS settings (
      id INTEGER PRIMARY KEY CHECK(id = 1), min_cents INTEGER NOT NULL, benefit_minutes INTEGER NOT NULL,
      daily_limit INTEGER NOT NULL, receipt_max_hours INTEGER NOT NULL
    ) STRICT;
    INSERT OR IGNORE INTO settings VALUES (1, 3000, 120, 2, 24);
    CREATE TABLE IF NOT EXISTS pos_orders (
      merchant_id TEXT NOT NULL REFERENCES merchants(id), order_no TEXT NOT NULL, cents INTEGER NOT NULL,
      purchased_at INTEGER NOT NULL, state TEXT NOT NULL CHECK(state IN ('paid','void')),
      PRIMARY KEY (merchant_id, order_no)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), plate TEXT NOT NULL,
      exact TEXT UNIQUE NOT NULL, fingerprint TEXT NOT NULL, preview BLOB, ocr TEXT,
      merchant_id TEXT REFERENCES merchants(id), order_no TEXT, cents INTEGER, purchased_at INTEGER,
      submitted INTEGER NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','issued','rejected')),
      reason TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS receipts_user ON receipts(user_id, submitted DESC);
    CREATE INDEX IF NOT EXISTS receipts_time ON receipts(submitted);
    CREATE INDEX IF NOT EXISTS receipts_queue ON receipts(status, submitted);
    CREATE TABLE IF NOT EXISTS vouchers (
      id TEXT PRIMARY KEY, receipt_id TEXT UNIQUE NOT NULL REFERENCES receipts(id),
      merchant_id TEXT NOT NULL REFERENCES merchants(id), order_no TEXT NOT NULL, plate TEXT NOT NULL,
      issued_day TEXT NOT NULL, issued_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, minutes INTEGER NOT NULL,
      UNIQUE(merchant_id, order_no)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS vouchers_plate_day ON vouchers(plate, issued_day);
    CREATE TABLE IF NOT EXISTS exits (
      event_id TEXT PRIMARY KEY, plate TEXT NOT NULL, voucher_id TEXT REFERENCES vouchers(id),
      state TEXT NOT NULL CHECK(state IN ('reserved','used','released','empty')),
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS active_voucher_exit ON exits(voucher_id)
      WHERE state IN ('reserved','used');
    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY, action TEXT NOT NULL, entity TEXT NOT NULL, detail TEXT NOT NULL, at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rate_limits (key TEXT PRIMARY KEY, hits INTEGER NOT NULL, expires INTEGER NOT NULL) STRICT;
  `)
  return db
}

export function transaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = action()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}
