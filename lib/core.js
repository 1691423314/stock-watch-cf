// 纯逻辑层：代码规范化 / 行情解析 / 指标 / 费用 / 持仓计算。
// 从 Python 版 app.py + signals.py 移植，行为保持一致；无 I/O，可单测。

export const POLL_SECONDS = 60;
export const HISTORY_DAYS_DEFAULT = 3650;
export const HISTORY_DAYS_MAX = 10000;

export function nowIso(date = new Date()) {
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  const p = (n) => String(n).padStart(2, "0");
  return `${bj.getUTCFullYear()}-${p(bj.getUTCMonth() + 1)}-${p(bj.getUTCDate())} ` +
    `${p(bj.getUTCHours())}:${p(bj.getUTCMinutes())}:${p(bj.getUTCSeconds())}`;
}
export function beijingParts(date = new Date()) {
  const bj = new Date(date.getTime() + 8 * 3600 * 1000);
  return { day: bj.getUTCDay(), minutes: bj.getUTCHours() * 60 + bj.getUTCMinutes() };
}
// 是否处于任一市场交易时段（北京时间粗判，用于按需刷新/Cron 省额度）
export function inTradingWindow(date = new Date()) {
  const { day, minutes } = beijingParts(date);
  if (day >= 1 && day <= 5 && minutes >= 9 * 60 + 15 && minutes <= 15 * 60 + 10) return true; // A股/港股
  if (day >= 1 && day <= 5 && minutes >= 21 * 60) return true; // 美股夜盘(冬令时近似)
  if (day >= 2 && day <= 6 && minutes <= 5 * 60) return true;
  return false;
}

export function formatDisplayTime(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  let m = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})\d{2}$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
  m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  m = s.match(/^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2})(?::\d{2})?/);
  if (m) return `${m[1]} ${m[2]}`;
  return s;
}

export function normalizeSymbol(raw) {
  const s = String(raw || "").trim();
  if (!s) throw new Error("请输入股票代码");
  const low = s.toLowerCase().replace(/ /g, "");
  if (/^(sh|sz|bj)/.test(low) && low.length >= 8 && /^\d+$/.test(low.slice(2))) return low.slice(0, 8);
  if (low.startsWith("hk")) {
    const digits = low.slice(2).replace(/\D/g, "");
    if (!digits) throw new Error("港股代码无效");
    return "hk" + digits.padStart(5, "0");
  }
  if (low.startsWith("us")) {
    const ticker = s.slice(2).replace(/[^A-Za-z0-9.\-]/g, "");
    if (!ticker) throw new Error("美股代码无效");
    return "us" + ticker.toUpperCase();
  }
  const digits = s.replace(/\D/g, "");
  const letters = s.replace(/[^A-Za-z.\-]/g, "");
  if (digits.length === 6 && !letters) {
    const first = digits[0];
    if ("569".includes(first)) return "sh" + digits;
    if ("0231".includes(first)) return "sz" + digits;
    if ("48".includes(first)) return "bj" + digits;
    return "sz" + digits;
  }
  if (digits && !letters && digits.length <= 5) return "hk" + digits.padStart(5, "0");
  if (letters && !digits) return "us" + letters.toUpperCase();
  throw new Error(`无法识别代码：${raw}（A股如 600519，港股如 00700，美股如 AAPL）`);
}
export const tencentCode = (symbol) => symbol;
export function marketLabel(symbol) {
  return { sh: "沪", sz: "深", bj: "北", hk: "港", us: "美" }[symbol.slice(0, 2)] || "";
}
export function displayCode(symbol) {
  return /^(sh|sz|bj|hk|us)/.test(symbol) ? symbol.slice(2) : symbol;
}
export const isAShare = (symbol) => /^(sh|sz|bj)/.test(symbol);

const num = (v) => {
  if (v === "" || v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
export function round(v, d = 2) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** d;
  return Math.round(v * f) / f;
}
export function numRound(v, d = 2) { const n = num(v); return n == null ? null : round(n, d); }
export function yi(v) {
  const n = numRound(v, 4);
  if (n == null) return null;
  if (Math.abs(n) >= 1e8) return `${(n / 1e8).toFixed(2)} 亿`;
  if (Math.abs(n) >= 1e4) return `${(n / 1e4).toFixed(2)} 万`;
  return n.toFixed(2);
}

// 腾讯实时报价：v_sh600519="1~贵州茅台~600519~价格~昨收~今开~...";
export function parseQuote(symbol, body) {
  if (!body.includes('="') || !body.includes("~")) throw new Error("行情返回为空");
  const payload = body.split('="', 2)[1].replace(/[";\n\r ]+$/, "");
  if (payload === "" || payload === "1") throw new Error("代码不存在");
  const f = payload.split("~");
  if (f.length < 6) throw new Error("行情格式异常");
  const price = num(f[3]) || 0;
  const prev = num(f[4]);
  let changeAmt = num(f[31]);
  let changePct = num(f[32]);
  if (price <= 0) throw new Error("暂无有效价格");
  if (changePct == null && prev > 0) {
    changePct = round((price - prev) / prev * 100, 2);
    changeAmt = round(price - prev, 4);
  }
  return {
    symbol, name: (f[1] || "").trim() || symbol, price, prev_close: prev,
    change_amt: changeAmt, change_pct: changePct, open: num(f[5]),
    high: num(f[33]), low: num(f[34]), volume: num(f[6]),
    quote_time: (f[30] || "").trim(), recorded_at: nowIso(),
  };
}

export function parseDailyBar(symbol, row) {
  if (!Array.isArray(row) || row.length < 5) return null;
  const date = String(row[0]).trim();
  const open = num(row[1]), close = num(row[2]), high = num(row[3]), low = num(row[4]);
  if (close == null || close <= 0) return null;
  return {
    symbol, ts: `${date} 15:00:00`, quote_time: date, price: close,
    prev_close: open, change_amt: round(close - open, 4),
    change_pct: open > 0 ? round((close - open) / open * 100, 2) : null,
    open, high, low, volume: num(row[5]),
  };
}

// ---------------------------------------------------------------- 指标
export function sma(closes, n) {
  if (n <= 0 || closes.length < n) return null;
  return closes.slice(-n).reduce((a, b) => a + b, 0) / n;
}
export function rsi(closes, period = 14) {
  if (period <= 0 || closes.length < period + 1) return null;
  const gains = [], losses = [];
  for (let i = 1; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    gains.push(Math.max(d, 0)); losses.push(Math.max(-d, 0));
  }
  let avgGain = gains.slice(0, period).reduce((a, b) => a + b, 0) / period;
  let avgLoss = losses.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < gains.length; i++) {
    avgGain = (avgGain * (period - 1) + gains[i]) / period;
    avgLoss = (avgLoss * (period - 1) + losses[i]) / period;
  }
  if (avgLoss === 0) return avgGain > 0 ? 100 : 50;
  return 100 - 100 / (1 + avgGain / avgLoss);
}
export function indicators(closesIn) {
  const closes = closesIn.map(Number).filter((c) => c > 0);
  const price = closes.length ? closes[closes.length - 1] : null;
  const r = rsi(closes, 14);
  const ma5 = sma(closes, 5), ma20 = sma(closes, 20), ma60 = sma(closes, 60);
  const prevMa5 = closes.length > 5 ? sma(closes.slice(0, -1), 5) : null;
  const prevMa20 = closes.length > 20 ? sma(closes.slice(0, -1), 20) : null;
  const golden = [ma5, ma20, prevMa5, prevMa20].every((v) => v != null) && prevMa5 <= prevMa20 && ma5 > ma20;
  const death = [ma5, ma20, prevMa5, prevMa20].every((v) => v != null) && prevMa5 >= prevMa20 && ma5 < ma20;
  let signal = "neutral", signalZh = "中性";
  if (r == null) [signal, signalZh] = ["insufficient", "数据不足"];
  else if (r <= 30) [signal, signalZh] = ["oversold", "超卖"];
  else if (r >= 70) [signal, signalZh] = ["overbought", "超买"];
  else if (golden) [signal, signalZh] = ["golden_cross", "金叉"];
  else if (death) [signal, signalZh] = ["death_cross", "死叉"];
  return {
    price: round(price, 4), rsi14: round(r, 2), ma5: round(ma5, 4),
    ma20: round(ma20, 4), ma60: round(ma60, 4),
    golden_cross: golden, death_cross: death,
    signal, signal_zh: signalZh, bars: closes.length,
  };
}

// ---------------------------------------------------------------- 虚拟账户规则
export const COMMISSION_RATE = 0.00025, COMMISSION_MIN = 5;
export const STAMP_RATE = 0.0005, SLIPPAGE = 0.0005;
export const STOP_LOSS_PCT = -8, MAX_POSITION_PCT = 0.5;
export function tradeFee(symbol, side, amount) {
  if (!isAShare(symbol)) return 0;
  let fee = Math.max(amount * COMMISSION_RATE, COMMISSION_MIN);
  if (side === "sell") fee += amount * STAMP_RATE;
  return round(fee, 2);
}

// 由成交记录推导持仓（加权平均成本）+ 已实现盈亏；超卖抛错。
// trades: [{symbol,name,side,quantity,price,trade_date?,signal_date?,fee?}]
export function calcPositions(trades, { withFee = false } = {}) {
  const bySym = {};
  for (const t of trades) {
    const sym = String(t.symbol || "");
    const st = bySym[sym] ||= {
      symbol: sym, name: t.name || "", qty: 0, cost: 0, realized: 0,
      buy_qty: 0, buy_amount: 0, sell_qty: 0, sell_amount: 0,
      first_buy: "", last_buy_date: "", trades: 0,
    };
    if (t.name && !st.name) st.name = t.name;
    const side = String(t.side || "").toLowerCase();
    const qty = Number(t.quantity) || 0, price = Number(t.price) || 0;
    const fee = withFee ? Number(t.fee) || 0 : 0;
    const date = String(t.trade_date || t.signal_date || "");
    st.trades += 1;
    if (side === "buy") {
      st.cost += qty * price + fee; st.qty += qty;
      st.buy_qty += qty; st.buy_amount += qty * price;
      if (!st.first_buy || date < st.first_buy) st.first_buy = date;
      st.last_buy_date = date;
    } else if (side === "sell") {
      if (st.qty <= 1e-12) throw new Error(`${displayCode(sym)} 无可卖持仓`);
      const sellQty = Math.min(qty, st.qty);
      const avg = st.cost / st.qty;
      st.realized += (price - avg) * sellQty - fee;
      st.cost -= avg * sellQty; st.qty -= sellQty;
      st.sell_qty += sellQty; st.sell_amount += sellQty * price;
      if (st.qty < 1e-9) { st.qty = 0; st.cost = 0; }
    } else throw new Error("side 只能是 buy 或 sell");
  }
  return bySym;
}

// 常量时间比较（token）
export function timingSafeEqual(a, b) {
  const ea = new TextEncoder().encode(String(a)), eb = new TextEncoder().encode(String(b));
  let diff = ea.length ^ eb.length;
  const len = Math.max(ea.length, eb.length);
  for (let i = 0; i < len; i++) diff |= (ea[i % ea.length] || 0) ^ (eb[i % eb.length] || 0);
  return diff === 0 && ea.length > 0;
}
