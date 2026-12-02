import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import prisma from '@repos/prisma';
import {
    ALL_ENTRY_MODES,
    ALL_FACTORS,
    ALL_RANK_BY,
    ALL_W_VERSIONS,
    DEFAULT_EXIT_RULES,
    FactorName,
    cachePath,
    createConfig,
    evaluateSignals,
    printReport,
    readCache,
    writeCache,
} from '@services/simtrade/evaluation';
import { EntryMode, EvalConfig, ExitRuleConfig, ExitRuleName, RankBy, WVersion } from '@services/simtrade/evaluation/types';

dotenv.config();

const optionDefinitions = [
    { name: 'start', type: String },
    { name: 'end', type: String },
    { name: 'entry', type: String },
    { name: 'horizon', type: String },
    { name: 'exit', type: String },
    { name: 'rank', type: String },
    { name: 'topk', type: String },
    { name: 'boards', type: String },
    { name: 'regimes', type: String },
    { name: 'v2-filter', type: Boolean },
    { name: 'memo-tags', type: String },
    { name: 'memo-match', type: String },
    { name: 'q5-filter', type: String },
    { name: 'q5-quantile', type: Number },
    { name: 'q5-mode', type: String },
    { name: 'q5-min-price', type: Number },
    { name: 'news-regime', type: String },
    { name: 'news-quantile', type: Number },
    { name: 'news-snapshot', type: String },
    { name: 'detail-rank', type: String },
    { name: 'detail-topk', type: Number },
    { name: 'type', type: String },
    { name: 'source', type: String },
    { name: 'w-version', type: String },
    { name: 'position', type: Number },
    { name: 'commission', type: Number },
    { name: 'min-commission', type: Number },
    { name: 'transfer', type: Number },
    { name: 'slippage', type: Number },
    { name: 'stamp', type: Number },
    { name: 'stamp-before', type: Number },
    { name: 'stamp-change', type: String },
    { name: 'strong-breadth', type: Number },
    { name: 'weak-breadth', type: Number },
    { name: 'index-strong', type: Number },
    { name: 'index-weak', type: Number },
    { name: 'bootstrap', type: Number },
    { name: 'min-signals', type: Number },
    { name: 'min-dates', type: Number },
    { name: 'dedupe', type: Number },
    { name: 'detail-entry', type: String },
    { name: 'detail-horizon', type: Number },
    { name: 'detail-exit', type: String },
    { name: 'output-dir', type: String },
    { name: 'refresh', type: Boolean },
    { name: 'no-cache', type: Boolean },
    { name: 'no-benchmark', type: Boolean },
    { name: 'no-signals', type: Boolean },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    start?: string;
    end?: string;
    entry?: string;
    horizon?: string;
    exit?: string;
    rank?: string;
    topk?: string;
    boards?: string;
    regimes?: string;
    'v2-filter'?: boolean;
    'memo-tags'?: string;
    'memo-match'?: string;
    'q5-filter'?: string;
    'q5-quantile'?: number;
    'q5-mode'?: string;
    'q5-min-price'?: number;
    'news-regime'?: string;
    'news-quantile'?: number;
    'news-snapshot'?: string;
    'detail-rank'?: string;
    'detail-topk'?: number;
    type?: string;
    source?: string;
    'w-version'?: string;
    position?: number;
    commission?: number;
    'min-commission'?: number;
    transfer?: number;
    slippage?: number;
    stamp?: number;
    'stamp-before'?: number;
    'stamp-change'?: string;
    'strong-breadth'?: number;
    'weak-breadth'?: number;
    'index-strong'?: number;
    'index-weak'?: number;
    bootstrap?: number;
    'min-signals'?: number;
    'min-dates'?: number;
    dedupe?: number;
    'detail-entry'?: string;
    'detail-horizon'?: number;
    'detail-exit'?: string;
    'output-dir'?: string;
    refresh?: boolean;
    'no-cache'?: boolean;
    'no-benchmark'?: boolean;
    'no-signals'?: boolean;
    help?: boolean;
}

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.start || !options.end) {
        printUsage();
        return;
    }

    const config = createConfig(buildConfig(options));
    logger.info(`评估 ${config.type} ${config.startDay} ~ ${config.endDay}`);
    logger.info(`成本: 本金 ${config.positionSize}，佣金 ${config.commissionRate}（最低 ${config.minCommission}），滑点 ${config.slippageRate}`);

    if (config.cache && !config.refresh) {
        const cached = readCache(config);
        if (cached) {
            logger.info('命中缓存，直接输出（需要重算请加 --refresh）');
            printReport(cached, cachePath(config));
            return;
        }
    }

    const report = await evaluateSignals(config, {
        onProgress: message => logger.info(message),
    });
    const file = config.cache ? writeCache(config, report) : undefined;
    printReport(report, file);
}

function buildConfig(options: Options): Partial<EvalConfig> {
    const entries = parseList(options.entry).map(value => {
        if (!ALL_ENTRY_MODES.includes(value as EntryMode)) {
            throw new Error(`未知入场模式: ${value}，可选: ${ALL_ENTRY_MODES.join(',')}`);
        }
        return value as EntryMode;
    });
    const horizons = parseList(options.horizon).map(value => {
        const parsed = Number(value);
        if (!Number.isInteger(parsed)) { throw new Error(`持有期必须是整数: ${value}`); }
        return parsed;
    });
    const exits = parseExits(parseList(options.exit));
    const ranks = parseList(options.rank).map(value => {
        if (!ALL_RANK_BY.includes(value as RankBy)) {
            throw new Error(`未知 rank: ${value}，可选: ${ALL_RANK_BY.join(',')}`);
        }
        return value as RankBy;
    });
    const topKs = parseList(options.topk).map(value => {
        const parsed = Number(value);
        if (!Number.isInteger(parsed) || parsed < 0) { throw new Error(`topk 必须是非负整数: ${value}`); }
        return parsed;
    });
    const detailEntry = (options['detail-entry'] ?? entries[0] ?? 'afternoon_close') as EntryMode;
    if (!ALL_ENTRY_MODES.includes(detailEntry)) { throw new Error(`未知 detail-entry: ${detailEntry}`); }
    const detailExit = (options['detail-exit'] ?? exits[0]?.name ?? 'fixed') as ExitRuleName;
    if (!DEFAULT_EXIT_RULES.some(rule => rule.name === detailExit)) {
        throw new Error(`未知 detail-exit: ${detailExit}`);
    }
    const detailRank = (options['detail-rank'] ?? ranks[0] ?? 'none') as RankBy;
    if (!ALL_RANK_BY.includes(detailRank)) { throw new Error(`未知 detail-rank: ${detailRank}`); }
    const detailTopK = options['detail-topk'] ?? topKs[0] ?? 0;
    if (!Number.isInteger(detailTopK) || detailTopK < 0) { throw new Error(`detail-topk 必须是非负整数`); }

    const source = options.source ?? 'shipped';
    if (source !== 'shipped' && source !== 'rescan' && source !== 'rescan-w') {
        throw new Error(`未知 source: ${source}，可选 shipped,rescan,rescan-w`);
    }
    const wVersion = (options['w-version'] ?? 'v2') as WVersion;
    if (!ALL_W_VERSIONS.includes(wVersion)) {
        throw new Error(`未知 w-version: ${wVersion}，可选 ${ALL_W_VERSIONS.join(',')}`);
    }
    const partial: Partial<EvalConfig> = {
        startDay: options.start as string,
        endDay: options.end as string,
        type: options.type ?? 'W',
        source,
        wVersion,
        entryModes: entries.length > 0 ? entries : undefined,
        horizons: horizons.length > 0 ? horizons : undefined,
        exitRules: exits.length > 0 ? exits : undefined,
        rankBy: ranks.length > 0 ? ranks : undefined,
        topKPerDay: topKs.length > 0 ? topKs : undefined,
        filterBoards: parseList(options.boards),
        filterRegimes: parseList(options.regimes),
        v2Filter: options['v2-filter'] ?? false,
        memoTags: parseList(options['memo-tags']),
        memoMatch: (options['memo-match'] ?? 'any') as 'any' | 'all',
        q5Factors: parseList(options['q5-filter']).map(value => {
            if (!ALL_FACTORS.includes(value as FactorName)) {
                throw new Error(`未知 q5 因子: ${value}，可选: ${ALL_FACTORS.join(',')}`);
            }
            return value as FactorName;
        }),
        q5Quantile: options['q5-quantile'],
        q5Mode: (options['q5-mode'] ?? 'any') as 'any' | 'all',
        q5MinPrice: options['q5-min-price'],
        newsRegimeSide: (options['news-regime'] ?? 'all') as 'all' | 'high' | 'low',
        newsRegimeQuantile: options['news-quantile'],
        newsSnapshot: (options['news-snapshot'] ?? 'pm') as 'am' | 'pm',
        positionSize: options.position,
        commissionRate: options.commission,
        minCommission: options['min-commission'],
        transferFeeRate: options.transfer,
        slippageRate: options.slippage,
        stampDutyRate: options.stamp,
        stampDutyRateBefore: options['stamp-before'],
        stampDutyChangeDay: options['stamp-change'],
        strongBreadth: options['strong-breadth'],
        weakBreadth: options['weak-breadth'],
        indexStrongRet: options['index-strong'],
        indexWeakRet: options['index-weak'],
        bootstrapIterations: options.bootstrap,
        minSignals: options['min-signals'],
        minDates: options['min-dates'],
        dedupeDays: options.dedupe,
        detailEntryMode: detailEntry,
        detailHorizon: options['detail-horizon'] ?? (horizons[0] ?? 5),
        detailExitRule: detailExit,
        detailRankBy: detailRank,
        detailTopK: detailTopK,
        includeBenchmark: !options['no-benchmark'],
        includeSignals: !options['no-signals'],
        cache: !options['no-cache'],
        refresh: options.refresh ?? false,
        outputDir: options['output-dir'],
    };
    return partial;
}

function parseExits(names: string[]): ExitRuleConfig[] {
    if (names.length === 0) { return DEFAULT_EXIT_RULES.map(rule => ({ ...rule })); }
    return names.map(name => {
        const found = DEFAULT_EXIT_RULES.find(rule => rule.name === name);
        if (!found) {
            throw new Error(`未知退出规则: ${name}，可选: ${DEFAULT_EXIT_RULES.map(rule => rule.name).join(',')}`);
        }
        return { ...found };
    });
}

function parseList(value: string | undefined): string[] {
    if (!value) { return []; }
    return value.split(',').map(item => item.trim()).filter(item => item.length > 0);
}

function printUsage(): void {
    logger.info('用法: npm run eval:w -- --start 2022-06-01 --end 2026-11-20 [options]');
    logger.info('');
    logger.info('必填: --start --end');
    logger.info('可选:');
    logger.info('  --entry      逗号分隔，默认全部: signal,vwap,close,same_open,next_open,morning_1030,afternoon_1400,afternoon_close,market_rule');
    logger.info('  --horizon    逗号分隔，默认 1,3,5,7,10');
    logger.info('  --exit       逗号分隔，默认 fixed,tp3sl2,tp5sl3,atr');
    logger.info('  --source     默认 shipped；rescan=W v2 原型扫描；rescan-w=版本化旧 W 扫描');
    logger.info('  --w-version  rescan-w 使用：v0/v1/v2/v3，默认 v2');
    logger.info('  --rank       逗号分隔，默认 none；可选 none,rsi7_low,rsi7_high,bb_low,width_low,price_low,v2_score');
    logger.info('  --topk       逗号分隔，默认 0（全部）；0 表示不限制');
    logger.info('  --boards     逗号分隔，例如 主板,创业板；空表示全部');
    logger.info('  --regimes    逗号分隔，例如 bull,bear,unknown；空表示全部');
    logger.info('  --v2-filter  对 shipped 旧 W 信号应用 v2 价格结构/量能/趋势过滤');
    logger.info('  --memo-tags  逗号分隔，只保留 Memo 命中标签的信号，例如 双强,双6,量价齐升');
    logger.info('  --memo-match any|all，默认 any');
    logger.info('  --q5-filter  逗号分隔的因子名，剔除 T-1 处于全市场 Q5 的信号，例如 rev_20,price_low');
    logger.info('  --q5-quantile 默认 0.2；--q5-mode any|all，默认 any；--q5-min-price 默认 15');
    logger.info('  --news-regime all|high|low：用 T-1 新闻 regime 过滤（默认 all）');
    logger.info('  --news-quantile 分位阈值，默认 0.5；--news-snapshot am|pm，默认 pm');
    logger.info('  --detail-rank / --detail-topk 明细配置');
    logger.info('  --type       默认 W');
    logger.info('  --position   单笔本金，默认 20000');
    logger.info('  --commission 佣金费率，默认 0.0001854');
    logger.info('  --min-commission 最低佣金，默认 5');
    logger.info('  --slippage   单边滑点，默认 0.001');
    logger.info('  --stamp / --stamp-before / --stamp-change 印花税参数');
    logger.info('  --strong-breadth / --weak-breadth / --index-strong / --index-weak 市场规则参数');
    logger.info('  --bootstrap / --min-signals / --min-dates / --dedupe 统计参数');
    logger.info('  --detail-entry / --detail-horizon / --detail-exit 明细配置');
    logger.info('  --refresh    忽略缓存');
    logger.info('  --no-cache / --no-benchmark / --no-signals');
    logger.info('  --output-dir 默认 data/eval');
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
