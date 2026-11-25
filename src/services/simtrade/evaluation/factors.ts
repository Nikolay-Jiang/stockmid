import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { EVAL_VERSION, createConfig } from './config';
import { calcReturn } from './cost';
import { BarSeries, LoadedCalendar, isIndexCode, loadCalendar, loadChunk } from './data-loader';
import { ALL_FACTORS, CROSS_SECTION_FACTORS, FACTOR_LABELS, FactorName } from './factor-names';
import { boardOf, bootstrapMeanCI, mean, median, round, std, yearOf } from './metrics';
import { getRefData } from './ref-data';
import { Bar, EvalConfig } from './types';

export { ALL_FACTORS, FACTOR_LABELS };
export type { FactorName };

/**
 * P0 日频因子评估。
 *
 * 与 W 评估的区别：
 * - 候选池是全市场（价格、成交量、板块过滤后），不是已有信号；
 * - 每个交易日按因子值横截面排序，输出 IC、分位收益、Top-K；
 * - 决策使用 T 日收盘数据，T+1 开盘入场，避免未来信息；
 * - 所有收益均为 20,000 元名义本金、扣费后的单笔收益。
 *
 * 方向约定：因子值越大表示越看多，因此 Q1 是因子值最高的一组。
 *
 * 复权口径：priceMode='adj'（默认）时，反转/动量/波动/收益使用后复权价；
 * 价格门槛、涨跌停、一字板、price_low 始终使用不复权价。
 */

export type PriceMode = 'adj' | 'raw';
export type UniverseMode = 'all' | 'hs300' | 'csi500' | 'csi1000' | 'index' | 'ex_index';
export type NeutralizeMode = 'none' | 'industry';

export const ALL_PRICE_MODES: PriceMode[] = ['adj', 'raw'];
export const ALL_UNIVERSES: UniverseMode[] = [
    'all', 'hs300', 'csi500', 'csi1000', 'index', 'ex_index',
];
export const ALL_NEUTRALIZE: NeutralizeMode[] = ['none', 'industry'];

const UNIVERSE_INDEX: Partial<Record<UniverseMode, string>> = {
    hs300: '000300',
    csi500: '000905',
    csi1000: '000852',
};

interface FactorDef {
    name: FactorName;
    minHistory: number;
    compute: (series: BarSeries, index: number, mode: PriceMode) => number | null;
}

function closeAt(series: BarSeries, index: number, mode: PriceMode): number {
    const bar = series.bars[index];
    return mode === 'adj' ? bar.adjClose : bar.close;
}

const FACTOR_DEFS: Record<FactorName, FactorDef> = {
    rev_5: {
        name: 'rev_5',
        minHistory: 5,
        compute: (series, index, mode) => {
            const current = closeAt(series, index, mode);
            const prev = closeAt(series, index - 5, mode);
            if (!(prev > 0)) { return null; }
            return -(current / prev - 1);
        },
    },
    rev_20: {
        name: 'rev_20',
        minHistory: 20,
        compute: (series, index, mode) => {
            const current = closeAt(series, index, mode);
            const prev = closeAt(series, index - 20, mode);
            if (!(prev > 0)) { return null; }
            return -(current / prev - 1);
        },
    },
    vol_ratio_5: {
        name: 'vol_ratio_5',
        minHistory: 5,
        compute: (series, index) => {
            const current = series.bars[index];
            let sum = 0;
            for (let i = index - 5; i < index; i++) {
                const bar = series.bars[i];
                if (!bar || !(bar.volume > 0)) { return null; }
                sum += bar.volume;
            }
            const avg = sum / 5;
            return avg > 0 ? current.volume / avg : null;
        },
    },
    amount_20: {
        name: 'amount_20',
        minHistory: 19,
        compute: (series, index) => {
            let sum = 0;
            for (let i = index - 19; i <= index; i++) {
                const bar = series.bars[i];
                if (!bar) { return null; }
                sum += amountOf(bar);
            }
            const avg = sum / 20;
            return avg > 0 ? Math.log1p(avg) : null;
        },
    },
    dist_ma20: {
        name: 'dist_ma20',
        minHistory: 19,
        compute: (series, index, mode) => {
            let sum = 0;
            for (let i = index - 19; i <= index; i++) {
                const price = closeAt(series, i, mode);
                if (!(price > 0)) { return null; }
                sum += price;
            }
            const ma = sum / 20;
            if (!(ma > 0)) { return null; }
            return -(closeAt(series, index, mode) / ma - 1);
        },
    },
    bb_low: {
        name: 'bb_low',
        minHistory: 0,
        compute: (series, index) => {
            const bb = series.bars[index].bb;
            return Number.isFinite(bb) ? -bb : null;
        },
    },
    atr_pct_low: {
        name: 'atr_pct_low',
        minHistory: 13,
        compute: (series, index) => {
            const bar = series.bars[index];
            // ATR 与收盘价同为不复权口径，比值不受复权影响
            if (bar.atr14 == null || !(bar.atr14 > 0) || !(bar.close > 0)) { return null; }
            return -(bar.atr14 / bar.close);
        },
    },
    vol_20_low: {
        name: 'vol_20_low',
        minHistory: 20,
        compute: (series, index, mode) => {
            const returns: number[] = [];
            for (let i = index - 19; i <= index; i++) {
                const prev = closeAt(series, i - 1, mode);
                const current = closeAt(series, i, mode);
                if (!(prev > 0) || !(current > 0)) { return null; }
                returns.push(current / prev - 1);
            }
            return -std(returns);
        },
    },
    mom_20: {
        name: 'mom_20',
        minHistory: 20,
        compute: (series, index, mode) => {
            const current = closeAt(series, index, mode);
            const prev = closeAt(series, index - 20, mode);
            if (!(prev > 0)) { return null; }
            return current / prev - 1;
        },
    },
    mom_60: {
        name: 'mom_60',
        minHistory: 60,
        compute: (series, index, mode) => {
            const current = closeAt(series, index, mode);
            const prev = closeAt(series, index - 60, mode);
            if (!(prev > 0)) { return null; }
            return current / prev - 1;
        },
    },
    rsi7_low: {
        name: 'rsi7_low',
        minHistory: 0,
        compute: (series, index) => {
            const value = series.bars[index].rsi7;
            return Number.isFinite(value) ? -value : null;
        },
    },
    price_low: {
        name: 'price_low',
        minHistory: 0,
        // 低价股看的是投资者实际看到的价格，始终用不复权收盘价
        compute: (series, index) => -series.bars[index].close,
    },
    mktcap_low: {
        name: 'mktcap_low',
        minHistory: 0,
        compute: (series, index) => {
            const cap = series.bars[index].floatMktcap;
            if (cap == null || !(cap > 0)) { return null; }
            return -Math.log(cap);
        },
    },
    turnover_20_low: {
        name: 'turnover_20_low',
        minHistory: 19,
        compute: (series, index) => {
            let sum = 0;
            for (let i = index - 19; i <= index; i++) {
                const value = series.bars[i].turnover;
                if (!Number.isFinite(value)) { return null; }
                sum += value;
            }
            return -(sum / 20);
        },
    },
    div_yield: {
        name: 'div_yield',
        minHistory: 0,
        compute: (series, index) => {
            const value = series.bars[index].divYield;
            return Number.isFinite(value) ? value : null;
        },
    },
    // 以下两个因子需要当日横截面（行业）信息，在 evaluateFactors 中填充
    sector_mom_20: {
        name: 'sector_mom_20',
        minHistory: 0,
        compute: () => null,
    },
    rel_rev_20: {
        name: 'rel_rev_20',
        minHistory: 0,
        compute: () => null,
    },
};

export function computeFactor(
    series: BarSeries,
    index: number,
    name: FactorName,
    mode: PriceMode = 'raw',
): number | null {
    const def = FACTOR_DEFS[name];
    if (!def) { return null; }
    if (index < def.minHistory || index >= series.bars.length) { return null; }
    const value = def.compute(series, index, mode);
    return value != null && Number.isFinite(value) ? value : null;
}

export interface FactorConfigInput {
    startDay: string;
    endDay: string;
    factors?: FactorName[];
    horizons?: number[];
    minPrice?: number;
    quantiles?: number;
    topKs?: number[];
    filterBoards?: string[];
    minNames?: number;
    bootstrapIterations?: number;
    priceMode?: PriceMode;
    universe?: UniverseMode;
    neutralize?: NeutralizeMode;
    excludeSt?: boolean;
    cache?: boolean;
    refresh?: boolean;
    outputDir?: string;
    cost?: Partial<EvalConfig>;
}

export interface FactorEvalConfig {
    startDay: string;
    endDay: string;
    factors: FactorName[];
    horizons: number[];
    minPrice: number;
    quantiles: number;
    topKs: number[];
    filterBoards: string[];
    minNames: number;
    bootstrapIterations: number;
    priceMode: PriceMode;
    universe: UniverseMode;
    neutralize: NeutralizeMode;
    excludeSt: boolean;
    cache: boolean;
    refresh: boolean;
    outputDir: string;
    cost: EvalConfig;
}

export function createFactorConfig(input: FactorConfigInput): FactorEvalConfig {
    const factors = input.factors ?? ALL_FACTORS.slice();
    const horizons = input.horizons ?? [1, 3, 5, 7, 10];
    const topKs = input.topKs ?? [1, 5, 10, 20];
    const cost = createConfig({
        startDay: input.startDay,
        endDay: input.endDay,
        ...input.cost,
    });
    const config: FactorEvalConfig = {
        startDay: input.startDay,
        endDay: input.endDay,
        factors,
        horizons,
        minPrice: input.minPrice ?? 15,
        quantiles: input.quantiles ?? 5,
        topKs,
        filterBoards: input.filterBoards ?? [],
        minNames: input.minNames ?? 100,
        bootstrapIterations: input.bootstrapIterations ?? 2000,
        priceMode: input.priceMode ?? 'adj',
        universe: input.universe ?? 'all',
        neutralize: input.neutralize ?? 'none',
        excludeSt: input.excludeSt ?? false,
        cache: input.cache ?? true,
        refresh: input.refresh ?? false,
        outputDir: input.outputDir ?? 'data/eval',
        cost,
    };
    if (config.factors.length === 0) { throw new Error('factors must not be empty'); }
    if (config.factors.some(factor => !ALL_FACTORS.includes(factor))) {
        throw new Error(`unknown factor: ${config.factors.join(',')}`);
    }
    if (config.horizons.length === 0) { throw new Error('horizons must not be empty'); }
    if (config.horizons.some(h => !Number.isInteger(h) || h < 1 || h > 30)) {
        throw new Error('horizons must be integers between 1 and 30');
    }
    if (!Number.isInteger(config.quantiles) || config.quantiles < 2 || config.quantiles > 10) {
        throw new Error('quantiles must be an integer between 2 and 10');
    }
    if (config.topKs.length === 0 || config.topKs.some(k => !Number.isInteger(k) || k < 1)) {
        throw new Error('topKs must be positive integers');
    }
    if (!(config.minPrice > 0)) { throw new Error('minPrice must be positive'); }
    if (!(config.minNames >= 20)) { throw new Error('minNames must be >= 20'); }
    if (!ALL_PRICE_MODES.includes(config.priceMode)) {
        throw new Error(`unknown priceMode: ${config.priceMode}`);
    }
    if (!ALL_UNIVERSES.includes(config.universe)) {
        throw new Error(`unknown universe: ${config.universe}`);
    }
    if (!ALL_NEUTRALIZE.includes(config.neutralize)) {
        throw new Error(`unknown neutralize: ${config.neutralize}`);
    }
    return config;
}

export function factorConfigHash(config: FactorEvalConfig): string {
    const stable = {
        version: `${EVAL_VERSION}-factor-v2`,
        startDay: config.startDay,
        endDay: config.endDay,
        factors: config.factors,
        horizons: config.horizons,
        minPrice: config.minPrice,
        quantiles: config.quantiles,
        topKs: config.topKs,
        filterBoards: config.filterBoards,
        minNames: config.minNames,
        bootstrapIterations: config.bootstrapIterations,
        priceMode: config.priceMode,
        universe: config.universe,
        neutralize: config.neutralize,
        excludeSt: config.excludeSt,
        cost: {
            positionSize: config.cost.positionSize,
            commissionRate: config.cost.commissionRate,
            minCommission: config.cost.minCommission,
            transferFeeRate: config.cost.transferFeeRate,
            slippageRate: config.cost.slippageRate,
            stampDutyRate: config.cost.stampDutyRate,
            stampDutyRateBefore: config.cost.stampDutyRateBefore,
            stampDutyChangeDay: config.cost.stampDutyChangeDay,
        },
    };
    return crypto.createHash('sha1').update(JSON.stringify(stable)).digest('hex');
}

export function factorCachePath(config: FactorEvalConfig): string {
    return path.resolve(
        process.cwd(),
        config.outputDir,
        'factor',
        factorConfigHash(config),
        `${config.startDay}_${config.endDay}.json`,
    );
}

export function readFactorCache(config: FactorEvalConfig): FactorReport | null {
    if (!config.cache) { return null; }
    const file = factorCachePath(config);
    if (!fs.existsSync(file)) { return null; }
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8')) as FactorReport;
    } catch {
        return null;
    }
}

export function writeFactorCache(config: FactorEvalConfig, report: FactorReport): string {
    const file = factorCachePath(config);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    return file;
}

interface FactorCandidate {
    code: string;
    values: Array<number | null>;
    returns: Array<number | null>;
    industry: string;
    /** 当日复权 20 日反转，用于行业因子 */
    rev20: number | null;
}

interface FactorDailyRecord {
    date: string;
    n: number;
    ic: number;
    q: number[];
    top: number[];
    all: number;
}

interface FactorAccumulator {
    factor: FactorName;
    horizon: number;
    daily: FactorDailyRecord[];
}

export interface FactorYearSummary {
    nDays: number;
    meanIc: number;
    q1: number;
    qLast: number;
    spread: number;
    top1: number;
    topExcess: number;
}

export interface FactorTopExcess {
    mean: number;
    ciLow: number;
    ciHigh: number;
}

export interface FactorSummary {
    factor: FactorName;
    label: string;
    horizon: number;
    nDays: number;
    avgNames: number;
    icMean: number;
    icStd: number;
    icIr: number;
    icT: number;
    icPositiveRate: number;
    q: number[];
    spread: number;
    spreadCiLow: number;
    spreadCiHigh: number;
    spreadWinRate: number;
    top: number[];
    topExcess: FactorTopExcess[];
    allMean: number;
    byYear: Record<string, FactorYearSummary>;
}

export interface FactorReport {
    meta: {
        version: string;
        generatedAt: string;
        startDay: string;
        endDay: string;
        configHash: string;
        tradingDayCount: number;
        factorCount: number;
        horizonCount: number;
        warnings: string[];
    };
    config: {
        factors: FactorName[];
        horizons: number[];
        minPrice: number;
        quantiles: number;
        topKs: number[];
        filterBoards: string[];
        minNames: number;
        bootstrapIterations: number;
        priceMode: PriceMode;
        universe: UniverseMode;
        neutralize: NeutralizeMode;
        excludeSt: boolean;
        cost: {
            positionSize: number;
            commissionRate: number;
            minCommission: number;
            slippageRate: number;
            stampDutyRate: number;
            stampDutyRateBefore: number;
            stampDutyChangeDay: string;
        };
    };
    summary: FactorSummary[];
}

export interface EvaluateFactorOptions {
    onProgress?: (message: string) => void;
}

export async function evaluateFactors(
    config: FactorEvalConfig,
    options: EvaluateFactorOptions = {},
): Promise<FactorReport> {
    const log = options.onProgress ?? (() => undefined);
    const calendar = await loadCalendar(config.startDay, config.endDay);
    if (calendar.calendar.length === 0) {
        throw new Error('No trading calendar data in the requested range');
    }
    const refData = await getRefData();
    const warnings: string[] = [];
    if (config.priceMode === 'adj' && !refData.hasAdjust) {
        warnings.push('t_StockAdjust 为空，priceMode=adj 实际退化为不复权，'
            + '请先执行 npm run sync:refdata -- adjust');
    }
    const needsShares = config.factors.some(f => f === 'mktcap_low' || f === 'turnover_20_low');
    if (needsShares && !refData.hasShares) {
        warnings.push('t_StockShareCapital 为空，mktcap_low / turnover_20_low 将全部为空，请先同步股本');
    }
    if (config.factors.some(f => CROSS_SECTION_FACTORS.includes(f)) && !refData.hasSectors) {
        warnings.push('t_StockSector 为空，sector_mom_20 / rel_rev_20 将全部为空，请先同步行业');
    }
    if (config.universe !== 'all' && !refData.hasSectors) {
        warnings.push(`universe=${config.universe} 需要 t_StockSector 中的指数成分数据，当前为空`);
    }

    const accumulators = buildFactorAccumulators(config);
    const periods = monthsInRange(calendar, config.startDay, config.endDay);
    for (const period of periods) {
        const dates = calendar.calendar.filter(day => day >= period.start && day <= period.end);
        if (dates.length === 0) { continue; }
        log(`加载 ${period.start} ~ ${period.end}，${dates.length} 个交易日，${config.factors.length} 个因子`);
        // 90 个自然日约覆盖 60 个交易日（mom_60 需要 60 根）；30 个自然日覆盖 T+10。
        const chunk = await loadChunk(period.start, period.end, [], calendar, 90, 30);
        for (const date of dates) {
            const dateIndex = calendar.indexByDate.get(date);
            if (dateIndex == null || dateIndex + 1 >= calendar.calendar.length) { continue; }
            const entryDate = calendar.calendar[dateIndex + 1];
            const bars = chunk.barsByDate.get(date);
            if (!bars || bars.size === 0) { continue; }
            const candidates: FactorCandidate[] = [];
            for (const [code, bar] of bars) {
                if (isIndexCode(code)) { continue; }
                if (!(bar.close >= config.minPrice)) { continue; }
                if (!(bar.volume > 0)) { continue; }
                if (bar.oneWordLimitUp) { continue; }
                if (!passesUniverse(bar, config)) { continue; }
                if (config.excludeSt && refData.isSt(code)) { continue; }
                if (config.filterBoards.length > 0
                    && !config.filterBoards.includes(boardOf(code))) {
                    continue;
                }
                const series = chunk.barsByStock.get(code);
                if (!series) { continue; }
                const index = series.indexByDate.get(date);
                if (index == null) { continue; }
                const entryBar = series.byDate.get(entryDate);
                if (!entryBar || !(entryBar.open > 0) || !(entryBar.volume > 0)) { continue; }
                if (entryBar.oneWordLimitUp || entryBar.gapAnomaly) { continue; }

                const values: Array<number | null> = [];
                let hasValue = false;
                for (const factor of config.factors) {
                    const value = computeFactor(series, index, factor, config.priceMode);
                    values.push(value);
                    if (value != null) { hasValue = true; }
                }
                if (!hasValue) { continue; }

                const returns: Array<number | null> = [];
                let hasReturn = false;
                for (const horizon of config.horizons) {
                    const net = forwardNet(
                        series, entryDate, horizon, config.cost, config.priceMode,
                    );
                    returns.push(net);
                    if (net != null) { hasReturn = true; }
                }
                if (!hasReturn) { continue; }
                candidates.push({
                    code,
                    values,
                    returns,
                    industry: bar.industry ?? '未分类',
                    rev20: null,
                });
            }
            if (candidates.length < config.minNames) { continue; }
            fillCrossSectionFactors(chunk, date, candidates, config);

            for (let fi = 0; fi < config.factors.length; fi++) {
                for (let hi = 0; hi < config.horizons.length; hi++) {
                    const acc = accumulators[`${config.factors[fi]}|${config.horizons[hi]}`];
                    if (!acc) { continue; }
                    let pairs: Array<{ value: number; net: number; industry: string }> = [];
                    for (const candidate of candidates) {
                        const value = candidate.values[fi];
                        const net = candidate.returns[hi];
                        if (value == null || net == null) { continue; }
                        pairs.push({ value, net, industry: candidate.industry });
                    }
                    if (pairs.length < config.minNames) { continue; }
                    if (config.neutralize === 'industry') { pairs = neutralizeByIndustry(pairs); }
                    pairs.sort((a, b) => b.value - a.value);
                    const q = quantileMeans(pairs, config.quantiles);
                    if (q.length < config.quantiles) { continue; }
                    const top = config.topKs.map(k => mean(
                        pairs.slice(0, Math.min(k, pairs.length)).map(item => item.net),
                    ));
                    acc.daily.push({
                        date,
                        n: pairs.length,
                        ic: spearman(pairs),
                        q,
                        top,
                        all: mean(pairs.map(item => item.net)),
                    });
                }
            }
        }
        chunk.barsByStock.clear();
        chunk.barsByDate.clear();
        chunk.daylogByDate.clear();
        chunk.marketByDate.clear();
    }

    if (accumulators[`${config.factors[0]}|${config.horizons[0]}`]?.daily.length === 0) {
        warnings.push('没有足够的横截面样本，请检查区间、价格门槛或历史数据');
    }
    const summary = finalizeFactors(accumulators, config);
    return {
        meta: {
            version: `${EVAL_VERSION}-factor-v2`,
            generatedAt: new Date().toISOString(),
            startDay: config.startDay,
            endDay: config.endDay,
            configHash: factorConfigHash(config),
            tradingDayCount: calendar.calendar
                .filter(day => day >= config.startDay && day <= config.endDay).length,
            factorCount: config.factors.length,
            horizonCount: config.horizons.length,
            warnings,
        },
        config: {
            factors: config.factors,
            horizons: config.horizons,
            minPrice: config.minPrice,
            quantiles: config.quantiles,
            topKs: config.topKs,
            filterBoards: config.filterBoards,
            minNames: config.minNames,
            bootstrapIterations: config.bootstrapIterations,
            priceMode: config.priceMode,
            universe: config.universe,
            neutralize: config.neutralize,
            excludeSt: config.excludeSt,
            cost: {
                positionSize: config.cost.positionSize,
                commissionRate: config.cost.commissionRate,
                minCommission: config.cost.minCommission,
                slippageRate: config.cost.slippageRate,
                stampDutyRate: config.cost.stampDutyRate,
                stampDutyRateBefore: config.cost.stampDutyRateBefore,
                stampDutyChangeDay: config.cost.stampDutyChangeDay,
            },
        },
        summary,
    };
}

function passesUniverse(bar: Bar, config: FactorEvalConfig): boolean {
    if (config.universe === 'all') { return true; }
    if (config.universe === 'index') { return bar.indices.length > 0; }
    if (config.universe === 'ex_index') { return bar.indices.length === 0; }
    const target = UNIVERSE_INDEX[config.universe];
    return target != null && bar.indices.includes(target);
}

/** 行业动量与行业相对反转：用当日同行业股票的复权 20 日反转中位数。 */
function fillCrossSectionFactors(
    chunk: { barsByStock: Map<string, BarSeries> },
    date: string,
    candidates: FactorCandidate[],
    config: FactorEvalConfig,
): void {
    const needed = config.factors.some(factor => CROSS_SECTION_FACTORS.includes(factor));
    if (!needed) { return; }

    const groups = new Map<string, number[]>();
    const allValues: number[] = [];
    for (const candidate of candidates) {
        const series = chunk.barsByStock.get(candidate.code);
        if (!series) { continue; }
        const index = series.indexByDate.get(date);
        if (index == null) { continue; }
        const rev20 = computeFactor(series, index, 'rev_20', config.priceMode);
        if (rev20 == null) { continue; }
        candidate.rev20 = rev20;
        allValues.push(rev20);
        let list = groups.get(candidate.industry);
        if (!list) { list = []; groups.set(candidate.industry, list); }
        list.push(rev20);
    }
    if (allValues.length === 0) { return; }
    const marketMedian = median(allValues);
    const medians = new Map<string, number>();
    for (const [industry, values] of groups) { medians.set(industry, median(values)); }

    for (const candidate of candidates) {
        if (candidate.rev20 == null) { continue; }
        const industryMedian = medians.get(candidate.industry) ?? marketMedian;
        for (let index = 0; index < config.factors.length; index++) {
            const factor = config.factors[index];
            if (factor === 'sector_mom_20') {
                // rev20 = -20日涨幅，所以行业动量 = -行业中位数
                candidate.values[index] = -industryMedian;
            } else if (factor === 'rel_rev_20') {
                candidate.values[index] = candidate.rev20 - industryMedian;
            }
        }
    }
}

/** 行业内去均值：因子值与收益都减去行业均值，回答“行业内是否仍有效”。 */
function neutralizeByIndustry(
    pairs: Array<{ value: number; net: number; industry: string }>,
): Array<{ value: number; net: number; industry: string }> {
    const groups = new Map<string, Array<{ value: number; net: number; industry: string }>>();
    for (const pair of pairs) {
        let list = groups.get(pair.industry);
        if (!list) { list = []; groups.set(pair.industry, list); }
        list.push(pair);
    }
    const marketValue = mean(pairs.map(item => item.value));
    const marketNet = mean(pairs.map(item => item.net));
    const result: Array<{ value: number; net: number; industry: string }> = [];
    for (const list of groups.values()) {
        const useGroup = list.length >= 3;
        const valueMean = useGroup ? mean(list.map(item => item.value)) : marketValue;
        const netMean = useGroup ? mean(list.map(item => item.net)) : marketNet;
        for (const item of list) {
            result.push({
                value: item.value - valueMean,
                net: item.net - netMean,
                industry: item.industry,
            });
        }
    }
    return result;
}

function buildFactorAccumulators(config: FactorEvalConfig): Record<string, FactorAccumulator> {
    const result: Record<string, FactorAccumulator> = {};
    for (const factor of config.factors) {
        for (const horizon of config.horizons) {
            result[`${factor}|${horizon}`] = { factor, horizon, daily: [] };
        }
    }
    return result;
}

function finalizeFactors(
    accumulators: Record<string, FactorAccumulator>,
    config: FactorEvalConfig,
): FactorSummary[] {
    const result: FactorSummary[] = [];
    for (const acc of Object.values(accumulators)) {
        const daily = acc.daily;
        if (daily.length === 0) { continue; }
        const icValues = daily.map(item => item.ic);
        const icMean = mean(icValues);
        const icStd = std(icValues);
        const icT = icStd > 0 ? icMean / (icStd / Math.sqrt(icValues.length)) : 0;
        const qMeans: number[] = [];
        for (let k = 0; k < config.quantiles; k++) {
            qMeans.push(round(mean(daily.map(item => item.q[k]))));
        }
        const spreadDaily = daily.map(item => item.q[0] - item.q[config.quantiles - 1]);
        const [spreadCiLow, spreadCiHigh] = bootstrapMeanCI(
            spreadDaily, config.bootstrapIterations,
        );
        const top = config.topKs.map((_, k) => round(mean(daily.map(item => item.top[k]))));
        const topExcess = config.topKs.map((_, k) => {
            const values = daily.map(item => item.top[k] - item.all);
            const [ciLow, ciHigh] = bootstrapMeanCI(values, config.bootstrapIterations);
            return { mean: round(mean(values)), ciLow, ciHigh };
        });

        const byYear: Record<string, FactorYearSummary> = {};
        const years = [...new Set(daily.map(item => yearOf(item.date)))].sort();
        for (const year of years) {
            const rows = daily.filter(item => yearOf(item.date) === year);
            byYear[year] = {
                nDays: rows.length,
                meanIc: round(mean(rows.map(item => item.ic))),
                q1: round(mean(rows.map(item => item.q[0]))),
                qLast: round(mean(rows.map(item => item.q[config.quantiles - 1]))),
                spread: round(mean(rows.map(item => item.q[0] - item.q[config.quantiles - 1]))),
                top1: round(mean(rows.map(item => item.top[0]))),
                topExcess: round(mean(rows.map(item => item.top[0] - item.all))),
            };
        }

        result.push({
            factor: acc.factor,
            label: FACTOR_LABELS[acc.factor],
            horizon: acc.horizon,
            nDays: daily.length,
            avgNames: round(mean(daily.map(item => item.n)), 1),
            icMean: round(icMean),
            icStd: round(icStd),
            icIr: round(icStd > 0 ? icMean / icStd : 0),
            icT: round(icT),
            icPositiveRate: round(
                icValues.filter(value => value > 0).length / icValues.length * 100, 2,
            ),
            q: qMeans,
            spread: round(mean(spreadDaily)),
            spreadCiLow,
            spreadCiHigh,
            spreadWinRate: round(
                spreadDaily.filter(value => value > 0).length / spreadDaily.length * 100, 2,
            ),
            top,
            topExcess,
            allMean: round(mean(daily.map(item => item.all))),
            byYear,
        });
    }
    result.sort((a, b) => {
        if (b.spreadCiLow !== a.spreadCiLow) { return b.spreadCiLow - a.spreadCiLow; }
        return b.icT - a.icT;
    });
    return result;
}

function forwardNet(
    series: BarSeries,
    entryDate: string,
    horizon: number,
    cost: EvalConfig,
    mode: PriceMode,
): number | null {
    const entryIndex = series.indexByDate.get(entryDate);
    if (entryIndex == null) { return null; }
    const exitIndex = entryIndex + horizon;
    if (exitIndex >= series.bars.length) { return null; }
    const entryBar = series.bars[entryIndex];
    const exitBar = series.bars[exitIndex];
    const entryPrice = mode === 'adj' ? entryBar.adjOpen : entryBar.open;
    const exitPrice = mode === 'adj' ? exitBar.adjClose : exitBar.close;
    if (!(entryPrice > 0) || !(exitPrice > 0)) { return null; }
    if (exitBar.oneWordLimitDown) { return null; }
    return calcReturn(entryPrice, exitPrice, entryBar.dateKey, exitBar.dateKey, cost).netReturn;
}

function amountOf(bar: Bar): number {
    if (bar.amount > 0) { return bar.amount; }
    return bar.volume * bar.vwap * 100;
}

function quantileMeans(pairs: Array<{ value: number; net: number }>, quantiles: number): number[] {
    const n = pairs.length;
    if (n < quantiles) { return []; }
    const result: number[] = [];
    let start = 0;
    for (let k = 0; k < quantiles; k++) {
        const end = k === quantiles - 1 ? n : Math.floor((k + 1) * n / quantiles);
        const bucket = pairs.slice(start, Math.max(end, start + 1));
        result.push(mean(bucket.map(item => item.net)));
        start = Math.max(end, start + 1);
    }
    return result;
}

/** Spearman 秩相关，输入已按任意顺序排列；值越大代表因子越看多。 */
function spearman(pairs: Array<{ value: number; net: number }>): number {
    const valueRanks = averageRanks(pairs.map(item => item.value));
    const netRanks = averageRanks(pairs.map(item => item.net));
    return pearson(valueRanks, netRanks);
}

function averageRanks(values: number[]): number[] {
    const order = values.map((value, index) => ({ value, index }));
    order.sort((a, b) => a.value - b.value);
    const ranks = new Array<number>(values.length);
    let i = 0;
    while (i < order.length) {
        let j = i;
        while (j + 1 < order.length && order[j + 1].value === order[i].value) { j++; }
        const rank = (i + j) / 2 + 1;
        for (let k = i; k <= j; k++) { ranks[order[k].index] = rank; }
        i = j + 1;
    }
    return ranks;
}

function pearson(a: number[], b: number[]): number {
    const n = a.length;
    if (n < 2) { return 0; }
    const meanA = mean(a);
    const meanB = mean(b);
    let cov = 0;
    let varA = 0;
    let varB = 0;
    for (let i = 0; i < n; i++) {
        const da = a[i] - meanA;
        const db = b[i] - meanB;
        cov += da * db;
        varA += da * da;
        varB += db * db;
    }
    if (varA <= 0 || varB <= 0) { return 0; }
    return cov / Math.sqrt(varA * varB);
}

interface MonthRange {
    key: string;
    start: string;
    end: string;
}

function monthsInRange(calendar: LoadedCalendar, startDay: string, endDay: string): MonthRange[] {
    const keys = new Set<string>();
    for (const day of calendar.calendar) {
        if (day < startDay || day > endDay) { continue; }
        keys.add(day.slice(0, 7));
    }
    return [...keys].sort().map(key => monthRange(key, startDay, endDay));
}

function monthRange(monthKey: string, startDay: string, endDay: string): MonthRange {
    const start = `${monthKey}-01`;
    const date = new Date(`${start}T00:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    date.setUTCDate(0);
    const end = date.toISOString().slice(0, 10);
    return {
        key: monthKey,
        start: start < startDay ? startDay : start,
        end: end > endDay ? endDay : end,
    };
}
