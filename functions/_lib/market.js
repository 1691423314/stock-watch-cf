// 行情抓取：腾讯实时/日K（主）+ 东财估值/公司/财务/公告/排行 + 新浪排行兜底。
// Workers fetch 实现；腾讯接口返回 GBK，用 TextDecoder('gbk') 解码。
import {
  normalizeSymbol, parseQuote, parseDailyBar, displayCode, marketLabel,
  numRound, yi, nowIso, HISTORY_DAYS_MAX,
} from "./core.js";

const UA = { "User-Agent": "Mozilla/5.0 (compatible; stock-watch/1.0)" };
const EM_HEADERS = {
  "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
  Accept: "application/json,text/plain,*/*",
  "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
  Referer: "https://quote.eastmoney.com/",
};

async function fetchText(url, headers = UA) {
  const resp = await fetch(url, { headers });
  if (!resp.ok) throw new Error(`HTTP ${resp.status} ${url.split("?")[0]}`);
  return resp;
}
async function httpJson(url, headers = EM_HEADERS) {
  const resp = await fetchText(url, headers);
  return JSON.parse(await resp.text());
}

export async function fetchQuote(symbol) {
  const resp = await fetchText(`https://qt.gtimg.cn/q=${symbol}`);
  const text = new TextDecoder("gbk").decode(await resp.arrayBuffer());
  return parseQuote(symbol, text);
}

async function fetchDailyChunk(code, end = "", count = 800) {
  count = Math.max(1, Math.min(count, 800));
  const param = end ? `${code},day,,${end},${count},qfq` : `${code},day,,,${count},qfq`;
  const payload = await httpJson(
    `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${param}`, UA);
  if (payload.code != null && payload.code !== 0)
    throw new Error(`历史接口返回异常：${payload.msg || payload.code}`);
  const data = (payload.data || {})[code] || {};
  return data.qfqday || data.day || [];
}

export async function fetchDailyKlines(symbol, days = 3650) {
  days = Math.max(5, Math.min(days, HISTORY_DAYS_MAX));
  const startKey = new Date(Date.now() + 8 * 3600e3 - days * 86400e3)
    .toISOString().slice(0, 10);
  const byDate = new Map();
  let cursorEnd = "", emptyRounds = 0;
  for (let i = 0; i < 40; i++) {
    const rows = await fetchDailyChunk(symbol, cursorEnd, 800);
    if (!rows.length) { if (++emptyRounds >= 2) break; continue; }
    emptyRounds = 0;
    let oldest = null;
    for (const row of rows) {
      const bar = parseDailyBar(symbol, row);
      if (!bar || bar.quote_time < startKey) continue;
      byDate.set(bar.quote_time, bar);
      if (!oldest || bar.quote_time < oldest) oldest = bar.quote_time;
    }
    if (!oldest || oldest <= startKey) break;
    const nextEnd = new Date(Date.parse(oldest) - 86400e3).toISOString().slice(0, 10);
    if (cursorEnd && nextEnd >= cursorEnd) break;
    cursorEnd = nextEnd;
  }
  const out = [...byDate.keys()].sort().map((k) => byDate.get(k));
  if (!out.length) throw new Error("未获取到日线历史，可能代码不支持或暂无数据");
  return out;
}

// ---------------------------------------------------------------- 东财资料
export function eastmoneyCodes(symbol) {
  const m = symbol.match(/^(sz|sh|bj)(\d{6})/);
  if (!m) return null;
  const [, market, code] = m;
  return { secid: `${market === "sh" ? 1 : 0}.${code}`, f10: `${market.toUpperCase()}${code}`, code6: code };
}

async function fetchValuationTencent(symbol) {
  const resp = await fetchText(`https://qt.gtimg.cn/q=${symbol}`);
  const text = new TextDecoder("gbk").decode(await resp.arrayBuffer());
  if (!text.includes('="')) throw new Error("报价为空");
  const f = text.split('="', 2)[1].replace(/[";\n\r ]+$/, "").split("~");
  const at = (i) => numRound(f[i], 4);
  const mcap = at(45), fcap = at(44);
  return {
    price: at(3), change_pct: at(32), pe: at(39) || at(52), pb: at(46),
    turnover: at(38),
    market_cap: mcap != null ? `${mcap.toFixed(2)} 亿` : null,
    float_cap: fcap != null ? `${fcap.toFixed(2)} 亿` : null,
    total_shares: yi(at(73)), float_shares: yi(at(72)),
    bps: null, roe: null, revenue: null, revenue_yoy: null, profit_yoy: null,
  };
}

async function fetchValuation(secid, symbol) {
  const fields = "f57,f58,f43,f169,f170,f46,f44,f45,f168,f47,f48,f60,f116,f117,f167,f162,f92,f173,f183,f184,f185,f84,f85";
  try {
    const data = (await httpJson(
      `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&ut=fa5fd1943c7b386f172d6893dbfba10b&fields=${fields}`)).data || {};
    if (!Object.keys(data).length) throw new Error("empty");
    const px = (v) => { const n = numRound(v, 4); return n == null ? null : Math.round(n) / 100; };
    const scaled = (v) => { let n = numRound(v, 2); if (n != null && Math.abs(n) > 50) n = Math.round(n) / 100; return n; };
    let turn = numRound(data.f168, 2);
    if (turn != null && turn > 100) turn = Math.round(turn) / 100;
    return {
      price: px(data.f43), change_pct: px(data.f170),
      pe: scaled(data.f162), pb: scaled(data.f167), turnover: turn,
      market_cap: yi(data.f116), float_cap: yi(data.f117),
      total_shares: yi(data.f84), float_shares: yi(data.f85),
      bps: numRound(data.f92, 3), roe: numRound(data.f173, 2),
      revenue: yi(data.f183), revenue_yoy: numRound(data.f184, 2),
      profit_yoy: numRound(data.f185, 2),
    };
  } catch (e) {
    if (symbol) return fetchValuationTencent(symbol);
    throw e;
  }
}

async function fetchCompany(f10) {
  const data = await httpJson(
    `https://emweb.securities.eastmoney.com/PC_HSF10/CompanySurvey/CompanySurveyAjax?code=${f10}`);
  const jb = data.jbzl || {};
  return {
    name: jb.gsmc || "", abbr: jb.agjc || "", industry: jb.sshy || jb.sszjhhy || "",
    market: jb.ssjys || "", chairman: jb.dsz || "", ceo: jb.zjl || "",
    website: jb.gswz || "", employees: jb.gyrs || "", capital: jb.zczb || "",
    address: jb.zcdz || "", main_business: "",
  };
}

async function fetchFinancials(f10, limit = 4) {
  const data = await httpJson(
    `https://emweb.securities.eastmoney.com/PC_HSF10/NewFinanceAnalysis/ZYZBAjaxNew?type=0&code=${f10}`);
  return (data.data || []).slice(0, Math.max(1, Math.min(limit, 8))).map((row) => ({
    period: row.REPORT_DATE_NAME || row.REPORT_TYPE || "",
    report_date: (row.REPORT_DATE || "").slice(0, 10),
    eps: numRound(row.EPSJB, 3), bps: numRound(row.BPS, 3), roe: numRound(row.ROEJQ, 2),
    revenue: yi(row.TOTALOPERATEREVE), revenue_yoy: numRound(row.TOTALOPERATEREVETZ, 2),
    net_profit: yi(row.PARENTNETPROFIT), net_profit_yoy: numRound(row.PARENTNETPROFITTZ, 2),
    gross_margin: yi(row.MLR),
  }));
}

async function fetchNews(code6, limit = 6) {
  const out = [];
  try {
    const data = await httpJson(
      `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=${limit}&page_index=1&ann_type=A&stock_list=${code6}&f_node=0&s_node=0`);
    for (const item of ((data.data || {}).list || []).slice(0, limit)) {
      const art = item.art_code || "";
      out.push({
        type: "announcement", title: item.title_ch || item.title || "",
        date: (item.notice_date || item.display_time || "").slice(0, 19),
        source: (item.columns || [])[0]?.column_name || "公告",
        url: art ? `https://data.eastmoney.com/notices/detail/${code6}/${art}.html` : "",
      });
    }
  } catch { /* 公告失败不阻断 */ }
  try {
    const param = JSON.stringify({
      uid: "", keyword: code6, type: ["cmsArticleWebOld"], client: "web",
      clientType: "web", clientVersion: "curr",
      param: { cmsArticleWebOld: { searchScope: "default", sort: "default", pageIndex: 1, pageSize: limit } },
    });
    const resp = await fetchText(
      `https://search-api-web.eastmoney.com/search/jsonp?cb=jQuery&param=${encodeURIComponent(param)}`,
      { "User-Agent": "Mozilla/5.0 (compatible; stock-watch/1.1)" });
    const text = await resp.text();
    const payload = JSON.parse(text.slice(text.indexOf("(") + 1, text.lastIndexOf(")")));
    for (const a of ((payload.result || {}).cmsArticleWebOld || []).slice(0, limit)) {
      out.push({
        type: "news", title: String(a.title || "").replace(/<[^>]+>/g, ""),
        date: a.date || "", source: a.mediaName || "资讯", url: a.url || "",
      });
    }
  } catch { /* 资讯失败不阻断 */ }
  const seen = new Set(), uniq = [];
  for (const item of out) {
    if (!item.title || seen.has(item.title)) continue;
    seen.add(item.title); uniq.push(item);
  }
  return uniq.slice(0, limit + 4);
}

export async function stockProfile(symbol) {
  const codes = eastmoneyCodes(symbol);
  if (!codes) return {
    ok: false, symbol, supported: false,
    error: "财务/资讯目前仅支持 A 股（沪/深/北）",
  };
  const [companyR, valuationR, financialsR, newsR] = await Promise.allSettled([
    fetchCompany(codes.f10), fetchValuation(codes.secid, symbol),
    fetchFinancials(codes.f10), fetchNews(codes.code6),
  ]);
  const errors = [];
  const pick = (r, label, fallback) => {
    if (r.status === "fulfilled") return r.value;
    errors.push(`${label}: ${r.reason?.message || r.reason}`);
    return fallback;
  };
  const company = pick(companyR, "公司资料", {});
  const valuation = pick(valuationR, "估值", {});
  const financials = pick(financialsR, "财务", []);
  const news = pick(newsR, "资讯", []);
  if (financials.length) {
    const latest = financials[0];
    valuation.roe ??= latest.roe;
    valuation.revenue ??= latest.revenue;
    valuation.revenue_yoy ??= latest.revenue_yoy;
    valuation.profit_yoy ??= latest.net_profit_yoy;
  }
  return {
    ok: true, symbol, supported: true, code: displayCode(symbol),
    market: marketLabel(symbol), company, valuation, financials, news,
    errors, source: "eastmoney+tencent", fetched_at: nowIso(),
  };
}

// ---------------------------------------------------------------- 涨跌榜
export const RANK_BOARDS = {
  a: { label: "沪深京 A 股", fs: "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23,m:0+t:81+s:2048", sina: "hs_a" },
  hs: { label: "沪深 A 股", fs: "m:0+t:6,m:0+t:80,m:1+t:2,m:1+t:23", sina: "hs_a" },
  cyb: { label: "创业板", fs: "m:0+t:80", sina: "cyb" },
  kcb: { label: "科创板", fs: "m:1+t:23", sina: "kcb" },
  bj: { label: "北交所", fs: "m:0+t:81+s:2048", sina: "bj_a" },
};
const RANK_FIELDS = "f12,f13,f14,f2,f3,f4,f5,f6,f15,f16,f17,f18";

export function codeToSymbol(code, marketId) {
  const digits = String(code).replace(/\D/g, "").padStart(6, "0").slice(-6);
  const mid = marketId === "" || marketId == null ? null : Number(marketId);
  if (mid === 1) return "sh" + digits;
  if (mid === 0) return ("48".includes(digits[0]) ? "bj" : "sz") + digits;
  return normalizeSymbol(digits);
}
function rankRow(item) {
  const code = String(item.f12 || "").trim();
  if (!/^\d+$/.test(code)) return null;
  let symbol;
  try { symbol = codeToSymbol(code, item.f13); } catch { return null; }
  const price = numRound(item.f2, 4), pct = numRound(item.f3, 2);
  if (price == null && pct == null) return null;
  return {
    symbol, code: displayCode(symbol), market: marketLabel(symbol),
    name: String(item.f14 || "").trim() || code, price, change_pct: pct,
    change_amt: numRound(item.f4, 4), volume: numRound(item.f5, 0),
    amount: numRound(item.f6, 2), amount_label: yi(item.f6),
    high: numRound(item.f15, 4), low: numRound(item.f16, 4),
    open: numRound(item.f17, 4), prev_close: numRound(item.f18, 4),
  };
}
function sinaRankRow(item) {
  let sym = String(item.symbol || "").trim().toLowerCase();
  const code = String(item.code || "").trim();
  try {
    if (!/^(sh|sz|bj)/.test(sym)) sym = normalizeSymbol(sym || code);
  } catch { return null; }
  const price = numRound(item.trade, 4), pct = numRound(item.changepercent, 2);
  if (price == null && pct == null) return null;
  return {
    symbol: sym, code: displayCode(sym), market: marketLabel(sym),
    name: String(item.name || "").trim() || code || sym, price, change_pct: pct,
    change_amt: numRound(item.pricechange, 4), volume: numRound(item.volume, 0),
    amount: numRound(item.amount, 2), amount_label: yi(item.amount),
    high: numRound(item.high, 4), low: numRound(item.low, 4),
    open: numRound(item.open, 4), prev_close: numRound(item.settlement, 4),
  };
}
async function fetchClist(fs, sortAsc, limit) {
  limit = Math.max(5, Math.min(limit, 100));
  const query = `pn=1&pz=${limit}&po=${sortAsc ? 0 : 1}&np=1&fltt=2&invt=2&fid=f3` +
    `&fs=${encodeURIComponent(fs)}&fields=${RANK_FIELDS}`;
  const errors = [];
  for (const host of ["https://push2.eastmoney.com", "https://push2delay.eastmoney.com"]) {
    try {
      const data = await httpJson(`${host}/api/qt/clist/get?${query}`);
      const out = (((data || {}).data || {}).diff || [])
        .map(rankRow).filter(Boolean).slice(0, limit);
      if (out.length) return out;
      errors.push(`${host}: empty`);
    } catch (e) { errors.push(`${host}: ${e.message}`); }
  }
  throw new Error(errors.join("；") || "东财接口无数据");
}
async function fetchSinaClist(node, sortAsc, limit) {
  limit = Math.max(5, Math.min(limit, 100));
  const url = "https://vip.stock.finance.sina.com.cn/quotes_service/api/json_v2.php/" +
    `Market_Center.getHQNodeData?page=1&num=${limit}&sort=changepercent&asc=${sortAsc ? 1 : 0}&node=${encodeURIComponent(node)}`;
  const data = await httpJson(url);
  if (!Array.isArray(data)) throw new Error("新浪接口返回异常");
  return data.map(sinaRankRow).filter(Boolean).slice(0, limit);
}
export async function todayRankings(board = "a", limit = 30) {
  const key = RANK_BOARDS[String(board).toLowerCase().trim()] ? String(board).toLowerCase().trim() : "a";
  const meta = RANK_BOARDS[key];
  let gainers, losers, source = "eastmoney";
  try {
    [gainers, losers] = await Promise.all([
      fetchClist(meta.fs, false, limit), fetchClist(meta.fs, true, limit)]);
  } catch {
    [gainers, losers] = await Promise.all([
      fetchSinaClist(meta.sina, false, limit), fetchSinaClist(meta.sina, true, limit)]);
    source = "sina";
  }
  return {
    ok: true, board: key, board_label: meta.label,
    boards: Object.fromEntries(Object.entries(RANK_BOARDS).map(([k, v]) => [k, v.label])),
    limit, gainers, losers, time: nowIso(), source, note: "按当日涨跌幅排序（实时）",
  };
}
