# 股票盯盘 · Cloudflare 版

Python 版 stock-watch 的 Cloudflare 移植：Pages 静态前端 + Pages Functions API + D1 数据库。
功能与原版一致：自选盯盘（60 秒记录）、走势/史低史高、涨跌榜、持仓盈亏、
RSI/均线策略信号 + 信号虚拟账户、Agent 只读接口。前端四页 API 路径不变。

## 架构与取舍

| 部件 | 实现 |
|---|---|
| 前端 | `index.html / rank.html / trades.html / signals.html` + 本地 Chart.js，Pages 全球 CDN |
| API | `functions/api/[[path]].js` → `lib/handler.js`（`_routes.json` 限定只跑 `/api/*`，静态页不耗额度） |
| 数据库 | D1（SQLite），表结构与原版一致：`watchlist/ticks/history_meta/trades/signal_account/signal_trades` |
| 行情 | 腾讯实时/日K（GBK 解码）+ 东财估值/公司/财务/公告/排行 + 新浪排行兜底，Workers `fetch` |
| 采集 | **按需刷新为主 + Cron Worker 可选**（见下） |

**采集方式取舍**（二选一或都上）：

1. **按需刷新（默认，零额外部署）**：打开页面调 `/api/stocks` 时，若在交易时段且最新
   tick 超过 55 秒，自动抓一轮最新价落库。缺点：没人打开页面时不记录分钟 tick，
   信号引擎也不自动跑（信号页可手动点运行）。
2. **Cron Worker（`cron-worker/`，推荐）**：Pages Functions 没有定时触发器，所以单独
   一个小 Worker 每分钟触发，内部跳过非交易时段，持续记录 + 自动跑信号引擎。
   与 Pages 共用同一个 D1。缺点：多部署一个 Worker（免费额度内：每分钟 1 次触发，
   交易时段外直接返回，D1 写入约自选数 × 交易分钟数/天）。

两者可同时开（按需刷新有 55 秒节流，不会重复抓）。关按需刷新：`wrangler.toml`
里取消注释 `ON_DEMAND_REFRESH = "0"`。

## 部署清单（需 Ben 本人登录 Cloudflare 授权）

前置：Node.js + `npm i -g wrangler`，`wrangler login`（Ben 本人完成）。

```bash
# 1) 建 D1 数据库，记下输出的 database_id
wrangler d1 create stock-watch-db
#    把 database_id 填进 wrangler.toml 和 cron-worker/wrangler.toml（两处同一个）

# 2) 建表（远程）
wrangler d1 execute stock-watch-db --remote --file=db/schema.sql

# 3) 迁移历史数据（Ben 的 150MB 库传过来后，见下一节）
python3 scripts/import_sqlite_to_d1.py --input prices.db --execute

# 4) 部署 Pages（前端 + Functions）
wrangler pages deploy . --project-name=stock-watch
#    首次会问是否新建项目，选 Create。注意：控制台拖拽 zip 不支持 Functions，
#    必须用 wrangler 或 Git 集成（GitHub 仓库连 Pages，构建命令留空、输出目录 /）。

# 5) 设置密钥（两个都建议设，见安全说明）
wrangler pages secret put ADMIN_TOKEN --project-name=stock-watch
wrangler pages secret put STOCK_WATCH_AGENT_TOKEN --project-name=stock-watch
#    改完密钥需重新部署一次才生效：再跑一遍第 4 步

# 6) 部署 Cron Worker（持续采集）
cd cron-worker && wrangler deploy && cd ..

# 7) 验证
curl https://<你的项目>.pages.dev/api/health
#    打开 https://<你的项目>.pages.dev/ 看自选/信号页
```

GitHub 仓库（可选，自动部署）：把本目录推到 Ben 的 GitHub 新仓库（如
`1691423314/stock-watch-cf`），Cloudflare 控制台 Workers & Pages → Create →
Pages → Connect to Git，构建命令留空、输出目录 `/`，再在项目 Settings 里绑定
D1（变量名 `DB`）和两个密钥。之后 push 即自动部署。

## 历史数据迁移（150MB SQLite → D1）

Ben 把数据库文件传过来（Google Drive 或聊天发文件）后：

```bash
python3 scripts/import_sqlite_to_d1.py --input prices.db            # 先生成分片看行数
python3 scripts/import_sqlite_to_d1.py --input prices.db --execute  # 确认后导入远程 D1
```

- 默认 tick 瘦身：最近 90 天保留全部分钟 tick，更早每天只留最后一笔
  （日线/信号/史低不受影响）。`--tick-days 30` 更瘦，`--daily-only` 只留日收盘，
  `--keep-all` 全量。
- 产物在 `import-out/`：`00-schema.sql` + 各表分片（每片 ≤8MB）+ `manifest.json`
  （含逐片 wrangler 命令）。全部 `INSERT OR IGNORE`，重复导入安全。
- **额度注意**：D1 免费版 5GB 存储、每天写 10 万行。150MB 库若 tick 上百万行，
  全量导入要分几天（脚本会提示总行数），瘦身后通常一次导完。读额度 500 万行/天，
  本站查询已做聚合优化，正常使用远低于上限。

## 安全说明

- 原版无登录。部署到公网后若不设 `ADMIN_TOKEN`，**任何人都能增删自选/交易记录**。
  设了之后写操作需带 token：前端 `auth.js` 会在首次写操作被拒时弹框输入，
  存浏览器 localStorage，之后自动带上。读操作仍公开（行情本身公开）。
- `/api/agent/*` 只读接口用 `STOCK_WATCH_AGENT_TOKEN` 鉴权（Bearer 或
  X-Agent-Token），不设则返回 503 禁用。
- 密钥只用 `wrangler pages secret put` 设置，不要写进 `wrangler.toml` 或提交到仓库。

## API 一览

与 Python 版一致（另加两个别名）：

```
GET    /api/health
GET    /api/stocks                         POST /api/stocks {symbol}
DELETE /api/stocks/:symbol
GET    /api/stocks/:symbol/history?hours=  POST /api/stocks/:symbol/history/fetch {days}
GET    /api/stocks/:symbol/history/status
GET    /api/stocks/:symbol/daily-changes?days=
GET    /api/stocks/:symbol/profile
GET    /api/history?symbol=&hours=         （别名）
GET    /api/profile?symbol=                （别名）
GET    /api/rankings/today?board=a|hs|cyb|kcb|bj&limit=30
GET    /api/portfolio                      GET/POST /api/trades   DELETE /api/trades/:id
GET    /api/signals                        GET /api/signals/portfolio   POST /api/signals/run
GET    /api/agent/health|signals|positions （token 鉴权，只读）
```

环境变量：`SIGNAL_INITIAL_CASH`（虚拟账户初始资金，默认 10000）、
`ON_DEMAND_REFRESH=0`（关按需刷新）、`ADMIN_TOKEN`、`STOCK_WATCH_AGENT_TOKEN`；
Cron Worker 另有可选 `CRON_TOKEN`（手动 POST /run 触发）。

## 本地开发与测试

```bash
npm test                                   # node:test：指标移植 + 假 D1 全 API 集成
wrangler pages dev . --d1 DB=stock-watch-db   # 本地跑（需装 wrangler）
wrangler d1 execute stock-watch-db --local --file=db/schema.sql  # 本地建表
```

## 目录

```
index.html rank.html trades.html signals.html   前端四页（复用原版）
auth.js vendor/                                  写操作 token 注入 / Chart.js 本地化
functions/api/[[path]].js                        Pages Functions 入口
lib/core.js     纯逻辑：代码规范化/报价解析/RSI/均线/费用/持仓
lib/market.js   行情抓取：腾讯/东财/新浪
lib/db.js       D1 数据层 + 信号引擎 + 按需刷新
lib/handler.js  API 路由 + 鉴权 + 边缘缓存
cron-worker/    每分钟采集 Worker（可选但推荐）
db/schema.sql   D1 建表
scripts/import_sqlite_to_d1.py   历史库迁移脚本
tests/          单元 + 集成测试
```
