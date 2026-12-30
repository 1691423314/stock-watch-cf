import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSymbol, parseQuote, rsi, indicators, tradeFee, calcPositions,
} from "../lib/core.js";

test("normalizeSymbol 与 Python 版一致", () => {
  assert.equal(normalizeSymbol("600519"), "sh600519");
  assert.equal(normalizeSymbol("000001"), "sz000001");
  assert.equal(normalizeSymbol("00700"), "hk00700");
  assert.equal(normalizeSymbol("AAPL"), "usAAPL");
  assert.equal(normalizeSymbol("sh600519"), "sh600519");
  assert.equal(normalizeSymbol("hk700"), "hk00700");
  assert.throws(() => normalizeSymbol(""));
});

test("parseQuote 解析腾讯报价", () => {
  const f = new Array(35).fill("");
  f[1] = "贵州茅台"; f[2] = "600519"; f[3] = "1500.00"; f[4] = "1490.00";
  f[5] = "1495.00"; f[6] = "12345"; f[30] = "20261230150000";
  f[31] = "10.00"; f[32] = "0.67"; f[33] = "1510.00"; f[34] = "1480.00";
  const q = parseQuote("sh600519", `v_sh600519="${["1",...f.slice(1)].join("~")}";`);
  assert.equal(q.name, "贵州茅台");
  assert.equal(q.price, 1500);
  assert.equal(q.change_pct, 0.67);
  assert.equal(q.quote_time, "20261230150000");
});

test("RSI 已知值与极值（对照 Python signals.py 测试）", () => {
  const closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42,
    45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00, 46.03, 46.41,
    46.22, 45.64, 46.21, 46.25, 45.71, 46.45, 45.78, 45.35, 44.03, 44.18,
    44.22, 44.57, 43.42, 42.66, 43.13];
  assert.ok(Math.abs(rsi(closes.slice(0, 15)) - 70.46) < 0.1, `rsi=${rsi(closes.slice(0, 15))}`);
  assert.equal(rsi(Array.from({ length: 30 }, (_, i) => 100 + i)), 100);
  assert.equal(rsi(Array.from({ length: 30 }, (_, i) => 100 - i)), 0);
  assert.equal(rsi(Array(30).fill(50)), 50);
  assert.equal(rsi([1, 2, 3]), null);
});

test("indicators 超卖/超买标签", () => {
  const down = Array.from({ length: 40 }, (_, i) => 100 - i * 1.5);
  assert.equal(indicators(down).signal, "oversold");
  const up = Array.from({ length: 40 }, (_, i) => 50 + i * 1.5);
  assert.equal(indicators(up).signal, "overbought");
  assert.equal(indicators([1, 2]).signal, "insufficient");
});

test("tradeFee A股费用规则", () => {
  assert.equal(tradeFee("sh600519", "buy", 10000), 5); // 最低佣金
  assert.equal(tradeFee("sh600519", "sell", 100000), 25 + 50);
  assert.equal(tradeFee("usAAPL", "buy", 10000), 0);
});

test("calcPositions 加权成本与超卖报错", () => {
  const pos = calcPositions([
    { symbol: "sh600519", side: "buy", quantity: 100, price: 10, trade_date: "2026-01-01" },
    { symbol: "sh600519", side: "buy", quantity: 100, price: 12, trade_date: "2026-01-02" },
    { symbol: "sh600519", side: "sell", quantity: 100, price: 15, trade_date: "2026-01-03" },
  ]);
  assert.equal(pos.sh600519.qty, 100);
  assert.equal(pos.sh600519.realized, 400); // (15-11)*100
  assert.throws(() => calcPositions([
    { symbol: "sz000001", side: "sell", quantity: 100, price: 10 },
  ]), /无可卖持仓/);
});
