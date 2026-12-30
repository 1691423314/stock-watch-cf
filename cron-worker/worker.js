// 独立 Cron Worker：Pages Functions 没有定时触发器，持续采集靠这个小 Worker。
// 每分钟触发，内部判断交易时段（非交易时段直接跳过，省 D1 写额度）；
// 采集自选股最新价 + 跑信号虚拟账户引擎（幂等，同票同日同方向只成交一次）。
// 不部署它也能用：打开页面时 /api/stocks 会按需刷新（见 README 取舍说明）。
import { recordAll, runSignalEngine } from "../lib/db.js";
import { inTradingWindow, nowIso, timingSafeEqual } from "../lib/core.js";

async function collect(env, { force = false } = {}) {
  if (!force && !inTradingWindow()) return { skipped: true, time: nowIso() };
  const recorded = await recordAll(env.DB);
  const executed = await runSignalEngine(env.DB, {
    initialCash: Number(env.SIGNAL_INITIAL_CASH) || 10000, now: nowIso(),
  });
  for (const t of executed)
    console.log(`[signal] ${t.side} ${t.symbol} ${t.quantity}@${t.price} ${t.reason} (模拟)`);
  return { skipped: false, recorded, executed: executed.length, time: nowIso() };
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(collect(env).then((r) => console.log("[cron]", JSON.stringify(r))));
  },
  // 手动触发/健康检查：GET / 健康；POST /run 需 Bearer CRON_TOKEN（未设则禁用）
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/")
      return Response.json({ ok: true, service: "stock-watch-cron", time: nowIso() });
    if (url.pathname === "/run" && request.method === "POST") {
      const auth = request.headers.get("Authorization") || "";
      const supplied = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!env.CRON_TOKEN)
        return Response.json({ ok: false, error: "CRON_TOKEN 未配置，手动触发禁用" }, { status: 503 });
      if (!supplied || !timingSafeEqual(supplied, env.CRON_TOKEN))
        return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
      return Response.json({ ok: true, ...(await collect(env, { force: true })) });
    }
    return Response.json({ ok: false, error: "not found" }, { status: 404 });
  },
};
