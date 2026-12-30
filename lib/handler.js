// API 路由（Pages Functions 与本地测试共用）。路径/响应结构与 Python 版一致，
// 前端四页无需改 API 路径。另支持任务书要求的别名：
//   GET /api/history?symbol=&hours=   GET /api/profile?symbol=
import { nowIso, normalizeSymbol, timingSafeEqual, POLL_SECONDS, HISTORY_DAYS_DEFAULT } from "./core.js";
import { todayRankings, stockProfile } from "./market.js";
import * as store from "./db.js";

const json = (status, payload) => new Response(JSON.stringify(payload), {
  status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
});

// 边缘缓存（rankings 30s / profile 10min）；无 Cache API 时（本地测试）跳过
async function cached(key, ttlSeconds, producer) {
  const cache = globalThis.caches?.default;
  const cacheKey = new Request(`https://stock-watch-cache.local/${encodeURIComponent(key)}`);
  if (cache) {
    const hit = await cache.match(cacheKey);
    if (hit) return hit.json();
  }
  const value = await producer();
  if (cache) {
    await cache.put(cacheKey, new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${ttlSeconds}` },
    }));
  }
  return value;
}

function tokenStatus(request, expected, envName) {
  if (!expected) return [503, `${envName} 未配置，接口禁用`];
  const auth = request.headers.get("Authorization") || "";
  const supplied = auth.toLowerCase().startsWith("bearer ")
    ? auth.slice(7).trim()
    : (request.headers.get("X-Agent-Token") || request.headers.get("X-Admin-Token") || "").trim();
  return supplied && timingSafeEqual(supplied, expected) ? [200, "ok"] : [401, "unauthorized"];
}

export async function handleApi(request, env) {
  const db = env.DB;
  if (!db) return json(500, { ok: false, error: "D1 绑定 DB 未配置" });
  const url = new URL(request.url);
  const path = decodeURIComponent(url.pathname);
  const qs = url.searchParams;
  const method = request.method;
  const initialCash = Number(env.SIGNAL_INITIAL_CASH) || 10000;
  const body = async () => { try { return await request.json(); } catch { return {}; } };

  // 写操作保护：设了 ADMIN_TOKEN 才启用（前端 auth.js 会带 X-Admin-Token）。
  // 不设则与原版一致（无登录）——公网部署强烈建议设置，见 README。
  const isWrite = method === "POST" || method === "DELETE";
  if (isWrite && env.ADMIN_TOKEN && !path.startsWith("/api/agent/")) {
    const [status, msg] = tokenStatus(request, env.ADMIN_TOKEN, "ADMIN_TOKEN");
    if (status !== 200) return json(status, { ok: false, error: msg });
  }

  try {
    if (method === "GET" && path === "/api/health")
      return json(200, { ok: true, time: nowIso(), interval: POLL_SECONDS, runtime: "cloudflare" });

    if (method === "GET" && path === "/api/stocks") {
      await store.maybeRefresh(db, env).catch((e) => console.log("[refresh]", e.message));
      return json(200, { stocks: await store.stockPayload(db), interval: POLL_SECONDS, time: nowIso() });
    }
    if (method === "POST" && path === "/api/stocks") {
      const b = await body();
      return json(200, { ok: true, stock: await store.addStock(db, b.symbol || b.code || "") });
    }
    let m = path.match(/^\/api\/stocks\/([^/]+)$/);
    if (method === "DELETE" && m) {
      await store.removeStock(db, m[1]);
      return json(200, { ok: true });
    }
    m = path.match(/^\/api\/stocks\/([^/]+)\/(history|daily-changes|history\/status|profile)$/);
    if (method === "GET" && m) {
      const [, symbol, kind] = m;
      if (kind === "history") return json(200, await store.history(db, symbol, Number(qs.get("hours")) || 24));
      if (kind === "daily-changes") return json(200, await store.dailyChanges(db, symbol, Number(qs.get("days")) || 30));
      if (kind === "history/status") return json(200, await store.historyStatus(db, symbol));
      if (kind === "profile") {
        const row = await db.prepare("SELECT symbol FROM watchlist WHERE symbol=?").bind(symbol).first();
        if (!row) return json(404, { error: "未在观察列表中" });
        return json(200, await cached(`profile:${symbol}`, 600, () => stockProfile(symbol)));
      }
    }
    m = path.match(/^\/api\/stocks\/([^/]+)\/history\/fetch$/);
    if (method === "POST" && m) {
      const b = await body();
      const result = await store.backfillHistory(db, m[1], Number(b.days) || HISTORY_DAYS_DEFAULT);
      return json(200, { ok: true, ...result });
    }
    // 别名（任务书路径）
    if (method === "GET" && path === "/api/history") {
      const symbol = normalizeSymbol(qs.get("symbol") || "");
      return json(200, await store.history(db, symbol, Number(qs.get("hours")) || 24));
    }
    if (method === "GET" && path === "/api/profile") {
      const symbol = normalizeSymbol(qs.get("symbol") || "");
      return json(200, await cached(`profile:${symbol}`, 600, () => stockProfile(symbol)));
    }

    if (method === "GET" && path === "/api/rankings/today") {
      const board = qs.get("board") || "a", limit = Number(qs.get("limit")) || 30;
      try {
        return json(200, await cached(`rank:${board}:${limit}`, 30, () => todayRankings(board, limit)));
      } catch (e) {
        return json(502, { ok: false, error: `涨跌榜拉取失败：${e.message}` });
      }
    }

    if (method === "GET" && path === "/api/portfolio")
      return json(200, await store.portfolioPayload(db));
    if (method === "GET" && path === "/api/trades") {
      const sym = qs.get("symbol");
      return json(200, { trades: await store.listTrades(db, sym ? normalizeSymbol(sym) : null), time: nowIso() });
    }
    if (method === "POST" && path === "/api/trades") {
      const b = await body();
      const trade = await store.addTrade(db, b.symbol || b.code || "", {
        side: b.side || "buy",
        quantity: Number(b.quantity ?? b.qty) || 0,
        price: Number(b.price) || 0,
        tradeDate: b.trade_date || b.date || "",
        note: b.note || "",
      });
      return json(200, { ok: true, trade });
    }
    m = path.match(/^\/api\/trades\/(\d+)$/);
    if (method === "DELETE" && m) {
      await store.deleteTrade(db, Number(m[1]));
      return json(200, { ok: true });
    }

    if (method === "GET" && path === "/api/signals")
      return json(200, { ok: true, signals: await store.computeSignals(db), time: nowIso() });
    if (method === "GET" && path === "/api/signals/portfolio")
      return json(200, { ok: true, time: nowIso(), ...(await store.virtualPortfolio(db, initialCash)) });
    if (method === "POST" && path === "/api/signals/run") {
      const executed = await store.runSignalEngine(db, { initialCash, now: nowIso() });
      return json(200, { ok: true, executed, simulated: true });
    }

    if (path.startsWith("/api/agent/")) {
      const [status, msg] = tokenStatus(request, env.STOCK_WATCH_AGENT_TOKEN, "STOCK_WATCH_AGENT_TOKEN");
      if (status !== 200) return json(status, { ok: false, error: msg });
      if (method === "GET" && path === "/api/agent/health")
        return json(200, { ok: true, time: nowIso(), readonly: true });
      if (method === "GET" && path === "/api/agent/signals")
        return json(200, { ok: true, time: nowIso(), signals: await store.computeSignals(db) });
      if (method === "GET" && path === "/api/agent/positions")
        return json(200, {
          ok: true, time: nowIso(),
          virtual: await store.virtualPortfolio(db, initialCash),
          manual: await store.portfolioPayload(db),
        });
      return json(404, { ok: false, error: "not found" });
    }

    return json(404, { error: "not found" });
  } catch (e) {
    return json(e.status || 400, { ok: false, error: e.message || String(e) });
  }
}
