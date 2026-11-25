import fs from 'fs';
import path from 'path';
import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    ALL_ENTRY_MODES,
    ALL_FACTORS,
    DEFAULT_EXIT_RULES,
    EvalReport,
    FactorName,
    cachePath,
    createConfig,
    evaluateSignals,
    loadCalendar,
    loadPortfolioCloses,
    readCache,
    simulateLongPortfolio,
    tradesFromSignals,
    writeCache,
} from '@services/simtrade/evaluation';
import { EntryMode, EvalConfig, ExitRuleName, RankBy } from '@services/simtrade/evaluation/types';

dotenv.config();

const optionDefinitions = [
    { name: 'start', type: String },
    { name: 'end', type: String },
    { name: 'k', type: Number },
    { name: 'entry', type: String },
    { name: 'horizon', type: Number },
    { name: 'exit', type: String },
    { name: 'rank', type: String },
    { name: 'q5-filter', type: String },
    { name: 'q5-quantile', type: Number },
    { name: 'q5-mode', type: String },
    { name: 'q5-min-price', type: Number },
    { name: 'capital', type: Number },
    { name: 'position', type: Number },
    { name: 'slippage', type: Number },
    { name: 'max-positions', type: Number },
    { name: 'cash-buffer', type: Number },
    { name: 'dedupe', type: Number },
    { name: 'regimes', type: String },
    { name: 'max-dd-stop', type: Number },
    { name: 'eval-json', type: String },
    { name: 'output-dir', type: String },
    { name: 'refresh', type: Boolean },
    { name: 'no-cache', type: Boolean },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    start?: string;
    end?: string;
    k?: number;
    entry?: string;
    horizon?: number;
    exit?: string;
    rank?: string;
    'q5-filter'?: string;
    'q5-quantile'?: number;
    'q5-mode'?: string;
    'q5-min-price'?: number;
    capital?: number;
    position?: number;
    slippage?: number;
    'max-positions'?: number;
    'cash-buffer'?: number;
    dedupe?: number;
    regimes?: string;
    'max-dd-stop'?: number;
    'eval-json'?: string;
    'output-dir'?: string;
    refresh?: boolean;
    'no-cache'?: boolean;
    help?: boolean;
}

const DEFAULT_Q5 = 'rev_20,price_low,bb_low,dist_ma20';

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.start || !options.end) {
        printUsage();
        return;
    }
    const k = options.k ?? 3;
    const entry = (options.entry ?? 'afternoon_close') as EntryMode;
    const horizon = options.horizon ?? 7;
    const exitName = (options.exit ?? 'fixed') as ExitRuleName;
    const rank = (options.rank ?? 'rsi7_low') as RankBy;
    if (!ALL_ENTRY_MODES.includes(entry)) { throw new Error(`未知 entry: ${entry}`); }
    if (!DEFAULT_EXIT_RULES.some(rule => rule.name === exitName)) { throw new Error(`未知 exit: ${exitName}`); }
    if (rank !== 'rsi7_low' && rank !== 'none') { throw new Error(`C 模式只支持 rsi7_low 或 none`); }
    const q5Factors = parseList(options['q5-filter'] ?? DEFAULT_Q5).map(value => {
        if (!ALL_FACTORS.includes(value as FactorName)) {
            throw new Error(`未知 q5 因子: ${value}`);
        }
        return value as FactorName;
    });
    const exitRule = DEFAULT_EXIT_RULES.find(rule => rule.name === exitName);
    if (!exitRule) { throw new Error(`未知 exit: ${exitName}`); }

    const config: EvalConfig = createConfig({
        startDay: options.start,
        endDay: options.end,
        type: 'W',
        source: 'shipped',
        entryModes: [entry],
        horizons: [horizon],
        exitRules: [{ ...exitRule }],
        rankBy: [rank],
        topKPerDay: [k],
        q5Factors,
        q5Quantile: options['q5-quantile'] ?? 0.2,
        q5Mode: (options['q5-mode'] ?? 'any') as 'any' | 'all',
        q5MinPrice: options['q5-min-price'] ?? 15,
        dedupeDays: options.dedupe ?? 5,
        slippageRate: options.slippage,
        includeBenchmark: false,
        includeSignals: true,
        detailEntryMode: entry,
        detailHorizon: horizon,
        detailExitRule: exitName,
        detailRankBy: rank,
        detailTopK: k,
        cache: !options['no-cache'],
        refresh: options.refresh ?? false,
        outputDir: options['output-dir'],
    });

    logger.info(`C 组合回测 ${config.startDay} ~ ${config.endDay}`);
    logger.info(`K=${k} entry=${entry} H=${horizon} exit=${exitName} rank=${rank}`);
    logger.info(`Q5: ${q5Factors.join(',')} q=${config.q5Quantile} mode=${config.q5Mode}`);
    logger.info(`资金 ${options.capital ?? 1000000}，单票 ${options.position ?? 20000}，最大持仓 ${options['max-positions'] ?? 50}`);

    let report: EvalReport | null = null;
    if (options['eval-json']) {
        const file = path.resolve(process.cwd(), options['eval-json']);
        report = JSON.parse(fs.readFileSync(file, 'utf-8')) as EvalReport;
        logger.info(`从 JSON 读取评估结果: ${file}`);
    } else {
        report = config.cache && !config.refresh ? readCache(config) : null;
    }
    if (report) {
        logger.info('使用已有评估结果');
    } else {
        report = await evaluateSignals(config, { onProgress: message => logger.info(message) });
        if (config.cache) {
            const file = writeCache(config, report);
            logger.info(`评估 JSON: ${file}`);
        }
    }

    const regimes = parseList(options.regimes ?? '');
    const signals = regimes.length > 0
        ? report.signals.filter(signal => regimes.includes(signal.regime))
        : report.signals;
    if (regimes.length > 0) {
        logger.info(`Regime 过滤: ${regimes.join(',')}，保留 ${signals.length}/${report.signals.length} 条明细`);
    }
    const trades = tradesFromSignals(signals);
    const calendar = await loadCalendar(config.startDay, config.endDay);
    const { closes, indexCloses } = await loadPortfolioCloses(trades, config.startDay, config.endDay);
    const portfolio = simulateLongPortfolio({
        trades,
        calendar: calendar.calendar,
        closes,
        indexCloses,
        config: {
            startDay: config.startDay,
            endDay: config.endDay,
            initialCapital: options.capital ?? 1000000,
            positionSize: options.position ?? 20000,
            maxPositions: options['max-positions'] ?? 50,
            cashBufferRate: options['cash-buffer'] ?? 0.2,
            dedupeDays: config.dedupeDays,
            maxDrawdownStopRate: options['max-dd-stop'] ?? 0.08,
        },
    });

    printPortfolioReport(portfolio);
    const file = writePortfolio(portfolio, config.outputDir);
    logger.info(`组合 JSON: ${file}（评估缓存: ${cachePath(config)}）`);
    if (report.meta.warnings.length > 0) {
        logger.info('评估提示:');
        for (const warning of report.meta.warnings) { logger.info(`  - ${warning}`); }
    }
}

function printPortfolioReport(report: ReturnType<typeof simulateLongPortfolio>): void {
    const s = report.summary;
    const meta = report.meta;
    logger.info('============================================================');
    logger.info(`组合净值 ${meta.startDay} ~ ${meta.endDay}`);
    logger.info(`信号 ${meta.signalCount}，接受 ${meta.acceptedCount}，跳过: 现金 ${meta.skippedCash} / 持仓上限 ${meta.skippedMaxPositions} / 去重 ${meta.skippedDuplicate} / 无效 ${meta.skippedInvalid} / 回撤停止 ${meta.skippedDrawdown}`);
    if (meta.haltedDate) {
        logger.warn(`回撤停止触发: ${meta.haltedDate}（阈值 ${((meta.maxDrawdownStopRate ?? 0) * 100).toFixed(0)}%），之后不再新开仓`);
    }
    logger.info(`初始 ${s.initialCapital} → 期末 ${s.finalNav}`);
    logger.info(`总收益 ${pct(s.totalReturnPct)}%  年化 ${pct(s.annualizedReturnPct)}%  最大回撤 ${pct(s.maxDrawdownPct)}%`);
    logger.info(`波动 ${s.volatilityPct.toFixed(2)}%  Sharpe ${s.sharpe.toFixed(2)}  资金使用率 ${s.investedRatePct.toFixed(1)}%  换手 ${s.turnover.toFixed(2)}x/年`);
    if (s.indexReturnPct != null) {
        logger.info(`沪深300 ${pct(s.indexReturnPct)}%  指数超额 ${pct(s.indexExcessPct)}%  （现金调整基准 ${pct(s.cashAdjustedBenchmarkPct)}%，现金调整超额 ${pct(s.cashAdjustedExcessPct)}%）`);
    }
    logger.info(`投入资金回报率（近似）${pct(s.returnOnInvestedPct)}%`);
    logger.info(`交易 ${s.tradeCount}  胜率 ${s.winRatePct}%  PF ${s.profitFactor.toFixed(2)}  平均盈利 ${pct(s.avgWinPct)}%  平均亏损 ${pct(s.avgLossPct)}%`);
    if (report.byYear.length > 0) {
        logger.info('分年:');
        for (const year of report.byYear) {
            logger.info(`  ${year.year}  return=${pct(year.returnPct)}%  maxDD=${pct(year.maxDrawdownPct)}%  days=${year.days}`);
        }
    }
}

function writePortfolio(report: ReturnType<typeof simulateLongPortfolio>, outputDir = 'data/eval'): string {
    const dir = path.resolve(process.cwd(), outputDir, 'portfolio');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${report.meta.startDay}_${report.meta.endDay}.json`);
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    return file;
}

function parseList(value: string): string[] {
    return value.split(',').map(item => item.trim()).filter(Boolean);
}

function pct(value: number | null): string {
    if (value == null || !Number.isFinite(value)) { return '-'; }
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}

function printUsage(): void {
    logger.info('用法: npm run eval:portfolio -- --start 2022-06-01 --end 2026-11-20 [options]');
    logger.info('可选:');
    logger.info('  --k 3                 每日新开数量，默认 3');
    logger.info('  --entry               afternoon_close（默认）或 next_open');
    logger.info('  --horizon 7           持有期，默认 7');
    logger.info('  --exit fixed          退出规则，默认 fixed');
    logger.info('  --rank rsi7_low       排序，默认 rsi7_low');
    logger.info(`  --q5-filter          默认 ${DEFAULT_Q5}`);
    logger.info('  --q5-quantile 0.2 / --q5-mode any / --q5-min-price 15');
    logger.info('  --capital 1000000 / --position 20000 / --max-positions 50 / --cash-buffer 0.2');
    logger.info('  --dedupe 5            同一股票多少自然日内不重复');
    logger.info('  --regimes bull        只交易指定市场状态，逗号分隔');
    logger.info('  --max-dd-stop 0.08    组合回撤达到该比例后停止新开仓（0 = 不停止）');
    logger.info('  --slippage 0.001      单边滑点，默认 0.001；实测 W 池约 0.0004');
    logger.info('  --eval-json          直接读取已有 eval:w JSON，跳过重算');
    logger.info('  --refresh / --no-cache / --output-dir');
}

async function run(): Promise<void> {
    try {
        await main();
    } catch (error) {
        logger.err(error instanceof Error ? error.message : String(error));
        process.exitCode = 1;
    } finally {
        await prisma.$disconnect();
    }
}

void run();
