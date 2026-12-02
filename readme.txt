# StockMid - Stock Market Analysis Middleware

## Overview
StockMid is a TypeScript-based stock market analysis middleware that provides real-time stock data processing, technical analysis, pattern recognition, and AI-powered predictions. The system integrates with multiple data sources (Tencent, Sina) and uses advanced algorithms for trading signal generation.

## Features
- **Real-time Stock Data**: Fetches and processes data from Tencent and Sina stock APIs
- **Technical Analysis**: RSI calculations, W/M/YZM pattern recognition, trend analysis
- **AI-Powered Predictions**: Integration with Alibaba Qwen (formerly DeepSeek) AI models
- **Portfolio Simulation**: Backtesting and simulation of trading strategies
- **Security**: JWT authentication, bcrypt password hashing, secure cookie handling
- **Comprehensive Testing**: 87+ test specifications with algorithm snapshot testing

## Technology Stack
- **Runtime**: Node.js + Express 4.18
- **Language**: TypeScript 4.9
- **Database**: Prisma 6.0 + MariaDB 10.11 (`mysql` provider)
- **Authentication**: JWT + bcrypt + Signed Cookies
- **External APIs**: Tencent Stock, Sina Stock, Alibaba Qwen AI
- **Testing**: Jasmine 4.1 + Supertest 6.2
- **Logging**: Jet-Logger (replaces console.log)
- **Code Quality**: ESLint with TypeScript rules

## Project Structure
```
stockmid/
├── src/
│   ├── routes/           # Express route handlers
│   ├── services/         # Business logic services
│   ├── repos/           # Data access layer + external API clients
│   ├── shared/          # Shared utilities and constants
│   ├── util/            # Utility functions (JWT, validation, etc.)
│   ├── models/          # Data models
│   └── server.ts        # Express server setup
├── spec/
│   ├── tests/           # Test specifications
│   └── support/         # Jasmine configuration
├── prisma/
│   └── schema.prisma    # Database schema
└── dist/                # Compiled JavaScript output
```

## Security Improvements (Completed)
1. **SQL Injection Protection**: Replaced raw SQL with Prisma queries in dayRpt-repo.ts
2. **API Key Management**: Moved hardcoded API keys to environment variables
3. **Route Protection**: Added authentication middleware to `/api/users` routes
4. **JWT Security**: Removed random fallback keys, using environment variable only
5. **Cookie Security**: Added SameSite=Lax attribute to authentication cookies

## Architecture Refactoring
- **God File Split**: simtrade-service.ts (1361L) → 6 focused modules (≤298L each)
  - `data-prep.ts`: Data preparation and normalization
  - `calculator.ts`: Technical indicator calculations
  - `signal-generator.ts`: Trading signal generation
  - `portfolio-state.ts`: Portfolio state management
  - `portfolio-workflows.ts`: Portfolio workflow orchestration
  - `index.ts`: Main service interface
- **Route Organization**: simtrade-router.ts → 3 focused route files
- **Constants Extraction**: All magic numbers moved to `trading-constants.ts`
- **Error Handling**: Standardized across all modules
- **Logging**: Replaced 110+ console.log calls with structured jet-logger

## Setup Instructions

### Prerequisites
- Node.js 18.18+ and npm（Prisma 6 要求）
- MariaDB 10.11
- Alibaba Qwen API key (for AI predictions)

### Installation
1. Clone the repository:
   ```bash
   git clone https://github.com/Nikolay-Jiang/stockmid.git
   cd stockmid
   ```

2. Install dependencies:
   ```bash
   npm install
   npm install typescript --save-dev
   npm install prisma --save-dev
   ```

3. Set up environment variables:
   ```bash
   cp .env.example .env
   # Edit .env with your configuration
   ```

4. Database setup:
   ```bash
   npx prisma generate
   ```
   > 数据库结构由外部迁移脚本维护，本项目只使用 `prisma db pull` / `prisma generate`，不要执行 `prisma migrate`。

5. Build the project:
   ```bash
   npm run build
   ```

### Configuration

`DATABASE_URL` 放在项目根目录的 `.env`（Prisma Client 会自动加载）：
```
DATABASE_URL="mysql://user:password@host:3306/TechReadyDB"
```

应用配置（`PORT`、`JWT_SECRET`、`COOKIE_SECRET`、`DASHSCOPE_API_KEY` 等）位于 `src/pre-start/env/<env>.env`，由 `src/pre-start/index.ts` 根据 `--env` 参数加载；也可以由 systemd 的 `Environment` / `EnvironmentFile` 注入。

生产建议使用只授权 `TechReadyDB` 的专用账号，权限 `SELECT/INSERT/UPDATE/DELETE` 即可，不需要 DDL。

## Development Workflow

### Running the Application
```bash
# Development mode with hot reload
npm run start:dev

# Production mode
npm run start

# Test mode (auto-reload on changes)
npm run test
```

### Testing
```bash
# Run all tests
npm run test:no-reloading

# Run specific test file
./node_modules/.bin/ts-node --files -r tsconfig-paths/register ./spec/tests/algorithm-snapshots.spec.ts
```

The project includes:
- **24 Algorithm Snapshot Tests**: Ensures W/M/YZM pattern recognition and RSI calculations produce identical results after refactoring
- **49 Integration Tests**: Covers all major modules and API endpoints
- **Total**: 87 test specifications (3 pre-existing failures unrelated to recent changes)

### Code Quality
```bash
# Run ESLint
npm run lint

# Type checking
npx tsc --noEmit
```

## API Endpoints

### Authentication
- `POST /api/auth/login` - User login
- `POST /api/auth/register` - User registration
- `GET /api/auth/logout` - User logout

### Stock Data
- `GET /api/stock/tencent/:code` - Tencent stock data
- `GET /api/stock/sina/:code` - Sina stock data
- `GET /api/stock/dayreport` - Daily stock reports

### K-Line (OHLCV)
Reads from `t_StockKLine`. `:period` must be one of `1d | 1w | 1M | 5m | 15m | 60m`.
- `GET /api/kline/allbycondition/:startday/:endday/:stockcode/:period` - K-line bars for stock + period in date range (returns `{ stockname, klines }`)
- `GET /api/kline/allbycode/:stockcode/:period` - all K-line bars for stock + period
- `GET /api/kline/recent/:stockcode/:period/:count` - most recent N bars (count capped at 2000, defaults to 100 if invalid)

### Analysis & Prediction
- `POST /api/simtrade/scan` - Scan for trading patterns
- `POST /api/simtrade/sim` - Run trading simulation
- `POST /api/predict` - AI-powered stock prediction
- `GET /api/analysis` - Technical analysis results

### User Management
- `GET /api/users` - Get user list (authenticated)
- `GET /api/users/:id` - Get user by ID
- `PUT /api/users/:id` - Update user

## Algorithm Details

### Pattern Recognition
- **W Pattern**: Double bottom reversal pattern
- **M Pattern**: Double top reversal pattern  
- **YZM Pattern**: Complex multi-wave pattern
- **RSI Calculation**: Relative Strength Index with configurable periods

### Trading Signals
- Buy signals based on oversold conditions and pattern confirmations
- Sell signals based on overbought conditions and pattern breakdowns
- Stop-loss and take-profit level calculations

## 策略评估总览

> **全部测试情况与最终结论见：`docs/strategy-evaluation-summary.md`**
>
> 分项文档：
> - `docs/w-mode-evaluation.md`：W 的完整评估与版本化 V0-V3
> - `docs/alpha-factor-p0.md`：P0 因子、YZM 标签、Q5 过滤、2021-2022 样本外
> - `docs/c-and-b-plan.md`：C 组合、B 多空、借券敏感性
> - `docs/p1-execution-layer.md`：实测买卖价差、封板率、快照时点、成本校准与重跑
> - `docs/p2-intraday-factors.md`：34 天功效检验、日内因子 P2a/P2b 拆分
>
> 一句话结论：现有价量/RSI/反转体系只有相对 alpha；按 P1 实测成本（0.183%/往返）重跑，C 从 -1.22% 变为 **+0.89%**，但跨年不稳健（2024 仍 -5.28%），只够 200k 观察盘；B 在现实借券成本下不可行，已暂停。

## W 评估（v1）

> 完整的评估结论、版本化回测与后续建议见：`docs/w-mode-evaluation.md`

W 评估器不依赖旧 `evaluateFindW`，直接从 `t_Predict` 的实际 W 信号出发，支持多入场窗口、持有期和退出规则。

```bash
# 默认：全部入场窗口、T+1/3/5/7/10、fixed/tp3sl2/tp5sl3/atr，带同日同池和指数基准
npm run eval:w -- --start 2022-06-01 --end 2026-11-20

# 快速单配置
npm run eval:w -- --start 2026-11-01 --end 2026-11-20 \
  --entry morning_1030,afternoon_close,market_rule \
  --horizon 5 --exit fixed,tp3sl2

# 忽略缓存重算
npm run eval:w -- --start 2022-06-01 --end 2026-11-20 --refresh

# TOP-K / 分层实验
npm run eval:w -- --start 2022-06-01 --end 2026-11-20 --refresh \
  --entry afternoon_close,next_open,market_rule \
  --horizon 3,5,7 --exit fixed,atr \
  --rank rsi7_low,bb_low,width_low --topk 1,2,3,0 \
  --detail-entry afternoon_close --detail-horizon 5 --detail-exit atr \
  --detail-rank bb_low --detail-topk 1
```

- 结果写入 `data/eval/w/{configHash}/{start}_{end}.json`（已在 `.gitignore` 中忽略）。
- 入场窗口：`signal` / `vwap` / `close` / `same_open` / `next_open` / `morning_1030` / `afternoon_1400` / `afternoon_close` / `market_rule`。
- `same_open` 只适用于盘前生成的 YZM 信号；对 09:40 的 W 使用会构成未来信息。
- `morning_1030` 取 10:30 ~ 10:36 之间最接近 10:30 的快照；`afternoon_1400` 取 14:00 ~ 14:02 之间最接近 14:00 的快照（不同年份的采集时间会漂移）。
- 推荐只考虑可执行窗口：`morning_1030`、`afternoon_close`、`market_rule`、`next_open`。
- 成本默认：单笔 20000 元，佣金万 1.854（最低 5 元），印花税按日期区分，过户费 0.001%/边，滑点 0.1%/边。
- 基准：同日同池非 W；辅以沪深 300 / 中证 1000；按日期聚类做 bootstrap 95% CI。
- 2022 年没有 `t_StockDayLog`，`market_rule` 会回退到 `afternoon_close`。
- `--rank`：`rsi7_low`（RSI7 低优先）、`rsi7_high`（RSI7 高优先）、`bb_low`（前一日更靠近布林下轨）、`width_low`（前一日布林带更窄）、`price_low`（低价优先）；`--topk 0` 表示不限制。BB/WIDTH 使用前一交易日，避免对 09:40 信号使用未来信息。
- `--boards` / `--regimes` 可把信号和同日基准都限制在指定板块/市场状态。
- `--memo-tags` / `--memo-match`：按 `Memo` 标签过滤 shipped 信号，例如 `--memo-tags 双强,双6`、`--memo-match all`。
- `--q5-filter`：用 T-1 收盘因子剔除全市场 Q5 信号，例如 `--q5-filter rev_20,price_low`；`--q5-quantile` 默认 0.2，`--q5-mode any|all`，`--q5-min-price` 默认 15。

### 版本化旧 W（rescan-w）

```bash
npm run eval:w -- --start 2022-06-01 --end 2026-06-30 --refresh \
  --source rescan-w --w-version v0 \
  --entry next_open --horizon 5,7 --exit fixed,atr \
  --rank none,rsi7_low --topk 1,2,0
```

- `v0`：2022-05-26 最初严格版（RSI7<20、两个低点<=20、第二低点强制昨天）
- `v1`：2022-06-06 宽松版 + 强制第二低点昨天（30/29）
- `v2`：2022-07-17 当前逻辑（30/29、最近 7 天两个最低点）
- `v3`：v2 + 第二低点必须在最近两个交易日内
- 版本化扫描使用收盘后数据，`next_open` 是唯一可直接执行的入场。

### W v2 原型（rescan）

```bash
npm run eval:w -- --start 2022-06-01 --end 2026-11-20 --refresh \
  --source rescan --rank v2_score --topk 1,2,3,0 \
  --entry next_open,afternoon_close --horizon 5,7 --exit fixed,atr
```

- 不读取 `t_Predict`，直接用历史日报重新扫描；加入双低点价格结构、量能、MA20 趋势和综合评分。
- 因为使用收盘后数据，`next_open` 是唯一可直接执行的入场；`afternoon_close` / `signal` 仅作参考。
- 参数是研究原型，必须做 walk-forward，不能直接实盘。

## 因子评估（P0）

> 完整的 P0 结论、YZM 标签分层与后续建议见：`docs/alpha-factor-p0.md`

全市场横截面因子评估，和 W 评估分开：

```bash
npm run eval:factor -- --start 2023-01-01 --end 2026-11-20 --refresh \
  --factors rev_5,rev_20,vol_ratio_5,amount_20,dist_ma20,bb_low,atr_pct_low,vol_20_low,mom_20,mom_60,rsi7_low,price_low \
  --horizon 1,3,5,7,10 --topk 1,5,10,20
```

- 候选池：全市场，价格 >= 15、成交量 > 0、排除指数/一字板/异常跳空；可用 `--boards` 限定板块。
- 决策使用 T 日收盘数据，T+1 开盘入场，固定持有期收盘退出，避免未来信息。
- 输出：Spearman IC、ICIR、t 值、IC>0 比例、Q1~Q5 分位收益、Q1-Q5 价差及 bootstrap CI、Top-K 收益与同池超额、分年稳健性。
- 因子方向统一为“值越大越看多”：`rev_5` 是 5 日反转，`vol_ratio_5` 是 5 日量比，`dist_ma20` 是 MA20 下方距离，`atr_pct_low`/`vol_20_low` 是低波动。
- 结果写入 `data/eval/factor/{configHash}/{start}_{end}.json`。
- 2021-2022 样本外请用纯 OHLCV 因子（2021 年 RSI/BB 字段基本为空），例如 `--factors rev_5,rev_20,price_low,dist_ma20,vol_20_low,atr_pct_low`。

## 参考数据（复权 / 股本 / 板块）

> 表结构、数据源、校验与限制见：`docs/ref-data.md`

新增三张参考数据表：`t_StockAdjust`（复权事件）、`t_StockShareCapital`（股本变动）、
`t_StockSector`（行业 + 指数成分）。复权不使用东财/腾讯的“后复权 K 线”（它们是加法复权），
而是由分红送配事件按乘法公式自行计算：

```
f_t = f_{t-1} × (1 + 送转比例) × P_{t-1} / (P_{t-1} - 每股派息)
```

```bash
# 建表（root 执行一次）
# DDL 在仓库内：prisma/schema_refdata.sql
cd /home/sql2mysql && python3 apply_sql.py /opt/stockN/stockmid/prisma/schema_refdata.sql

# 同步参考数据（东财接口，带限流与断点续跑）
npm run sync:refdata -- adjust   # 复权事件，约 51 次请求
npm run sync:refdata -- shares   # 股本，约 4,800 次请求
npm run sync:refdata -- sector   # 行业 + 指数成分，约 4,800 次请求
npm run sync:refdata -- status   # 新鲜度/覆盖率巡检，异常返回非 0
```

定时更新（crontab，路径按机器修改）：交易日 16:30 跑 `adjust`，每周六 02:00 跑
`shares --refresh`，每月 1 日 03:00 跑 `sector`；详见 `docs/ref-data.md`。

因子评估新增：

- `--price adj|raw`：默认 `adj`，反转/动量/波动/收益使用后复权价；价格门槛、涨跌停、
  `price_low` 始终使用不复权价。用 `--price raw` 可复现 P0 旧结论。
- 新因子：`mktcap_low`、`turnover_20_low`、`div_yield`、`sector_mom_20`、`rel_rev_20`。
- `--neutralize none|industry`：行业内去均值后再算 IC / 分位。
- `--universe all|hs300|csi500|csi1000|index|ex_index`、`--exclude-st`。

新因子结果（2023-01 ~ 2026-11，H10，扣费后）：

| 因子 | IC | t | Q1 | Q1-Q5 | CI |
|---|---:|---:|---:|---:|---|
| `rel_rev_20` | +0.053 | **13.2** | +0.05 | +0.72 | [+0.49,+0.97] |
| `mktcap_low` | +0.028 | 4.5 | **+0.20** | +0.55 | [+0.24,+0.83] |
| `sector_mom_20` | -0.030 | -5.7 | -0.31 | -0.19 | 跨 0 |
| `div_yield` | +0.033 | 6.4 | -0.14 | -0.02 | 跨 0 |

- **`rel_rev_20`（行业相对反转）四年价差全为正**，t 值高于绝对反转，是更稳健的版本。
- **`mktcap_low`（小市值）是唯一 Q1 明显为正的新因子**，但 2024 年微盘股危机中 Q1 -1.01%，
  容量与尾部风险需要单独评估。
- `sector_mom_20`（行业动量）方向为负、`div_yield` 复权后无 alpha；沪深 300 内 `rev_20` 失效
  （Q1-Q5 -1.69%），反转/小市值都是大市值之外的现象。

复权前后对比（全市场，2023-01 ~ 2026-11，H10）：`rev_20` IC 0.0622 → 0.0628，Q1-Q5 +0.83% → +0.81%；
但 **Q1 扣费后净收益从 -0.09% 变为 +0.10%**（`dist_ma20` 从 -0.15% 变为 +0.03%），
说明不复权会把分红当成亏损、系统性压低多头收益。单笔层面 2.66% 的交易被扭曲超过 0.5%，
送转日最大可达 -44%，因此 **W/YZM 单笔评估、MFE/MAE、Top-K 与组合盯市必须用复权价**。

### YZM 标签分层

```bash
npm run eval:w -- --start 2022-06-01 --end 2026-11-20 --refresh \
  --type YZM --entry same_open,next_open \
  --horizon 1,3,5,7,10 --exit fixed,atr \
  --memo-tags 双强,双6 --memo-match any
```

- YZM 是盘前 08:15 生成，`same_open` 是当日开盘入场；`next_open` 是次日开盘入场。
- 常用标签：`双强`、`双6`、`量价齐升`、`*5*`、`***`、`**4`、`2|双强`、`3|双强`、`4|双强`。

## 新闻 regime（热榜情绪）

> 完整说明见：`docs/news-regime.md`

`news.blfrp.cn` 是自建的 TrendRadar 热榜聚合站，可作为**市场级情绪/风险偏好**指标
（不做个股因子）。归档从 2026-03-03 起，每个交易日约 48 个半小时快照。

```bash
# 回填/补缺（每天 am / pm 两个快照）
npm run sync:news -- --from 2026-03-03 --missing

# 评估：T 日 pm 快照 -> T+1 开盘，目标为沪深300/中证1000
npm run eval:news -- --start 2026-03-03 --end 2026-12-02 --horizon 1,3,5

# 叠加到 W 评估：用 T-1 的 news_regime 过滤（high/low，默认 all 不过滤）
# 实验结论：low 过滤把同池超额从 +0.85% 提到 +1.57%，但绝对收益仍为负
npm run eval:w -- --start 2026-03-03 --end 2026-12-01 --refresh \
  --entry afternoon_close,next_open --horizon 5,7 --exit fixed \
  --rank none,rsi7_low --topk 0,1 --news-regime low
```

指标：`risk_ratio`（风险词占比）、`attention`（出现次数和）、`breadth`（平台数）、
`novelty`（NEW 占比）、`theme_*`（AI/机器人/航天等热度）。
建表脚本：`prisma/schema_news.sql`。

## C 组合回测（影子盘账本）

```bash
npm run eval:portfolio -- --start 2022-06-01 --end 2026-11-20 --refresh \
  --k 1 --entry afternoon_close --horizon 7 --exit fixed \
  --q5-filter rev_20,price_low,bb_low,dist_ma20 \
  --capital 1000000 --position 20000 --max-positions 50 --cash-buffer 0.2 --dedupe 5
```

- 组合层按“股票+入场日”分 lot，逐日盯市，计算净值、回撤、换手、资金使用率。
- `--k` 是每日新开数量；W 的 alpha 集中在 K=1，K=3 会被复利放大成明显亏损。
- 报告同时给出“现金调整基准”和“现金调整超额”，避免低仓位组合直接和 100% 指数比较时高估超额。
- `--eval-json` 可直接复用已有 `eval:w` JSON，避免重复计算。
- `--regimes bull` 只交易指定市场状态；`--max-dd-stop 0.08` 组合回撤达到 8% 后停止新开仓（`0` = 不停止）。
- `--slippage 0.0004` 使用 P1 实测的单边滑点；默认 0.001 偏保守。

完整计划与 C 首轮结果见：`docs/c-and-b-plan.md`；执行层校准见 `docs/p1-execution-layer.md`。

## 执行层评估（P1）

```bash
# 全市场
npm run eval:execution -- --start 2023-01-01 --end 2026-11-20 --min-price 0

# W 池（价格 >=15）
npm run eval:execution -- --start 2023-01-01 --end 2026-11-20 --min-price 15
```

- 用 `t_StockDayLog` 的买一/卖一快照测真实价差、封死涨停率和快照时点偏移。
- 2023-01 ~ 2026-11，926 天、792 万条观测：全市场买入成本 6.93bp/边，W 池 4.06bp/边。
- 往返成本从模型 0.302% 降到实测 0.183%；C 同配置重跑从 -1.22% 变为 +0.89%。
- 封死涨停不可成交率 0.83%；上午快照 2023–2025 年实际约 10:35，2026 年约 10:30。

## B 多空 cohort（Q1 多头 + Q5 空头）

```bash
npm run eval:longshort -- --start 2022-06-01 --end 2026-11-20 \
  --factor rev_20 --horizon 10 --long 100 --short 100 \
  --long-gross 500000 --short-gross 500000 --position 5000 \
  --borrow 0.08 --short-liquidity 0.5
```

- Q1 多头 / Q5 空头等权，空头池限制在成交额前 50%。
- 多头用 `calcReturn` 扣费；空头单独扣佣金、印花税、滑点、借券。
- 25 只版本总收益 -22.70%，100 只版本 -12.61%；300/300 宽分位、6M/边、12M 本金：8% 借券 -10.46%，4% -2.60%，0% +5.95%。
- 盈亏平衡借券约 3.8%/年；A 股现实借券 8%–10%，因此 1M/6M 的个股多空都不可行。
- 结论：B 应停止；详见 `docs/c-and-b-plan.md`。

## Recent Improvements (2026)

### Security
- Fixed 5 CRITICAL security vulnerabilities
- Implemented secure authentication flow
- Protected sensitive API endpoints

### Code Quality
- Reduced ESLint issues by 30%
- Eliminated all TypeScript compilation errors
- Standardized error handling across 14 business modules

### Maintainability
- Split large God files into focused modules
- Extracted all magic numbers to constants
- Implemented comprehensive test coverage
- Added structured logging throughout

## Contributing
1. Fork the repository
2. Create a feature branch
3. Write tests for new functionality
4. Ensure all tests pass
5. Submit a pull request

## License
Proprietary - See LICENSE file for details.

## Support
For issues and questions, please check the GitHub repository or contact the development team.