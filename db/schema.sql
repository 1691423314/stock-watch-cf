-- stock-watch Cloudflare D1 schema（与 Python 版 SQLite 表结构一致，可直接迁移）
CREATE TABLE IF NOT EXISTS watchlist (
    symbol TEXT PRIMARY KEY,
    name TEXT NOT NULL DEFAULT '',
    added_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS ticks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    ts TEXT NOT NULL,
    quote_time TEXT NOT NULL DEFAULT '',
    price REAL NOT NULL,
    prev_close REAL,
    change_amt REAL,
    change_pct REAL,
    open REAL,
    high REAL,
    low REAL,
    volume REAL,
    UNIQUE(symbol, quote_time)
);
CREATE INDEX IF NOT EXISTS idx_ticks_symbol_ts ON ticks(symbol, ts);
CREATE INDEX IF NOT EXISTS idx_ticks_symbol_id ON ticks(symbol, id DESC);
CREATE TABLE IF NOT EXISTS history_meta (
    symbol TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'none',
    fetched_at TEXT NOT NULL DEFAULT '',
    days INTEGER NOT NULL DEFAULT 0,
    bars INTEGER NOT NULL DEFAULT 0,
    message TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
    quantity REAL NOT NULL,
    price REAL NOT NULL,
    trade_date TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_trades_symbol_date ON trades(symbol, trade_date, id);
CREATE TABLE IF NOT EXISTS signal_account (
    id INTEGER PRIMARY KEY CHECK(id = 1),
    initial_cash REAL NOT NULL,
    cash REAL NOT NULL,
    created_at TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS signal_trades (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    symbol TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    side TEXT NOT NULL CHECK(side IN ('buy', 'sell')),
    quantity REAL NOT NULL,
    price REAL NOT NULL,
    fee REAL NOT NULL DEFAULT 0,
    reason TEXT NOT NULL DEFAULT '',
    signal_date TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT '',
    UNIQUE(symbol, signal_date, side)
);
CREATE INDEX IF NOT EXISTS idx_signal_trades_symbol
    ON signal_trades(symbol, signal_date, id);
