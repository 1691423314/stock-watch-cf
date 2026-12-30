// 集成测试：node:sqlite 模拟 D1 + stub 行情 fetch，跑完整 API 路由。
import { test, before } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { handleApi } from "../lib/handler.js";

// --- D1 模拟层（prepare/bind/first/all/run/batch） ---
function fakeD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(readFileSync(new URL("../db/schema.sql", import.meta.url), "utf8"));
  const wrap = (sql, binds = []) => ({
    bind: (...b) => wrap(sql, b),
    first: async () => sqlite.prepare(sql).get(...binds) ?? null,
    all: async () => ({ results: sqlite.prepare(sql).all(...binds) }),
    run: async () => {
      const r = sqlite.prepare(sql).run(...binds);
      return { meta: { changes: Number(r.changes), last_row_id: Number(r.lastInsertRowid) } };
    },
    _sql: sql, _binds: binds,
  });
  return {
    prepare: (sql) => wrap(sql),
    batch: async (stmts) => {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
    _sqlite: sqlite,
  };
}

// --- 行情 stub：腾讯报价 GBK 文本（用 utf8 冒充，TextDecoder('gbk') 对 ASCII 无碍） ---
function quoteBody(name, code, price) {
  const f = new Array(35).fill("");
  f[1] = name; f[2] = code; f[3] = String(price); f[4] = String(price - 1);
  f[5] = String(price); f[6] = "1000"; f[30] = "20261230150000";
  f[31] = "1.00"; f[32] = "1.00"; f[33] = String(price + 1); f[34] = String(price - 2);
  f[0]="1"; return `v_x="${f.join("~")}";`;
}
before(() => {
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("qt.gtimg.cn")) {
      const symbol = u.split("q=")[1];
      return new Response(quoteBody("TestStock", symbol.slice(2), 10));
    }
    if (u.includes("push2.eastmoney.com/api/qt/clist")) {
      const asc = u.includes("po=0");
      const diff = [{ f12: "600519", f13: 1, f14: "贵州茅台", f2: 1500, f3: asc ? -5 : 5,
        f4: 10, f5: 100, f6: 1e8, f15: 1510, f16: 1480, f17: 1495, f18: 1490 }];
      return Response.json({ data: { diff } });
    }
    throw new Error(`unexpected fetch ${u}`);
  };
});

const req = (path, opts = {}) => new Request(`https://x.local${path}`, opts);
const post = (path, body, headers = {}) => req(path, {
  method: "POST", headers: { "Content-Type": "application/json", ...headers },
  body: JSON.stringify(body),
});

test("全 API 流程：加自选/列表/历史/交易/持仓/排行", async () => {
  const env = { DB: fakeD1(), ON_DEMAND_REFRESH: "0" };
  let r = await handleApi(post("/api/stocks", { symbol: "600519" }), env);
  assert.equal(r.status, 200);
  assert.equal((await r.json()).stock.symbol, "sh600519");

  r = await handleApi(req("/api/stocks"), env);
  const stocks = (await r.json()).stocks;
  assert.equal(stocks.length, 1);
  assert.equal(stocks[0].price, 10);
  assert.ok(stocks[0].hist_lows.all);

  r = await handleApi(req("/api/stocks/sh600519/history?hours=24"), env);
  assert.equal((await r.json()).points.length, 1);
  r = await handleApi(req("/api/history?symbol=600519&hours=24"), env); // 别名
  assert.equal(r.status, 200);

  r = await handleApi(post("/api/trades", {
    symbol: "600519", side: "buy", quantity: 100, price: 9,
    trade_date: "2026-12-29" }), env);
  assert.equal(r.status, 200);
  r = await handleApi(req("/api/portfolio"), env);
  const pf = await r.json();
  assert.equal(pf.summary.positions, 1);
  assert.equal(pf.summary.unrealized_pnl, 100); // (10-9)*100

  r = await handleApi(req("/api/rankings/today?board=a&limit=30"), env);
  const rank = await r.json();
  assert.equal(rank.gainers[0].symbol, "sh600519");
  assert.equal(rank.source, "eastmoney");

  r = await handleApi(req("/api/profile?symbol=00700"), env);
  assert.equal((await r.json()).supported, false); // 港股资料不支持，与原版一致
});

test("信号引擎：超卖自动模拟买入且幂等", async () => {
  const env = { DB: fakeD1(), ON_DEMAND_REFRESH: "0" };
  const sqlite = env.DB._sqlite;
  sqlite.prepare("INSERT INTO watchlist VALUES ('sh600519','茅台','2026-01-01')").run();
  const ins = sqlite.prepare(`INSERT INTO ticks
    (symbol, ts, quote_time, price) VALUES ('sh600519', ?, ?, ?)`);
  for (let i = 0; i < 40; i++) { // 持续下跌 -> RSI 0 超卖，末价 41.5
    const day = `2026-11-${String(1 + i).padStart(2, "0")}`.replace("2026-11-3", "2026-12-0");
    ins.run(`${day} 15:00:00`, day, 100 - i * 1.5);
  }
  let r = await handleApi(req("/api/signals"), env);
  assert.equal((await r.json()).signals[0].signal, "oversold");

  r = await handleApi(post("/api/signals/run", {}), env);
  const executed = (await r.json()).executed;
  assert.equal(executed.length, 1);
  assert.equal(executed[0].side, "buy");
  assert.equal(executed[0].quantity % 100, 0); // 整手
  assert.ok(executed[0].quantity * executed[0].price <= 5000); // 单票 ≤50%

  r = await handleApi(post("/api/signals/run", {}), env); // 幂等
  assert.equal((await r.json()).executed.length, 0);

  r = await handleApi(req("/api/signals/portfolio"), env);
  const vp = await r.json();
  assert.equal(vp.simulated, true);
  assert.equal(vp.positions.length, 1);
});

test("Agent 鉴权 503/401/200 与写保护", async () => {
  const base = { DB: fakeD1(), ON_DEMAND_REFRESH: "0" };
  let r = await handleApi(req("/api/agent/health"), base);
  assert.equal(r.status, 503); // 未设 token 禁用

  const env = { ...base, STOCK_WATCH_AGENT_TOKEN: "secret-token", ADMIN_TOKEN: "admin-token" };
  r = await handleApi(req("/api/agent/health"), env);
  assert.equal(r.status, 401);
  r = await handleApi(req("/api/agent/health", {
    headers: { Authorization: "Bearer secret-token" } }), env);
  assert.equal(r.status, 200);

  r = await handleApi(post("/api/stocks", { symbol: "600519" }), env);
  assert.equal(r.status, 401); // 写保护
  r = await handleApi(post("/api/stocks", { symbol: "600519" },
    { "X-Admin-Token": "admin-token" }), env);
  assert.equal(r.status, 200);
});
