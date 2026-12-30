// D1 数据层：自选/历史/交易/信号虚拟账户。env.DB 为 D1 绑定。
import {
  nowIso, formatDisplayTime, normalizeSymbol, displayCode, marketLabel,
  indicators, calcPositions, tradeFee, isAShare, round,
  COMMISSION_RATE, SLIPPAGE, STOP_LOSS_PCT, MAX_POSITION_PCT,
  HISTORY_DAYS_DEFAULT, HISTORY_DAYS_MAX, inTradingWindow,
} from "./core.js";
import { fetchQuote, fetchDailyKlines } from "./market.js";

const all = async (db, sql, ...binds) => (await db.prepare(sql).bind(...binds).all()).results || [];
const first = (db, sql, ...binds) => db.prepare(sql).bind(...binds).first();
const run = (db, sql, ...binds) => db.prepare(sql).bind(...binds).run();

export async function ensureSignalTables(db, initialCash = 10000) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS signal_account (
      id INTEGER PRIMARY KEY CHECK(id = 1), initial_cash REAL NOT NULL,
      cash REAL NOT NULL, created_at TEXT NOT NULL DEFAULT '')`),
    db.prepare(`CREATE TABLE IF NOT EXISTS signal_trades (
      id INTEGER PRIMARY KEY AUTOINCREMENT, symbol TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '', side TEXT NOT NULL CHECK(side IN ('buy','sell')),
      quantity REAL NOT NULL, price REAL NOT NULL, fee REAL NOT NULL DEFAULT 0,
      reason TEXT NOT NULL DEFAULT '', signal_date TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT '', UNIQUE(symbol, signal_date, side))`),
    db.prepare("INSERT OR IGNORE INTO signal_account(id, initial_cash, cash) VALUES (1, ?, ?)")
      .bind(initialCash, initialCash),
  ]);
}

async function upsertTick(db, q) {
  await db.batch([
    db.prepare("UPDATE watchlist SET name=? WHERE symbol=?").bind(q.name, q.symbol),
    db.prepare(`INSERT OR IGNORE INTO ticks
      (symbol, ts, quote_time, price, prev_close, change_amt, change_pct, open, high, low, volume)
      VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
      .bind(q.symbol, q.recorded_at, q.quote_time || q.recorded_at, q.price,
        q.prev_close, q.change_amt, q.change_pct, q.open, q.high, q.low, q.volume),
  ]);
}

// 记录全部自选股最新价（Cron Worker 与按需刷新共用）。返回成功数。
export async function recordAll(db) {
  const rows = await all(db, "SELECT symbol FROM watchlist ORDER BY added_at");
  let ok = 0;
  for (const { symbol } of rows) {
    try { await upsertTick(db, await fetchQuote(symbol)); ok++; }
    catch (e) { console.log(`[recorder] ${symbol} ${e.message}`); }
  }
  return ok;
}

// 按需刷新：交易时段内、最新 tick 超过 55 秒才抓，避免每次打开都打行情接口。
export async function maybeRefresh(db, env = {}) {
  if (env.ON_DEMAND_REFRESH === "0" || !inTradingWindow()) return false;
  const row = await first(db, "SELECT MAX(ts) AS latest FROM ticks");
  const latest = row?.latest;
  if (latest) {
    const ageMs = Date.parse(nowIso().replace(" ", "T") + "+08:00") -
      Date.parse(String(latest).replace(" ", "T") + "+08:00");
    if (ageMs < 55000) return false;
  }
  await recordAll(db);
  return true;
}

// ---------------------------------------------------------------- 自选列表
const HIST_WINDOWS = [["1m", "近1月", 30], ["6m", "近半年", 182], ["1y", "近1年", 365],
  ["3y", "近3年", 1095], ["5y", "近5年", 1825], ["all", "全部", 0]];

function historyStatusPayload(meta, points) {
  if (!meta || meta.status === "none") return {
    status: "none", label: "未拉取", fetched_at: "", days: 0, bars: 0,
    message: "尚未拉取日线历史", has_history: false, points, interval: "1d",
  };
  const days = Number(meta.days) || 0;
  let label = { fetching: "拉取中", done: "已拉取", error: "拉取失败" }[meta.status] || meta.status;
  if (meta.status === "done" && days) {
    if (days >= 3000) label = "已拉取全部日线";
    else if (days >= 365) label = `已拉取约 ${round(days / 365, 1)} 年日线`;
    else label = `已拉取 ${days} 天日线`;
  }
  return {
    status: meta.status, label, fetched_at: meta.fetched_at, days,
    bars: Number(meta.bars) || 0, message: meta.message || "",
    has_history: meta.status === "done" && Number(meta.bars) > 0,
    points, interval: "1d",
  };
}

async function histWindows(db, symbol) {
  // 一条 SQL 算全部窗口极值（原 Python 版每窗口 3 条查询，这里合并省 D1 读行数）
  const lowExpr = "CASE WHEN low IS NOT NULL AND low > 0 THEN low ELSE price END";
  const highExpr = "CASE WHEN high IS NOT NULL AND high > 0 THEN high ELSE price END";
  const cols = ["COUNT(*) AS points"];
  const binds = [];
  for (const [key, , days] of HIST_WINDOWS) {
    if (days > 0) {
      const cutoff = new Date(Date.now() + 8 * 3600e3 - days * 86400e3)
        .toISOString().slice(0, 19).replace("T", " ");
      cols.push(`MIN(CASE WHEN ts >= ? THEN ${lowExpr} END) AS low_${key}`,
        `MAX(CASE WHEN ts >= ? THEN ${highExpr} END) AS high_${key}`,
        `SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS bars_${key}`);
      binds.push(cutoff, cutoff, cutoff);
    } else {
      cols.push(`MIN(${lowExpr}) AS low_${key}`, `MAX(${highExpr}) AS high_${key}`,
        `COUNT(*) AS bars_${key}`);
    }
  }
  const row = await first(db, `SELECT ${cols.join(",")} FROM ticks WHERE symbol=?`, ...binds, symbol) || {};
  const windows = {};
  for (const [key, label, days] of HIST_WINDOWS) {
    windows[key] = {
      key, label, days, price: row[`low_${key}`] ?? null, at: "",
      high: row[`high_${key}`] ?? null, high_at: "", bars: Number(row[`bars_${key}`]) || 0,
    };
  }
  // 全部窗口极值发生时间（前端展示史低/史高日期）
  for (const [field, expr, val] of [["at", lowExpr, windows.all.price],
                                    ["high_at", highExpr, windows.all.high]]) {
    if (val != null) {
      const at = await first(db,
        `SELECT quote_time, ts FROM ticks WHERE symbol=? AND (${expr})=? ORDER BY ts ASC LIMIT 1`,
        symbol, val);
      if (at) windows.all[field] = formatDisplayTime(at.quote_time || at.ts);
    }
  }
  return { points: Number(row.points) || 0, windows };
}

export async function stockPayload(db) {
  const watch = await all(db, "SELECT * FROM watchlist ORDER BY added_at");
  const latestRows = await all(db, `SELECT t.* FROM ticks t JOIN
    (SELECT symbol, MAX(id) AS max_id FROM ticks GROUP BY symbol) x ON t.id = x.max_id`);
  const latest = Object.fromEntries(latestRows.map((r) => [r.symbol, r]));
  const metas = Object.fromEntries(
    (await all(db, "SELECT * FROM history_meta")).map((r) => [r.symbol, r]));
  const items = [];
  for (const row of watch) {
    const symbol = row.symbol, tick = latest[symbol];
    const { points, windows } = await histWindows(db, symbol);
    items.push({
      symbol, code: displayCode(symbol), market: marketLabel(symbol),
      name: row.name || symbol, added_at: row.added_at,
      price: tick?.price ?? null, prev_close: tick?.prev_close ?? null,
      change_amt: tick?.change_amt ?? null, change_pct: tick?.change_pct ?? null,
      open: tick?.open ?? null, high: tick?.high ?? null, low: tick?.low ?? null,
      volume: tick?.volume ?? null,
      quote_time: tick ? formatDisplayTime(tick.quote_time) : "",
      recorded_at: tick ? formatDisplayTime(tick.ts) : "",
      points,
      hist_low: windows.all.price, hist_low_at: windows.all.at,
      hist_high: windows.all.high, hist_high_at: windows.all.high_at,
      hist_lows: windows,
      history: historyStatusPayload(metas[symbol], points),
    });
  }
  return items;
}

export async function addStock(db, raw) {
  const symbol = normalizeSymbol(raw);
  const quote = await fetchQuote(symbol);
  await run(db, "INSERT OR REPLACE INTO watchlist(symbol, name, added_at) VALUES (?,?,?)",
    symbol, quote.name, nowIso());
  await upsertTick(db, quote);
  return (await stockPayload(db)).find((i) => i.symbol === symbol);
}

export async function removeStock(db, symbol) {
  await db.batch([
    db.prepare("DELETE FROM watchlist WHERE symbol=?").bind(symbol),
    db.prepare("DELETE FROM ticks WHERE symbol=?").bind(symbol),
    db.prepare("DELETE FROM history_meta WHERE symbol=?").bind(symbol),
  ]);
}

async function requireWatch(db, symbol) {
  const row = await first(db, "SELECT * FROM watchlist WHERE symbol=?", symbol);
  if (!row) { const e = new Error("未在观察列表中"); e.status = 404; throw e; }
  return row;
}

export async function history(db, symbol, hours = 24) {
  hours = Math.max(1, Math.min(hours, 24 * HISTORY_DAYS_MAX));
  const row = await requireWatch(db, symbol);
  const cutoff = hours >= 24 * HISTORY_DAYS_MAX ? "1970-01-01 00:00:00"
    : new Date(Date.now() + 8 * 3600e3 - hours * 3600e3).toISOString().slice(0, 19).replace("T", " ");
  let points, interval = "tick";
  if (hours >= 24 * 7) {
    // 长周期按日聚合（当日最后一笔），SQL 内完成，避免拉全部 tick
    const rows = await all(db, `SELECT substr(ts,1,10) AS day, price, change_pct, volume
      FROM ticks WHERE symbol=? AND ts>=? AND id IN
        (SELECT MAX(id) FROM ticks WHERE symbol=? AND ts>=? GROUP BY substr(ts,1,10))
      ORDER BY day`, symbol, cutoff, symbol, cutoff);
    points = rows.map((r) => ({
      t: `${r.day} 15:00:00`, quote_time: r.day, price: r.price,
      change_pct: r.change_pct, volume: r.volume,
    }));
    interval = "1d";
  } else {
    const rows = await all(db, `SELECT ts, quote_time, price, change_pct, volume
      FROM ticks WHERE symbol=? AND ts>=? ORDER BY ts LIMIT 20000`, symbol, cutoff);
    points = rows.map((r) => ({
      t: r.ts, quote_time: r.quote_time, price: r.price,
      change_pct: r.change_pct, volume: r.volume,
    }));
  }
  return {
    symbol, code: displayCode(symbol), market: marketLabel(symbol),
    name: row.name, points, interval,
  };
}

export async function dailyCloses(db, symbol, limit = 250) {
  const rows = await all(db, `SELECT substr(ts,1,10) AS day, price FROM ticks
    WHERE symbol=? AND id IN (SELECT MAX(id) FROM ticks WHERE symbol=?
      GROUP BY substr(ts,1,10)) ORDER BY day DESC LIMIT ?`, symbol, symbol, limit);
  return rows.reverse().map((r) => [r.day, Number(r.price)]);
}

export async function dailyChanges(db, symbol, days = 30) {
  days = Math.max(5, Math.min(days, HISTORY_DAYS_MAX));
  const row = await requireWatch(db, symbol);
  const closes = await dailyCloses(db, symbol, days + 1);
  const items = [];
  for (let i = 1; i < closes.length; i++) {
    const [day, price] = closes[i], [prevDay, prev] = closes[i - 1];
    if (!prev) continue;
    const amt = round(price - prev, 4);
    items.push({
      date: day, price, prev_date: prevDay, prev_close: prev,
      change_amt: amt, change_pct: round((price - prev) / prev * 100, 2),
      dir: amt > 0 ? "up" : amt < 0 ? "down" : "flat",
    });
  }
  items.reverse();
  return {
    symbol, code: displayCode(symbol), market: marketLabel(symbol), name: row.name,
    days, count: items.length,
    up: items.filter((x) => x.dir === "up").length,
    down: items.filter((x) => x.dir === "down").length,
    flat: items.filter((x) => x.dir === "flat").length,
    items, note: "每个交易日收盘相对前一交易日收盘；无行情日已跳过", time: nowIso(),
  };
}

async function setHistoryMeta(db, symbol, meta) {
  await run(db, `INSERT INTO history_meta(symbol, status, fetched_at, days, bars, message)
    VALUES (?,?,?,?,?,?) ON CONFLICT(symbol) DO UPDATE SET status=excluded.status,
    fetched_at=excluded.fetched_at, days=excluded.days, bars=excluded.bars,
    message=excluded.message`,
    symbol, meta.status, meta.fetched_at || "", meta.days || 0, meta.bars || 0, meta.message || "");
}

export async function backfillHistory(db, symbol, days = HISTORY_DAYS_DEFAULT) {
  days = Math.max(5, Math.min(days, HISTORY_DAYS_MAX));
  await requireWatch(db, symbol);
  await setHistoryMeta(db, symbol, { status: "fetching", days, message: `拉取中（日线 · 约 ${days} 天）…` });
  try {
    const bars = await fetchDailyKlines(symbol, days);
    let inserted = 0;
    // 多行 INSERT 分批写入，控制单请求语句数（D1 batch）
    for (let i = 0; i < bars.length; i += 500) {
      const stmts = [];
      for (let j = i; j < Math.min(i + 500, bars.length); j += 50) {
        const chunk = bars.slice(j, j + 50);
        const placeholders = chunk.map(() => "(?,?,?,?,?,?,?,?,?,?,?)").join(",");
        const binds = chunk.flatMap((b) => [b.symbol, b.ts, b.quote_time, b.price,
          b.prev_close, b.change_amt, b.change_pct, b.open, b.high, b.low, b.volume]);
        stmts.push(db.prepare(`INSERT OR IGNORE INTO ticks
          (symbol, ts, quote_time, price, prev_close, change_amt, change_pct, open, high, low, volume)
          VALUES ${placeholders}`).bind(...binds));
      }
      const results = await db.batch(stmts);
      inserted += results.reduce((n, r) => n + (r.meta?.changes || 0), 0);
    }
    const lows = bars.map((b) => b.low).filter((v) => v > 0);
    const histLow = lows.length ? Math.min(...lows) : Math.min(...bars.map((b) => b.price));
    const span = `${bars[0].quote_time} ~ ${bars[bars.length - 1].quote_time}`;
    const message = `已拉取 ${bars.length} 根日 K（${span}），新增 ${inserted} 条；区间史低 ${histLow}`;
    await setHistoryMeta(db, symbol, {
      status: "done", fetched_at: nowIso(), days, bars: bars.length, message });
    const cnt = await first(db, "SELECT COUNT(*) AS n FROM ticks WHERE symbol=?", symbol);
    return {
      symbol, status: "done", fetched_at: nowIso(), days, bars: bars.length,
      inserted, points: Number(cnt?.n) || 0, message,
      from: bars[0].quote_time, to: bars[bars.length - 1].quote_time,
      interval: "1d", hist_low: histLow,
    };
  } catch (e) {
    await setHistoryMeta(db, symbol, {
      status: "error", fetched_at: nowIso(), days, message: e.message });
    throw e;
  }
}

export async function historyStatus(db, symbol) {
  await requireWatch(db, symbol);
  const meta = await first(db, "SELECT * FROM history_meta WHERE symbol=?", symbol);
  const cnt = await first(db, "SELECT COUNT(*) AS n FROM ticks WHERE symbol=?", symbol);
  return historyStatusPayload(meta, Number(cnt?.n) || 0);
}

// ---------------------------------------------------------------- 手动交易/持仓
export async function listTrades(db, symbol = null) {
  const rows = symbol
    ? await all(db, "SELECT * FROM trades WHERE symbol=? ORDER BY trade_date DESC, id DESC", symbol)
    : await all(db, "SELECT * FROM trades ORDER BY trade_date DESC, id DESC");
  return rows.map((r) => ({
    id: Number(r.id), symbol: r.symbol, code: displayCode(r.symbol),
    market: marketLabel(r.symbol), name: r.name, side: r.side,
    quantity: Number(r.quantity), price: Number(r.price),
    amount: round(Number(r.quantity) * Number(r.price), 2),
    trade_date: r.trade_date, note: r.note, created_at: r.created_at,
  }));
}

export async function addTrade(db, raw, { side, quantity, price, tradeDate, note = "" }) {
  side = String(side || "").trim().toLowerCase();
  if (side !== "buy" && side !== "sell") throw new Error("方向请选买入或卖出");
  if (!(quantity > 0)) throw new Error("数量必须大于 0");
  if (!(price > 0)) throw new Error("价格必须大于 0");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(tradeDate || "")) throw new Error("日期格式应为 YYYY-MM-DD");
  const symbol = normalizeSymbol(raw);
  let name = "";
  try { name = (await fetchQuote(symbol)).name || ""; } catch { /* 名称可选 */ }
  const existing = await all(db,
    "SELECT * FROM trades WHERE symbol=? ORDER BY trade_date ASC, id ASC", symbol);
  calcPositions([...existing, { symbol, name, side, quantity, price, trade_date: tradeDate }]);
  if (!name) {
    const w = await first(db, "SELECT name FROM watchlist WHERE symbol=?", symbol);
    name = w?.name || "";
  }
  const res = await run(db, `INSERT INTO trades
    (symbol, name, side, quantity, price, trade_date, note, created_at)
    VALUES (?,?,?,?,?,?,?,?)`, symbol, name, side, quantity, price, tradeDate, note || "", nowIso());
  return {
    id: Number(res.meta?.last_row_id), symbol, code: displayCode(symbol),
    name, side, quantity, price, trade_date: tradeDate, note: note || "",
  };
}

export async function deleteTrade(db, id) {
  const res = await run(db, "DELETE FROM trades WHERE id=?", id);
  if (!res.meta?.changes) { const e = new Error("记录不存在"); e.status = 404; throw e; }
}

async function latestPrice(db, symbol) {
  const w = await first(db, "SELECT name FROM watchlist WHERE symbol=?", symbol);
  const tick = await first(db,
    "SELECT price FROM ticks WHERE symbol=? ORDER BY quote_time DESC, id DESC LIMIT 1", symbol);
  if (tick?.price != null) return [Number(tick.price), w?.name || ""];
  try {
    const q = await fetchQuote(symbol);
    return [Number(q.price), q.name || w?.name || ""];
  } catch { return [null, w?.name || ""]; }
}

export async function portfolioPayload(db) {
  const rows = await all(db, "SELECT * FROM trades ORDER BY trade_date ASC, id ASC");
  const raw = rows.length ? calcPositions(rows) : {};
  const positions = [];
  let totalCost = 0, totalMv = 0, totalUnreal = 0, totalRealized = 0;
  for (const [sym, st] of Object.entries(raw)) {
    totalRealized += st.realized;
    const qty = st.qty, cost = st.cost, avg = qty > 1e-12 ? cost / qty : 0;
    const [curPx, liveName] = await latestPrice(db, sym);
    const mv = curPx != null && qty > 0 ? curPx * qty : null;
    const unreal = curPx != null && qty > 0 ? (curPx - avg) * qty : null;
    if (qty > 1e-12) {
      totalCost += cost;
      if (mv != null) totalMv += mv;
      if (unreal != null) totalUnreal += unreal;
    }
    positions.push({
      symbol: sym, code: displayCode(sym), market: marketLabel(sym),
      name: st.name || liveName || displayCode(sym),
      quantity: round(qty, 4), avg_cost: qty > 0 ? round(avg, 4) : null,
      cost_amount: qty > 0 ? round(cost, 2) : 0,
      current_price: round(curPx, 4),
      market_value: round(mv, 2), unrealized_pnl: round(unreal, 2),
      unrealized_pct: curPx != null && avg > 0 && qty > 0
        ? round((curPx - avg) / avg * 100, 2) : null,
      realized_pnl: round(st.realized, 2), first_buy: st.first_buy,
      buy_qty: round(st.buy_qty, 4), sell_qty: round(st.sell_qty, 4),
      open: qty > 1e-12,
    });
  }
  positions.sort((a, b) => (a.open === b.open ? a.code.localeCompare(b.code) : a.open ? -1 : 1));
  const totalPnl = totalUnreal + totalRealized;
  return {
    ok: true, time: nowIso(),
    summary: {
      positions: positions.filter((p) => p.open).length,
      cost_amount: round(totalCost, 2), market_value: round(totalMv, 2),
      unrealized_pnl: round(totalUnreal, 2), realized_pnl: round(totalRealized, 2),
      total_pnl: round(totalPnl, 2),
      total_pnl_pct: totalCost > 0 ? round(totalPnl / totalCost * 100, 2) : null,
    },
    positions,
  };
}

// ---------------------------------------------------------------- 信号/虚拟账户
export async function computeSignals(db) {
  const watch = await all(db, "SELECT symbol, name FROM watchlist ORDER BY added_at");
  const out = [];
  for (const { symbol, name } of watch) {
    const closes = await dailyCloses(db, symbol, 250);
    out.push({
      symbol, name: name || "", date: closes.length ? closes[closes.length - 1][0] : "",
      ...indicators(closes.map(([, c]) => c)),
    });
  }
  return out;
}

export async function runSignalEngine(db, { initialCash = 10000, now = "" } = {}) {
  await ensureSignalTables(db, initialCash);
  const acct = await first(db, "SELECT initial_cash, cash FROM signal_account WHERE id=1");
  const initial = Number(acct.initial_cash);
  let cash = Number(acct.cash);
  const loadPositions = async () => calcPositions(
    await all(db, "SELECT * FROM signal_trades ORDER BY signal_date, id"), { withFee: true });
  let positions = await loadPositions();
  const executed = [];
  for (const sig of await computeSignals(db)) {
    const { symbol, date: sdate, price } = sig;
    if (!sdate || !price) continue;
    const held = positions[symbol];
    const heldQty = held?.qty || 0;
    let side = null, reason = "";
    if (heldQty <= 0 && sig.signal === "oversold") {
      side = "buy"; reason = `RSI超卖 ${sig.rsi14}`;
    } else if (heldQty > 0 && sdate > (held.last_buy_date || "")) {
      const avg = held.cost / heldQty;
      const pnlPct = avg > 0 ? (price - avg) / avg * 100 : 0;
      if (pnlPct <= STOP_LOSS_PCT) { side = "sell"; reason = `止损 ${pnlPct.toFixed(1)}%`; }
      else if (sig.signal === "overbought") { side = "sell"; reason = `RSI超买 ${sig.rsi14}`; }
      else if (sig.death_cross) { side = "sell"; reason = "MA5下穿MA20"; }
    }
    if (!side) continue;
    const dup = await first(db,
      "SELECT 1 AS x FROM signal_trades WHERE symbol=? AND signal_date=? AND side=?",
      symbol, sdate, side);
    if (dup) continue;
    let qty, fill, fee;
    if (side === "buy") {
      fill = round(price * (1 + SLIPPAGE), 4);
      const budget = Math.min(cash, initial * MAX_POSITION_PCT);
      const lot = isAShare(symbol) ? 100 : 1;
      qty = Math.floor(budget / (fill * (1 + COMMISSION_RATE)) / lot) * lot;
      if (qty < lot) continue;
      fee = tradeFee(symbol, side, qty * fill);
      if (qty * fill + fee > cash) {
        qty -= lot;
        if (qty < lot) continue;
        fee = tradeFee(symbol, side, qty * fill);
      }
      cash -= qty * fill + fee;
    } else {
      fill = round(price * (1 - SLIPPAGE), 4);
      qty = heldQty;
      fee = tradeFee(symbol, side, qty * fill);
      cash += qty * fill - fee;
    }
    const res = await run(db, `INSERT OR IGNORE INTO signal_trades
      (symbol, name, side, quantity, price, fee, reason, signal_date, created_at)
      VALUES (?,?,?,?,?,?,?,?,?)`,
      symbol, sig.name, side, qty, fill, fee, reason, sdate, now || nowIso());
    if (res.meta?.changes) {
      executed.push({
        symbol, name: sig.name, side, quantity: qty, price: fill, fee,
        reason, signal_date: sdate, simulated: true,
      });
      positions = await loadPositions();
    }
  }
  await run(db, "UPDATE signal_account SET cash=? WHERE id=1", round(cash, 2));
  return executed;
}

export async function virtualPortfolio(db, initialCash = 10000) {
  await ensureSignalTables(db, initialCash);
  const acct = await first(db, "SELECT initial_cash, cash FROM signal_account WHERE id=1");
  const initial = Number(acct.initial_cash), cash = Number(acct.cash);
  const signals = Object.fromEntries((await computeSignals(db)).map((s) => [s.symbol, s]));
  const raw = calcPositions(
    await all(db, "SELECT * FROM signal_trades ORDER BY signal_date, id"), { withFee: true });
  const positions = [];
  let marketValue = 0, unrealized = 0, realized = 0;
  for (const symbol of Object.keys(raw).sort()) {
    const st = raw[symbol];
    realized += st.realized;
    if (st.qty <= 0) continue;
    const avg = st.cost / st.qty;
    const cur = signals[symbol]?.price ?? null;
    const mv = cur != null ? cur * st.qty : null;
    const unreal = cur != null ? (cur - avg) * st.qty : null;
    if (mv != null) marketValue += mv;
    if (unreal != null) unrealized += unreal;
    positions.push({
      symbol, name: st.name, quantity: st.qty, avg_cost: round(avg, 4),
      current_price: cur, market_value: round(mv, 2),
      unrealized_pnl: round(unreal, 2),
      unrealized_pct: cur != null && avg > 0 ? round((cur - avg) / avg * 100, 2) : null,
      realized_pnl: round(st.realized, 2),
    });
  }
  const trades = (await all(db, `SELECT id, symbol, name, side, quantity, price, fee,
    reason, signal_date FROM signal_trades ORDER BY signal_date DESC, id DESC LIMIT 100`))
    .map((r) => ({ ...r, id: Number(r.id), simulated: true }));
  const equity = cash + marketValue;
  return {
    simulated: true, note: "信号虚拟账户（模拟成交，非真实交易）",
    initial_cash: initial, cash: round(cash, 2),
    market_value: round(marketValue, 2), equity: round(equity, 2),
    unrealized_pnl: round(unrealized, 2), realized_pnl: round(realized, 2),
    total_pnl: round(equity - initial, 2),
    total_pnl_pct: initial > 0 ? round((equity - initial) / initial * 100, 2) : null,
    positions, trades,
  };
}
