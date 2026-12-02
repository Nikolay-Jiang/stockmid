import crypto from 'crypto';
import { ALL_FACTORS } from './factor-names';
import { EvalConfig, EntryMode, ExitRuleName, RankBy, WVersion } from './types';

export const EVAL_VERSION = 'w-eval-v1.3';

export const ALL_ENTRY_MODES: EntryMode[] = [
    'signal',
    'vwap',
    'close',
    'same_open',
    'next_open',
    'morning_1030',
    'afternoon_1400',
    'afternoon_close',
    'market_rule',
];

export const DEFAULT_HORIZONS = [1, 3, 5, 7, 10];

export const ALL_RANK_BY: RankBy[] = ['none', 'rsi7_low', 'rsi7_high', 'bb_low', 'width_low', 'price_low', 'v2_score'];

export const ALL_W_VERSIONS: WVersion[] = ['v0', 'v1', 'v2', 'v3'];

export const DEFAULT_EXIT_RULES = [
    { name: 'fixed' as ExitRuleName },
    { name: 'tp3sl2' as ExitRuleName, takeProfitPct: 3, stopLossPct: 2 },
    { name: 'tp5sl3' as ExitRuleName, takeProfitPct: 5, stopLossPct: 3 },
    { name: 'atr' as ExitRuleName, atrTakeProfit: 1.5, atrStopLoss: 1.0 },
];

export function createConfig(partial: Partial<EvalConfig>): EvalConfig {
    if (!partial.startDay || !partial.endDay) {
        throw new Error('startDay and endDay are required');
    }
    const config: EvalConfig = {
        startDay: partial.startDay,
        endDay: partial.endDay,
        type: partial.type ?? 'W',
        source: partial.source ?? 'shipped',
        wVersion: partial.wVersion ?? 'v2',
        entryModes: partial.entryModes ?? ALL_ENTRY_MODES.slice(),
        horizons: partial.horizons ?? DEFAULT_HORIZONS.slice(),
        exitRules: partial.exitRules ?? DEFAULT_EXIT_RULES.map(rule => ({ ...rule })),
        rankBy: partial.rankBy ?? ['none'],
        topKPerDay: partial.topKPerDay ?? [0],
        filterBoards: partial.filterBoards ?? [],
        filterRegimes: partial.filterRegimes ?? [],
        v2Filter: partial.v2Filter ?? false,
        memoTags: partial.memoTags ?? [],
        memoMatch: partial.memoMatch ?? 'any',
        q5Factors: partial.q5Factors ?? [],
        q5Quantile: partial.q5Quantile ?? 0.2,
        q5Mode: partial.q5Mode ?? 'any',
        q5MinPrice: partial.q5MinPrice ?? 15,
        newsRegimeSide: partial.newsRegimeSide ?? 'all',
        newsRegimeQuantile: partial.newsRegimeQuantile ?? 0.5,
        newsSnapshot: partial.newsSnapshot ?? 'pm',

        positionSize: partial.positionSize ?? 20000,
        commissionRate: partial.commissionRate ?? 0.0001854,
        minCommission: partial.minCommission ?? 5,
        transferFeeRate: partial.transferFeeRate ?? 0.00001,
        slippageRate: partial.slippageRate ?? 0.001,
        stampDutyRate: partial.stampDutyRate ?? 0.0005,
        stampDutyRateBefore: partial.stampDutyRateBefore ?? 0.001,
        stampDutyChangeDay: partial.stampDutyChangeDay ?? '2023-08-28',

        strongBreadth: partial.strongBreadth ?? 0.55,
        weakBreadth: partial.weakBreadth ?? 0.45,
        indexStrongRet: partial.indexStrongRet ?? 0,
        indexWeakRet: partial.indexWeakRet ?? -0.005,

        bootstrapIterations: partial.bootstrapIterations ?? 2000,
        minSignals: partial.minSignals ?? 100,
        minDates: partial.minDates ?? 30,
        dedupeDays: partial.dedupeDays ?? 0,
        includeBenchmark: partial.includeBenchmark ?? true,
        includeSignals: partial.includeSignals ?? true,
        detailEntryMode: partial.detailEntryMode ?? 'afternoon_close',
        detailHorizon: partial.detailHorizon ?? 5,
        detailExitRule: partial.detailExitRule ?? 'fixed',
        detailRankBy: partial.detailRankBy ?? 'none',
        detailTopK: partial.detailTopK ?? 0,

        cache: partial.cache ?? true,
        refresh: partial.refresh ?? false,
        outputDir: partial.outputDir ?? 'data/eval',
    };

    if (config.entryModes.length === 0) { throw new Error('entryModes must not be empty'); }
    if (config.horizons.length === 0) { throw new Error('horizons must not be empty'); }
    if (config.exitRules.length === 0) { throw new Error('exitRules must not be empty'); }
    if (!ALL_W_VERSIONS.includes(config.wVersion)) {
        throw new Error(`unknown wVersion: ${config.wVersion}`);
    }
    if (config.rankBy.length === 0) { throw new Error('rankBy must not be empty'); }
    if (config.topKPerDay.length === 0) { throw new Error('topKPerDay must not be empty'); }
    if (config.horizons.some(h => !Number.isInteger(h) || h < 1 || h > 30)) {
        throw new Error('horizons must be integers between 1 and 30');
    }
    if (config.topKPerDay.some(k => !Number.isInteger(k) || k < 0)) {
        throw new Error('topKPerDay must be non-negative integers (0 = all)');
    }
    if (config.rankBy.some(rank => !ALL_RANK_BY.includes(rank))) {
        throw new Error(`unknown rankBy: ${config.rankBy.join(',')}`);
    }
    if (config.memoMatch !== 'any' && config.memoMatch !== 'all') {
        throw new Error(`memoMatch must be any or all`);
    }
    if (config.q5Factors.some(factor => !ALL_FACTORS.includes(factor))) {
        throw new Error(`unknown q5Factor: ${config.q5Factors.join(',')}`);
    }
    if (!(config.q5Quantile > 0 && config.q5Quantile < 0.5)) {
        throw new Error('q5Quantile must be between 0 and 0.5');
    }
    if (config.q5Mode !== 'any' && config.q5Mode !== 'all') {
        throw new Error('q5Mode must be any or all');
    }
    if (!(config.q5MinPrice > 0)) {
        throw new Error('q5MinPrice must be positive');
    }
    if (config.newsRegimeSide !== 'all' && config.newsRegimeSide !== 'high'
        && config.newsRegimeSide !== 'low') {
        throw new Error('newsRegimeSide must be all, high or low');
    }
    if (!(config.newsRegimeQuantile > 0 && config.newsRegimeQuantile < 1)) {
        throw new Error('newsRegimeQuantile must be between 0 and 1');
    }
    if (config.newsSnapshot !== 'am' && config.newsSnapshot !== 'pm') {
        throw new Error('newsSnapshot must be am or pm');
    }
    if (!ALL_RANK_BY.includes(config.detailRankBy)) {
        throw new Error(`unknown detailRankBy: ${config.detailRankBy}`);
    }
    if (config.strongBreadth <= config.weakBreadth) {
        throw new Error('strongBreadth must be greater than weakBreadth');
    }
    return config;
}

/**
 * 配置哈希只包含会影响评估结果的字段，避免缓存因为输出路径等参数失效。
 */
export function configHash(config: EvalConfig): string {
    const stable = {
        version: EVAL_VERSION,
        startDay: config.startDay,
        endDay: config.endDay,
        type: config.type,
        source: config.source,
        wVersion: config.wVersion,
        entryModes: config.entryModes,
        horizons: config.horizons,
        exitRules: config.exitRules,
        rankBy: config.rankBy,
        topKPerDay: config.topKPerDay,
        filterBoards: config.filterBoards,
        filterRegimes: config.filterRegimes,
        v2Filter: config.v2Filter,
        memoTags: config.memoTags,
        memoMatch: config.memoMatch,
        q5Factors: config.q5Factors,
        q5Quantile: config.q5Quantile,
        q5Mode: config.q5Mode,
        q5MinPrice: config.q5MinPrice,
        newsRegimeSide: config.newsRegimeSide,
        newsRegimeQuantile: config.newsRegimeQuantile,
        newsSnapshot: config.newsSnapshot,
        positionSize: config.positionSize,
        commissionRate: config.commissionRate,
        minCommission: config.minCommission,
        transferFeeRate: config.transferFeeRate,
        slippageRate: config.slippageRate,
        stampDutyRate: config.stampDutyRate,
        stampDutyRateBefore: config.stampDutyRateBefore,
        stampDutyChangeDay: config.stampDutyChangeDay,
        strongBreadth: config.strongBreadth,
        weakBreadth: config.weakBreadth,
        indexStrongRet: config.indexStrongRet,
        indexWeakRet: config.indexWeakRet,
        bootstrapIterations: config.bootstrapIterations,
        minSignals: config.minSignals,
        minDates: config.minDates,
        dedupeDays: config.dedupeDays,
        includeBenchmark: config.includeBenchmark,
        includeSignals: config.includeSignals,
        detailEntryMode: config.detailEntryMode,
        detailHorizon: config.detailHorizon,
        detailExitRule: config.detailExitRule,
        detailRankBy: config.detailRankBy,
        detailTopK: config.detailTopK,
    };
    return crypto.createHash('sha1').update(JSON.stringify(stable)).digest('hex');
}

export function configKey(
    entryMode: EntryMode,
    horizon: number,
    exitRule: ExitRuleName,
    rankBy: RankBy = 'none',
    topK: number = 0,
): string {
    return `${entryMode}|${horizon}|${exitRule}|${rankBy}|${topK}`;
}

export function baseConfigKey(entryMode: EntryMode, horizon: number, exitRule: ExitRuleName): string {
    return `${entryMode}|${horizon}|${exitRule}`;
}

export function detailConfigKey(config: EvalConfig): string {
    return configKey(
        config.detailEntryMode,
        config.detailHorizon,
        config.detailExitRule,
        config.detailRankBy,
        config.detailTopK,
    );
}
