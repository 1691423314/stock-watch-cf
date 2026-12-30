#!/usr/bin/env python3
"""把 Python 版 stock-watch 的 SQLite 库（约 150MB）转成 D1 导入 SQL 分片。

用法（Ben 把数据库文件传过来后执行）：
  python3 scripts/import_sqlite_to_d1.py --input prices.db --out import-out
  # tick 瘦身（默认）：最近 90 天保留全部分钟 tick，更早的每天只留最后一笔
  python3 scripts/import_sqlite_to_d1.py --input prices.db --tick-days 30
  python3 scripts/import_sqlite_to_d1.py --input prices.db --daily-only   # 只留日收盘
  python3 scripts/import_sqlite_to_d1.py --input prices.db --keep-all     # 全量迁移
  # 生成后直接导入远程 D1（需先 wrangler login，且已创建 stock-watch-db）：
  python3 scripts/import_sqlite_to_d1.py --input prices.db --execute

产物：import-out/00-schema.sql、01-watchlist.sql、02-ticks-001.sql ...、
      manifest.json（含每片行数与 wrangler 导入命令）。全部 INSERT OR IGNORE，
      重复导入安全。D1 免费版 5GB / 写 10 万行每天——全量 150MB tick 可能
      超过单日写额度，分几天导入或用瘦身选项，见 README。
"""
from __future__ import annotations

import argparse
import json
import sqlite3
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TABLES = {  # 表 -> 列（与 db/schema.sql 一致；源库缺表则跳过）
    "watchlist": ["symbol", "name", "added_at"],
    "history_meta": ["symbol", "status", "fetched_at", "days", "bars", "message"],
    "trades": ["id", "symbol", "name", "side", "quantity", "price",
               "trade_date", "note", "created_at"],
    "signal_account": ["id", "initial_cash", "cash", "created_at"],
    "signal_trades": ["id", "symbol", "name", "side", "quantity", "price",
                      "fee", "reason", "signal_date", "created_at"],
}
TICK_COLS = ["symbol", "ts", "quote_time", "price", "prev_close", "change_amt",
             "change_pct", "open", "high", "low", "volume"]
ROWS_PER_INSERT = 100


def sql_value(v) -> str:
    if v is None:
        return "NULL"
    if isinstance(v, (int, float)):
        return repr(v)
    return "'" + str(v).replace("'", "''") + "'"


class ChunkWriter:
    """按大小分片写 INSERT 语句。"""

    def __init__(self, out_dir: Path, prefix: str, table: str, cols: list[str],
                 chunk_bytes: int):
        self.out_dir, self.prefix, self.table, self.cols = out_dir, prefix, table, cols
        self.chunk_bytes = chunk_bytes
        self.files: list[dict] = []
        self._fh = None
        self._size = 0
        self._rows = 0
        self._total = 0

    def _open_next(self):
        if self._fh:
            self._fh.close()
            self.files.append({"file": self._name, "rows": self._rows})
        self._name = f"{self.prefix}-{len(self.files) + 1:03d}.sql"
        self._fh = open(self.out_dir / self._name, "w", encoding="utf-8")
        self._size = 0
        self._rows = 0

    def write_rows(self, rows: list[tuple]):
        if not rows:
            return
        values = ",".join(
            "(" + ",".join(sql_value(v) for v in row) + ")" for row in rows)
        stmt = (f"INSERT OR IGNORE INTO {self.table} ({','.join(self.cols)}) "
                f"VALUES {values};\n")
        if self._fh is None or (self._size > 0
                                 and self._size + len(stmt.encode()) > self.chunk_bytes):
            self._open_next()
        self._fh.write(stmt)
        self._size += len(stmt.encode())
        self._rows += len(rows)
        self._total += len(rows)

    def close(self) -> tuple[list[dict], int]:
        if self._fh:
            self._fh.close()
            self.files.append({"file": self._name, "rows": self._rows})
            self._fh = None
        return self.files, self._total


def dump_table(conn, out_dir, prefix, table, cols, chunk_bytes, where="", params=()):
    existing = {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}
    if not existing:
        print(f"  跳过 {table}（源库无此表）")
        return [], 0
    use_cols = [c for c in cols if c in existing]
    writer = ChunkWriter(out_dir, prefix, table, use_cols, chunk_bytes)
    cur = conn.execute(
        f"SELECT {','.join(use_cols)} FROM {table} {where} ORDER BY rowid", params)
    while True:
        rows = cur.fetchmany(ROWS_PER_INSERT)
        if not rows:
            break
        writer.write_rows(rows)
    files, total = writer.close()
    print(f"  {table}: {total} 行 -> {len(files)} 片")
    return files, total


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--input", required=True, help="源 SQLite 数据库文件")
    ap.add_argument("--out", default=str(ROOT / "import-out"), help="输出目录")
    ap.add_argument("--tick-days", type=int, default=90,
                    help="保留全量 tick 的最近天数（更早每天留一笔），默认 90")
    ap.add_argument("--daily-only", action="store_true", help="tick 只留每日最后一笔")
    ap.add_argument("--keep-all", action="store_true", help="tick 全量迁移不瘦身")
    ap.add_argument("--chunk-mb", type=float, default=8, help="每片 SQL 大小上限 MB")
    ap.add_argument("--db-name", default="stock-watch-db", help="D1 数据库名")
    ap.add_argument("--execute", action="store_true",
                    help="生成后逐片执行 wrangler d1 execute --remote 导入")
    args = ap.parse_args()

    src = Path(args.input)
    if not src.is_file():
        print(f"找不到数据库文件: {src}", file=sys.stderr)
        return 1
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)
    chunk_bytes = int(args.chunk_mb * 1024 * 1024)

    conn = sqlite3.connect(f"file:{src}?mode=ro", uri=True)
    print(f"源库 {src} ({src.stat().st_size / 1e6:.1f} MB)")

    schema = (ROOT / "db" / "schema.sql").read_text(encoding="utf-8")
    (out_dir / "00-schema.sql").write_text(schema, encoding="utf-8")
    manifest = {"db_name": args.db_name, "source": str(src),
                "files": [{"file": "00-schema.sql", "rows": 0}], "tables": {}}

    order = [("01", "watchlist"), ("02", "history_meta"), ("03", "trades"),
             ("04", "signal_account"), ("05", "signal_trades")]
    for prefix, table in order:
        files, total = dump_table(conn, out_dir, f"{prefix}-{table}", table,
                                  TABLES[table], chunk_bytes)
        manifest["files"] += files
        manifest["tables"][table] = total

    # ticks：瘦身策略
    total_ticks = conn.execute("SELECT COUNT(*) FROM ticks").fetchone()[0] \
        if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ticks'").fetchone() else 0
    if args.keep_all:
        where, params, mode = "", (), "keep-all"
    elif args.daily_only:
        where = ("WHERE id IN (SELECT MAX(id) FROM ticks "
                 "GROUP BY symbol, substr(ts,1,10))")
        params, mode = (), "daily-only"
    else:
        where = ("WHERE ts >= date('now', ?) OR id IN (SELECT MAX(id) FROM ticks "
                 "GROUP BY symbol, substr(ts,1,10))")
        params, mode = (f"-{args.tick_days} days",), f"tick-days={args.tick_days}"
    print(f"  ticks 源库共 {total_ticks} 行，模式 {mode}")
    files, kept = dump_table(conn, out_dir, "06-ticks", "ticks", TICK_COLS,
                             chunk_bytes, where=where, params=params)
    manifest["files"] += files
    manifest["tables"]["ticks"] = kept
    manifest["ticks_source_rows"] = total_ticks
    manifest["ticks_mode"] = mode
    conn.close()

    manifest["commands"] = [
        f"wrangler d1 execute {args.db_name} --remote --file={out_dir}/{f['file']}"
        for f in manifest["files"]]
    (out_dir / "manifest.json").write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")
    total_rows = sum(manifest["tables"].values())
    print(f"完成：{len(manifest['files'])} 片，共 {total_rows} 行 -> {out_dir}")
    if total_rows > 100_000:
        print("注意：D1 免费版每天写额度 10 万行，全量导入需分几天执行，"
              "或改用 --daily-only / 更小的 --tick-days。")

    if args.execute:
        for f in manifest["files"]:
            cmd = ["wrangler", "d1", "execute", args.db_name, "--remote",
                   f"--file={out_dir}/{f['file']}"]
            print("+", " ".join(cmd))
            subprocess.run(cmd, check=True)
        print("远程导入完成。")
    else:
        print("未执行导入。确认后逐片运行 manifest.json 里的 commands，"
              "或加 --execute 自动导入。")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
