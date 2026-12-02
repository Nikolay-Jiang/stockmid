import { baseConfigKey, configHash, configKey, detailConfigKey, EVAL_VERSION } from './config';
import { evaluateExit, resolveEntry } from './core';
import { detectWv2ForDate, matchesWv2Filter } from './wv2';
import { detectLegacyWForDate } from './w-legacy';
import { computeFactor } from './factors';
import type { FactorName } from './factor-names';
import {
    BarSeries,
    ChunkData,
    LoadedCalendar,
    addDays,
    isIndexCode,
    loadCalendar,
    loadChunk,
    loadPredictions,
} from './data-loader';
import { loadNewsDaily } from '@repos/news-repo';
import { buildNewsRegimeSeries } from '../news/regime';
import {
    avgLoss,
    avgWin,
    boardOf,
    excessStats,
    mean,
    priceBucket,
    profitFactor,
    quantile,
    round,
    stats,
    yearOf,
} from './metrics';
import {
    ConfigSummary,
    EvalConfig,
    EvalReport,
    EntryMode,
    DaylogSnapshot,
    ExitRuleConfig,
    ExitResult,
    HorizonCurvePoint,
    MarketState,
    PredictionSignal,
    RankBy,
    Recommendation,
    RegimeSummary,
    SignalEval,
    YearSummary,
} from './types';

interface ConfigSpec {
    key: string;
    entryMode: EntryMode;
    horizon: number;
    exitRule: ExitRuleConfig;
    rankBy: RankBy;
    topK: number;
}

interface DateAgg {
    signal: number[];
    regime: string;
}

interface BenchmarkPoint {
    benchmarkMean: number | null;
    indexReturn: number | null;
}

/** baseKey(entry|horizon|exit) -> date -> benchmark */
type BenchmarkStore = Map<string, Map<string, BenchmarkPoint>>;

interface Accumulator {
    spec: ConfigSpec;
    signalCount: number;
    eligibleCount: number;
    fallbackCount: number;
    excluded: Map<string, number>;
    net: number[];
    gross: number[];
    mfe: number[];
    mae: number[];
    byDate: Map<string, DateAgg>;
    byBoard: Map<string, number[]>;
    byPrice: Map<string, number[]>;
    details: SignalEval[];
}

interface Candidate {
    stockCode: string;
    series: BarSeries;
}

const RECOMMENDABLE_ENTRY_MODES: EntryMode[] = ['morning_1030', 'afternoon_close', 'market_rule', 'next_open'];

/** 盘前生成的信号（目前是 YZM）才能在当日开盘执行；W 是 09:40 信号，same_open 会构成未来信息。 */
function recommendableModes(config: EvalConfig): EntryMode[] {
    if (config.source === 'shipped' && config.type === 'YZM') {
        return [...RECOMMENDABLE_ENTRY_MODES, 'same_open'];
    }
    return RECOMMENDABLE_ENTRY_MODES;
}

export interface EvaluateOptions {
    onProgress?: (message: string) => void;
}

export async function evaluateSignals(config: EvalConfig, options: EvaluateOptions = {}): Promise<EvalReport> {
    const log = options.onProgress ?? (() => undefined);
    const calendar = await loadCalendar(config.startDay, config.endDay);
    if (calendar.calendar.length === 0) {
        throw new Error('No trading calendar data in the requested range');
    }
    const isRescanW = config.source === 'rescan-w';
    const isRescan = config.source === 'rescan' || isRescanW;
    const warnings: string[] = [];
    let rawSignals: PredictionSignal[] = [];
    let signals: PredictionSignal[] = [];
    let generatedCount = 0;
    const generatedDates = new Set<string>();
    if (isRescanW) {
        warnings.push(`source=rescan-w：使用版本化旧 W 扫描（${config.wVersion}），不读取 t_Predict`);
        warnings.push('rescan-w 基于收盘后数据，next_open 是唯一可直接执行的入场；afternoon_close/signal 仅作参考');
        warnings.push('rescan-w 模式的旧口径对照不适用');
    } else if (isRescan) {
        warnings.push('source=rescan：使用 W v2 原型扫描历史日报，不读取 t_Predict');
        warnings.push('rescan 基于收盘后数据，next_open 是唯一可直接执行的入场；afternoon_close/signal 仅作参考');
        warnings.push('rescan 模式的旧口径对照不适用');
    } else {
        rawSignals = await loadPredictions(config.startDay, config.endDay, config.type);
        const stockSignals = rawSignals.filter(signal => !isIndexCode(signal.stockCode));
        if (stockSignals.length < rawSignals.length) {
            warnings.push(`剔除 ${rawSignals.length - stockSignals.length} 条指数信号（历史 W 扫描未排除指数）`);
        }
        signals = dedupeSignals(stockSignals, config.dedupeDays, warnings);
        if (config.memoTags.length > 0) {
            const before = signals.length;
            signals = signals.filter(signal => matchesMemoTags(signal.memo, config.memoTags, config.memoMatch));
            warnings.push(`Memo 标签过滤 (${config.memoMatch}: ${config.memoTags.join(' / ')})：保留 ${signals.length}/${before} 条`);
        }
    }
    const accumulators = buildAccumulators(config);
    const specs = [...accumulators.values()].map(acc => acc.spec);
    const baseSpecs = new Map<string, ConfigSpec>();
    for (const spec of specs) {
        const key = baseConfigKey(spec.entryMode, spec.horizon, spec.exitRule.name);
        if (!baseSpecs.has(key)) { baseSpecs.set(key, spec); }
    }
    const benchmarkStore: BenchmarkStore = new Map();
    const legacy = { signalCount: 0, evaluatedCount: 0, goodCount: 0 };
    let v2FilterInput = 0;
    let v2FilterPass = 0;
    let q5FilterInput = 0;
    let q5FilterPass = 0;
    let newsFilterInput = 0;
    let newsFilterPass = 0;
    const newsRegime = config.newsRegimeSide === 'all' ? null : await loadNewsRegime(config);
    const q5ThresholdCache = new Map<string, number | null>();
    if (config.includeSignals && !accumulators.has(detailConfigKey(config))) {
        warnings.push(`明细配置 ${detailConfigKey(config)} 不在本次评估配置中，signals 明细为空`);
    }
    const allowedEntryModes = recommendableModes(config);
    if (config.entryModes.some(mode => !allowedEntryModes.includes(mode))) {
        warnings.push(`signal/vwap/close/afternoon_1400 仅作参考；推荐只考虑 ${allowedEntryModes.join('/')}`);
    }
    if (config.entryModes.includes('same_open') && !(config.source === 'shipped' && config.type === 'YZM')) {
        warnings.push('same_open 只适用于盘前生成的 YZM 信号；对 09:40 的 W 信号使用会构成未来信息');
    }

    const periodGroups = isRescan ? null : groupSignalsByMonth(signals);
    const periodKeys = isRescan
        ? monthsInRange(calendar, config.startDay, config.endDay)
        : [...(periodGroups as Map<string, PredictionSignal[]>).keys()].sort();
    for (const periodKey of periodKeys) {
        const periodSignals = isRescan ? [] : (periodGroups?.get(periodKey) ?? []);
        const chunkRange = monthRange(periodKey, config);
        const signalsByDate = isRescan ? null : groupBy(periodSignals, signal => signal.dateKey);
        const dates = isRescan
            ? calendar.calendar.filter(day => day >= chunkRange.start && day <= chunkRange.end)
            : [...(signalsByDate as Map<string, PredictionSignal[]>).keys()].sort();
        log(isRescanW
            ? `加载 ${chunkRange.start} ~ ${chunkRange.end}，W ${config.wVersion} 扫描 ${dates.length} 个交易日`
            : isRescan
                ? `加载 ${chunkRange.start} ~ ${chunkRange.end}，W v2 扫描 ${dates.length} 个交易日`
                : `加载 ${chunkRange.start} ~ ${chunkRange.end}，信号 ${periodSignals.length} 条 / ${dates.length} 个信号日`);
        const chunk = await loadChunk(chunkRange.start, chunkRange.end, dates, calendar, isRescan ? 45 : 30);
        for (const date of dates) {
            const dayIndex = calendar.indexByDate.get(date);
            if (dayIndex == null) {
                warnings.push(`信号日期 ${date} 不在交易日历中，已跳过`);
                continue;
            }
            const rawDaySignals = isRescanW
                ? detectLegacyWForDate(chunk, date, calendar, config.wVersion)
                : isRescan
                    ? detectWv2ForDate(chunk, date)
                    : (signalsByDate?.get(date) ?? []);
            if (isRescan) {
                generatedCount += rawDaySignals.length;
                if (rawDaySignals.length > 0) { generatedDates.add(date); }
            }
            const q5Signals = config.q5Factors.length > 0
                ? filterQ5Signals(rawDaySignals, chunk, calendar, date, config, q5ThresholdCache)
                : rawDaySignals;
            if (config.q5Factors.length > 0) {
                q5FilterInput += rawDaySignals.length;
                q5FilterPass += q5Signals.length;
            }
            const allDaySignals = config.v2Filter && !isRescan
                ? q5Signals.filter(signal => {
                    const series = chunk.barsByStock.get(signal.stockCode);
                    return series != null && matchesWv2Filter(signal, series);
                })
                : q5Signals;
            if (config.v2Filter && !isRescan) {
                v2FilterInput += rawDaySignals.length;
                v2FilterPass += allDaySignals.length;
            }
            if (config.newsRegimeSide !== 'all') {
                newsFilterInput += allDaySignals.length;
                if (!passesNewsRegime(dayIndex, calendar, newsRegime, config)) { continue; }
                newsFilterPass += allDaySignals.length;
            }
            const market = chunk.marketByDate.get(date);
            const regime = market?.regime ?? 'unknown';
            if (config.filterRegimes.length > 0 && !config.filterRegimes.includes(regime)) {
                continue;
            }
            const daySignals = config.filterBoards.length > 0
                ? allDaySignals.filter(signal => config.filterBoards.includes(boardOf(signal.stockCode)))
                : allDaySignals;
            const daylog = chunk.daylogByDate.get(date);
            const wCodes = new Set(rawDaySignals.map(signal => signal.stockCode));
            const candidates = config.includeBenchmark
                ? buildCandidates(date, chunk, calendar, wCodes, config.filterBoards)
                : [];

            if (!isRescan && config.type === 'W') {
                for (const signal of rawDaySignals) {
                    legacy.signalCount++;
                    const series = chunk.barsByStock.get(signal.stockCode);
                    if (!series) { continue; }
                    const legacyGood = evaluateLegacySignal(signal, series, calendar);
                    if (legacyGood == null) { continue; }
                    legacy.evaluatedCount++;
                    if (legacyGood) { legacy.goodCount++; }
                }
            }

            const ranked = new Map<RankBy, PredictionSignal[]>();
            for (const rankBy of config.rankBy) {
                ranked.set(rankBy, rankSignals(daySignals, rankBy, chunk, calendar, date));
            }

            if (config.includeBenchmark) {
                for (const [baseKey, baseSpec] of baseSpecs.entries()) {
                    let byDate = benchmarkStore.get(baseKey);
                    if (!byDate) {
                        byDate = new Map<string, BenchmarkPoint>();
                        benchmarkStore.set(baseKey, byDate);
                    }
                    if (byDate.has(date)) { continue; }
                    const candidateReturns: number[] = [];
                    for (const candidate of candidates) {
                        const result = evaluateCandidate(
                            candidate,
                            baseSpec,
                            date,
                            market,
                            daylog,
                            calendar,
                            config,
                        );
                        if (result.eligible) { candidateReturns.push(result.netReturn); }
                    }
                    const indexResult = evaluateIndex(
                        baseSpec,
                        date,
                        market,
                        daylog,
                        chunk,
                        calendar,
                        config,
                    );
                    byDate.set(date, {
                        benchmarkMean: candidateReturns.length > 0 ? mean(candidateReturns) : null,
                        indexReturn: indexResult == null ? null : indexResult.grossReturn,
                    });
                }
            }

            for (const spec of specs) {
                const acc = accumulators.get(spec.key);
                if (!acc) { continue; }
                const selected = selectTopK(ranked.get(spec.rankBy) ?? [], spec.topK);
                for (const signal of selected) {
                    const series = chunk.barsByStock.get(signal.stockCode);
                    if (!series) {
                        acc.signalCount++;
                        addExclude(acc, 'no_bars');
                        continue;
                    }
                    const result = evaluateSignal(
                        signal,
                        series,
                        spec,
                        date,
                        market,
                        daylog,
                        calendar,
                        config,
                    );
                    addSignalResult(acc, result, date, config);
                }
            }
        }
        // 显式释放这一块的数据，避免多个月份累计到堆上限。
        chunk.barsByStock.clear();
        chunk.barsByDate.clear();
        chunk.daylogByDate.clear();
        chunk.marketByDate.clear();
    }

    if (config.v2Filter && !isRescan) {
        warnings.push(`W v2 filter: ${v2FilterPass}/${v2FilterInput} 条旧 W 信号通过（${v2FilterInput > 0 ? round(v2FilterPass / v2FilterInput * 100, 2) : 0}%）`);
    }
    if (config.q5Factors.length > 0) {
        warnings.push(`Q5 filter (${config.q5Mode}, q=${config.q5Quantile}, ${config.q5Factors.join(',')}): 保留 ${q5FilterPass}/${q5FilterInput} 条（${q5FilterInput > 0 ? round(q5FilterPass / q5FilterInput * 100, 2) : 0}%）`);
    }
    if (config.newsRegimeSide !== 'all') {
        if (!newsRegime) {
            warnings.push('新闻 regime 过滤已启用，但没有可用的 t_NewsDaily 数据，已按不过滤处理');
        } else {
            warnings.push(`新闻 regime(${config.newsRegimeSide}, q=${config.newsRegimeQuantile}, `
                + `${config.newsSnapshot}, T-1): 保留 ${newsFilterPass}/${newsFilterInput} 条（`
                + `${newsFilterInput > 0 ? round(newsFilterPass / newsFilterInput * 100, 2) : 0}%）`);
        }
    }
    const summary = finalizeSummary(accumulators, config, benchmarkStore);
    const recommendation = buildRecommendation(summary, config);
    const horizonCurve = buildHorizonCurve(summary, recommendation, config);
    const dataMaxDay = latestDataDay(calendar, config.endDay);
    if (dataMaxDay && dataMaxDay < config.endDay) {
        warnings.push(`数据最新日期 ${dataMaxDay} 早于请求结束日期 ${config.endDay}`);
    }
    const dateSet = isRescan ? generatedDates : new Set(signals.map(signal => signal.dateKey));
    return {
        meta: {
            evalVersion: EVAL_VERSION,
            generatedAt: new Date().toISOString(),
            startDay: config.startDay,
            endDay: config.endDay,
            configHash: configHash(config),
            rawSignalCount: isRescan ? generatedCount : rawSignals.length,
            signalCount: isRescan ? generatedCount : signals.length,
            dateCount: dateSet.size,
            tradingDayCount: countTradingDays(calendar, config.startDay, config.endDay),
            dataMaxDay,
            warnings,
        },
        config,
        legacy: {
            rule: config.type === 'W'
                ? '信号价买入，未来 5 个交易日最高价 >= 信号价 + 0.4 元'
                : '仅对 W 计算；YZM 不使用 0.4 元旧口径',
            signalCount: legacy.signalCount,
            evaluatedCount: legacy.evaluatedCount,
            goodCount: legacy.goodCount,
            goodRate: legacy.evaluatedCount > 0
                ? round(legacy.goodCount / legacy.evaluatedCount * 100, 2)
                : 0,
        },
        summary,
        recommendation,
        horizonCurve,
        detailConfig: detailConfigKey(config),
        signals: config.includeSignals ? summarySignals(accumulators, config) : [],
    };
}

function buildAccumulators(config: EvalConfig): Map<string, Accumulator> {
    const result = new Map<string, Accumulator>();
    const specs: ConfigSpec[] = [];
    for (const rankBy of config.rankBy) {
        for (const topK of config.topKPerDay) {
            for (const entryMode of config.entryModes) {
                for (const horizon of config.horizons) {
                    for (const exitRule of config.exitRules) {
                        specs.push({
                            key: configKey(entryMode, horizon, exitRule.name, rankBy, topK),
                            entryMode,
                            horizon,
                            exitRule,
                            rankBy,
                            topK,
                        });
                    }
                }
            }
        }
    }
    for (const spec of specs) {
        result.set(spec.key, {
            spec,
            signalCount: 0,
            eligibleCount: 0,
            fallbackCount: 0,
            excluded: new Map<string, number>(),
            net: [],
            gross: [],
            mfe: [],
            mae: [],
            byDate: new Map<string, DateAgg>(),
            byBoard: new Map<string, number[]>(),
            byPrice: new Map<string, number[]>(),
            details: [],
        });
    }
    return result;
}

function evaluateSignal(
    signal: PredictionSignal,
    series: BarSeries,
    spec: ConfigSpec,
    date: string,
    market: MarketState | undefined,
    daylog: Map<string, DaylogSnapshot> | undefined,
    calendar: LoadedCalendar,
    config: EvalConfig,
): SignalEval {
    const entry = resolveEntry({
        stockCode: signal.stockCode,
        signalDate: date,
        mode: spec.entryMode,
        signalPrice: signal.price,
        series,
        calendar: calendar.calendar,
        calendarIndex: calendar.indexByDate,
        daylog,
        market,
        config,
    });
    if (!entry.eligible) {
        return baseSignalEval(signal, series, spec, date, entry.entryDateKey, entry.price, false, entry.excludeReason, entry.fallback);
    }
    const exit = evaluateExit({
        entry,
        series,
        calendar: calendar.calendar,
        horizon: spec.horizon,
        exitRule: spec.exitRule,
        config,
    });
    if (exit.incomplete) {
        return baseSignalEval(signal, series, spec, date, entry.entryDateKey, entry.price, false, 'incomplete_exit', entry.fallback);
    }
    return {
        predictKey: signal.predictKey,
        stockCode: signal.stockCode,
        signalDate: date,
        signalPrice: round(signal.price, 4),
        entryMode: entry.mode,
        horizon: spec.horizon,
        exitRule: spec.exitRule.name,
        entryDate: entry.entryDateKey,
        entryPrice: round(entry.price, 4),
        entryFallback: entry.fallback,
        exitDate: exit.exitDateKey,
        exitPrice: exit.exitPrice,
        exitReason: exit.exitReason,
        grossReturn: exit.grossReturn,
        netReturn: exit.netReturn,
        mfe: exit.mfe,
        mae: exit.mae,
        barsHeld: exit.barsHeld,
        eligible: !exit.limitDownExit,
        excludeReason: exit.limitDownExit ? 'limit_down_exit' : undefined,
        limitDownExit: exit.limitDownExit,
        staleExitDays: exit.staleExitDays,
        rsi7: round(signal.rsi7, 2),
        board: boardOf(signal.stockCode),
        priceBucket: priceBucket(entry.price),
        regime: market?.regime ?? 'unknown',
        memo: signal.memo,
    };
}

function evaluateCandidate(
    candidate: Candidate,
    spec: ConfigSpec,
    date: string,
    market: MarketState | undefined,
    daylog: Map<string, DaylogSnapshot> | undefined,
    calendar: LoadedCalendar,
    config: EvalConfig,
): SignalEval {
    const entry = resolveEntry({
        stockCode: candidate.stockCode,
        signalDate: date,
        mode: spec.entryMode,
        series: candidate.series,
        calendar: calendar.calendar,
        calendarIndex: calendar.indexByDate,
        daylog,
        market,
        config,
    });
    if (!entry.eligible) {
        return baseCandidateEval(candidate.stockCode, spec, date, entry.entryDateKey, entry.price, entry.excludeReason);
    }
    const exit = evaluateExit({
        entry,
        series: candidate.series,
        calendar: calendar.calendar,
        horizon: spec.horizon,
        exitRule: spec.exitRule,
        config,
    });
    if (exit.incomplete) {
        return baseCandidateEval(candidate.stockCode, spec, date, entry.entryDateKey, entry.price, 'incomplete_exit');
    }
    return {
        predictKey: '',
        stockCode: candidate.stockCode,
        signalDate: date,
        signalPrice: 0,
        entryMode: spec.entryMode,
        horizon: spec.horizon,
        exitRule: spec.exitRule.name,
        entryDate: entry.entryDateKey,
        entryPrice: round(entry.price, 4),
        entryFallback: entry.fallback,
        exitDate: exit.exitDateKey,
        exitPrice: exit.exitPrice,
        exitReason: exit.exitReason,
        grossReturn: exit.grossReturn,
        netReturn: exit.netReturn,
        mfe: exit.mfe,
        mae: exit.mae,
        barsHeld: exit.barsHeld,
        eligible: !exit.limitDownExit,
        excludeReason: exit.limitDownExit ? 'limit_down_exit' : undefined,
        limitDownExit: exit.limitDownExit,
        staleExitDays: exit.staleExitDays,
        rsi7: 0,
        board: boardOf(candidate.stockCode),
        priceBucket: priceBucket(entry.price),
        regime: market?.regime ?? 'unknown',
        memo: null,
    };
}

function evaluateIndex(
    spec: ConfigSpec,
    date: string,
    market: MarketState | undefined,
    daylog: Map<string, DaylogSnapshot> | undefined,
    chunk: ChunkData,
    calendar: LoadedCalendar,
    config: EvalConfig,
): ExitResult | null {
    const series = chunk.barsByStock.get('sh000300');
    if (!series) { return null; }
    const entry = resolveEntry({
        stockCode: 'sh000300',
        signalDate: date,
        mode: spec.entryMode,
        series,
        calendar: calendar.calendar,
        calendarIndex: calendar.indexByDate,
        daylog,
        market,
        config,
    });
    if (!entry.eligible) { return null; }
    const exit = evaluateExit({
        entry,
        series,
        calendar: calendar.calendar,
        horizon: spec.horizon,
        exitRule: spec.exitRule,
        config,
    });
    return exit.incomplete ? null : exit;
}

function evaluateLegacySignal(
    signal: PredictionSignal,
    series: BarSeries,
    calendar: LoadedCalendar,
): boolean | null {
    if (!(signal.price > 0)) { return null; }
    const start = calendar.indexByDate.get(signal.dateKey);
    if (start == null) { return null; }
    let maxHigh = -Infinity;
    let found = false;
    const end = Math.min(start + 5, calendar.calendar.length - 1);
    for (let index = start + 1; index <= end; index++) {
        const bar = series.byDate.get(calendar.calendar[index]);
        if (!bar) { continue; }
        found = true;
        if (bar.high > maxHigh) { maxHigh = bar.high; }
    }
    if (!found) { return null; }
    return maxHigh - signal.price >= 0.4;
}

function rankSignals(
    signals: PredictionSignal[],
    rankBy: RankBy,
    chunk: ChunkData,
    calendar: LoadedCalendar,
    date: string,
): PredictionSignal[] {
    if (rankBy === 'none') { return signals; }
    const dateIndex = calendar.indexByDate.get(date);
    // BB/WIDTH 不能取信号日全天值，否则对 09:40 的信号构成未来信息；
    // 统一使用上一交易日已知的 BB/WIDTH。
    const prevDate = dateIndex != null && dateIndex > 0
        ? calendar.calendar[dateIndex - 1]
        : null;
    const sorted = [...signals];
    const valueOf = (signal: PredictionSignal): number => {
        switch (rankBy) {
            case 'rsi7_low':
                return Number.isFinite(signal.rsi7) ? signal.rsi7 : Infinity;
            case 'rsi7_high':
                return Number.isFinite(signal.rsi7) ? -signal.rsi7 : Infinity;
            case 'bb_low': {
                const value = prevDate == null
                    ? undefined
                    : chunk.barsByStock.get(signal.stockCode)?.byDate.get(prevDate)?.bb;
                return value != null && Number.isFinite(value) ? value : Infinity;
            }
            case 'width_low': {
                const value = prevDate == null
                    ? undefined
                    : chunk.barsByStock.get(signal.stockCode)?.byDate.get(prevDate)?.width;
                return value != null && Number.isFinite(value) ? value : Infinity;
            }
            case 'price_low':
                return signal.price;
            case 'v2_score':
                return -(signal.v2Score ?? 0);
            default:
                return 0;
        }
    };
    sorted.sort((a, b) => {
        const diff = valueOf(a) - valueOf(b);
        if (diff !== 0) { return diff; }
        return a.stockCode.localeCompare(b.stockCode);
    });
    return sorted;
}

function selectTopK(signals: PredictionSignal[], topK: number): PredictionSignal[] {
    if (topK <= 0 || topK >= signals.length) { return signals; }
    return signals.slice(0, topK);
}

function buildCandidates(
    date: string,
    chunk: ChunkData,
    calendar: LoadedCalendar,
    excludeCodes: Set<string>,
    boards: string[],
): Candidate[] {
    const index = calendar.indexByDate.get(date);
    if (index == null || index === 0) { return []; }
    const prevDate = calendar.calendar[index - 1];
    const prevBars = chunk.barsByDate.get(prevDate);
    const todayBars = chunk.barsByDate.get(date);
    if (!prevBars || !todayBars) { return []; }
    const result: Candidate[] = [];
    for (const [stockCode, prevBar] of prevBars) {
        if (excludeCodes.has(stockCode)) { continue; }
        if (isIndexCode(stockCode)) { continue; }
        if (boards.length > 0 && !boards.includes(boardOf(stockCode))) { continue; }
        if (!(prevBar.rsi7 < 30)) { continue; }
        if (!(prevBar.close >= 15)) { continue; }
        if (!(prevBar.volume > 0)) { continue; }
        if (!todayBars.has(stockCode)) { continue; }
        const series = chunk.barsByStock.get(stockCode);
        if (!series) { continue; }
        result.push({ stockCode, series });
    }
    return result;
}

function addSignalResult(
    acc: Accumulator,
    result: SignalEval,
    date: string,
    config: EvalConfig,
): void {
    acc.signalCount++;
    if (!result.eligible) {
        addExclude(acc, result.excludeReason ?? 'ineligible');
        if (isDetail(acc, config)) { acc.details.push(result); }
        return;
    }
    acc.eligibleCount++;
    if (result.entryFallback) { acc.fallbackCount++; }
    acc.net.push(result.netReturn);
    acc.gross.push(result.grossReturn);
    acc.mfe.push(result.mfe);
    acc.mae.push(result.mae);
    const bucket = ensureDateAgg(acc, date, result.regime);
    bucket.signal.push(result.netReturn);
    pushGroup(acc.byBoard, result.board, result.netReturn);
    pushGroup(acc.byPrice, result.priceBucket, result.netReturn);
    if (isDetail(acc, config)) { acc.details.push(result); }
}

function ensureDateAgg(acc: Accumulator, date: string, regime: string): DateAgg {
    let bucket = acc.byDate.get(date);
    if (!bucket) {
        bucket = { signal: [], regime };
        acc.byDate.set(date, bucket);
    }
    return bucket;
}

function pushGroup(map: Map<string, number[]>, key: string, value: number): void {
    let values = map.get(key);
    if (!values) {
        values = [];
        map.set(key, values);
    }
    values.push(value);
}

function addExclude(acc: Accumulator, reason: string): void {
    acc.excluded.set(reason, (acc.excluded.get(reason) ?? 0) + 1);
}

function isDetail(acc: Accumulator, config: EvalConfig): boolean {
    return config.includeSignals && acc.spec.key === detailConfigKey(config);
}

function finalizeSummary(
    accumulators: Map<string, Accumulator>,
    config: EvalConfig,
    benchmarkStore: BenchmarkStore,
): ConfigSummary[] {
    const result: ConfigSummary[] = [];
    for (const acc of accumulators.values()) {
        const summary = summarize(acc, config, benchmarkStore);
        result.push(summary);
    }
    result.sort((a, b) => {
        if (b.recommendationScore !== a.recommendationScore) {
            return b.recommendationScore - a.recommendationScore;
        }
        return b.eligibleCount - a.eligibleCount;
    });
    return result;
}

function summarize(acc: Accumulator, config: EvalConfig, benchmarkStore: BenchmarkStore): ConfigSummary {
    const netStats = stats(acc.net);
    const grossStats = stats(acc.gross);
    const mfeStats = stats(acc.mfe);
    const maeStats = stats(acc.mae);
    const dates = [...acc.byDate.keys()].sort();
    const dailySignal = dates
        .map(date => acc.byDate.get(date))
        .filter((bucket): bucket is DateAgg => !!bucket && bucket.signal.length > 0)
        .map(bucket => mean(bucket.signal));
    const dailyNet = dailySignal.length > 0 ? round(mean(dailySignal)) : 0;
    const baseKey = baseConfigKey(acc.spec.entryMode, acc.spec.horizon, acc.spec.exitRule.name);
    const benchmarkByDate = benchmarkStore.get(baseKey);

    const samePoolDaily: number[] = [];
    const indexDaily: number[] = [];
    for (const date of dates) {
        const bucket = acc.byDate.get(date);
        if (!bucket || bucket.signal.length === 0) { continue; }
        const signalMean = mean(bucket.signal);
        const point = benchmarkByDate?.get(date);
        if (point?.benchmarkMean != null) {
            samePoolDaily.push(signalMean - point.benchmarkMean);
        }
        if (point?.indexReturn != null) {
            indexDaily.push(signalMean - point.indexReturn);
        }
    }
    const samePoolExcess = config.includeBenchmark ? excessStats(samePoolDaily, config.bootstrapIterations) : null;
    const indexExcess = config.includeBenchmark ? excessStats(indexDaily, config.bootstrapIterations) : null;

    const byYear: Record<string, YearSummary> = {};
    const byRegime: Record<string, RegimeSummary> = {};
    for (const date of dates) {
        const bucket = acc.byDate.get(date);
        if (!bucket || bucket.signal.length === 0) { continue; }
        const year = yearOf(date);
        const regime = bucket.regime;
        const yearEntry = byYear[year] ?? { signalCount: 0, dateCount: 0, meanNet: 0, winRate: 0, meanExcess: null, excessCiLow: null, excessCiHigh: null };
        const regimeEntry = byRegime[regime] ?? { signalCount: 0, dateCount: 0, meanNet: 0, winRate: 0, meanExcess: null };
        yearEntry.signalCount += bucket.signal.length;
        yearEntry.dateCount++;
        regimeEntry.signalCount += bucket.signal.length;
        regimeEntry.dateCount++;
        byYear[year] = yearEntry;
        byRegime[regime] = regimeEntry;
    }
    for (const year of Object.keys(byYear)) {
        const yearBuckets = dates
            .filter(date => yearOf(date) === year)
            .map(date => acc.byDate.get(date))
            .filter((bucket): bucket is DateAgg => !!bucket && bucket.signal.length > 0);
        const yearNet = yearBuckets.flatMap(bucket => bucket.signal);
        const yearDaily = yearBuckets.map(bucket => mean(bucket.signal));
        const yearExcess: number[] = [];
        for (const date of dates.filter(item => yearOf(item) === year)) {
            const bucket = acc.byDate.get(date);
            const point = benchmarkByDate?.get(date);
            if (!bucket || bucket.signal.length === 0 || point?.benchmarkMean == null) { continue; }
            yearExcess.push(mean(bucket.signal) - point.benchmarkMean);
        }
        const excess = excessStats(yearExcess, config.bootstrapIterations);
        byYear[year] = {
            signalCount: yearNet.length,
            dateCount: yearBuckets.length,
            meanNet: round(mean(yearDaily)),
            winRate: round(yearNet.filter(value => value > 0).length / yearNet.length * 100, 2),
            meanExcess: yearExcess.length > 0 ? excess.mean : null,
            excessCiLow: yearExcess.length > 0 ? excess.ciLow : null,
            excessCiHigh: yearExcess.length > 0 ? excess.ciHigh : null,
        };
    }
    for (const regime of Object.keys(byRegime)) {
        const buckets = dates
            .filter(date => acc.byDate.get(date)?.regime === regime)
            .map(date => acc.byDate.get(date))
            .filter((bucket): bucket is DateAgg => !!bucket && bucket.signal.length > 0);
        const regimeNet = buckets.flatMap(bucket => bucket.signal);
        const regimeDaily = buckets.map(bucket => mean(bucket.signal));
        const regimeExcess: number[] = [];
        for (const date of dates.filter(item => acc.byDate.get(item)?.regime === regime)) {
            const bucket = acc.byDate.get(date);
            const point = benchmarkByDate?.get(date);
            if (!bucket || bucket.signal.length === 0 || point?.benchmarkMean == null) { continue; }
            regimeExcess.push(mean(bucket.signal) - point.benchmarkMean);
        }
        byRegime[regime] = {
            signalCount: regimeNet.length,
            dateCount: buckets.length,
            meanNet: round(mean(regimeDaily)),
            winRate: regimeNet.length > 0
                ? round(regimeNet.filter(value => value > 0).length / regimeNet.length * 100, 2)
                : 0,
            meanExcess: regimeExcess.length > 0 ? round(mean(regimeExcess)) : null,
        };
    }

    const score = samePoolExcess != null
        ? samePoolExcess.ciLow
        : (samePoolExcess == null && indexExcess != null ? indexExcess.ciLow : dailyNet);

    return {
        key: acc.spec.key,
        entryMode: acc.spec.entryMode,
        horizon: acc.spec.horizon,
        exitRule: acc.spec.exitRule.name,
        rankBy: acc.spec.rankBy,
        topK: acc.spec.topK,
        signalCount: acc.signalCount,
        eligibleCount: acc.eligibleCount,
        excludedCount: acc.signalCount - acc.eligibleCount,
        fallbackCount: acc.fallbackCount,
        fallbackRate: acc.eligibleCount > 0 ? round(acc.fallbackCount / acc.eligibleCount * 100, 2) : 0,
        dateCount: dailySignal.length,
        net: netStats,
        gross: grossStats,
        mfe: mfeStats,
        mae: maeStats,
        profitFactor: profitFactor(acc.net),
        avgWin: avgWin(acc.net),
        avgLoss: avgLoss(acc.net),
        dateEqualNet: dailyNet,
        samePoolExcess,
        indexExcess,
        byYear,
        byRegime,
        byBoard: mapStats(acc.byBoard),
        byPriceBucket: mapStats(acc.byPrice),
        excludeReasons: Object.fromEntries([...acc.excluded.entries()].sort((a, b) => b[1] - a[1])),
        recommendationScore: round(score),
    };
}

function mapStats(map: Map<string, number[]>): Record<string, ReturnType<typeof stats>> {
    const result: Record<string, ReturnType<typeof stats>> = {};
    for (const [key, values] of map.entries()) {
        result[key] = stats(values);
    }
    return result;
}

function buildRecommendation(summary: ConfigSummary[], config: EvalConfig): Recommendation {
    const allowedModes = config.source === 'rescan' || config.source === 'rescan-w'
        ? (['next_open'] as EntryMode[])
        : recommendableModes(config);
    const valid = summary.filter(item =>
        allowedModes.includes(item.entryMode)
        && item.eligibleCount >= config.minSignals
        && item.dateCount >= config.minDates
        && item.fallbackRate <= 10
        && item.dateEqualNet > 0
        && (item.samePoolExcess == null || item.samePoolExcess.mean > 0),
    );
    if (valid.length === 0) {
        return {
            entryMode: null,
            horizon: null,
            exitRule: null,
            rankBy: null,
            topK: null,
            confidence: 'none',
            score: 0,
            reason: `没有可推荐入场模式同时满足样本门槛、回退率 <=10% 且扣费后日期等权收益 >0（${config.minSignals} 信号 / ${config.minDates} 交易日）`,
            validUntil: addMonths(config.endDay, 3),
        };
    }
    const best = valid[0];
    const excess = best.samePoolExcess ?? best.indexExcess;
    const excessMean = excess?.mean ?? best.dateEqualNet;
    if (excessMean <= 0) {
        return {
            entryMode: null,
            horizon: null,
            exitRule: null,
            rankBy: null,
            topK: null,
            confidence: 'none',
            score: best.recommendationScore,
            reason: `最佳可推荐配置的超额收益为 ${excessMean}%，当前没有正期望，不建议调整持有期`,
            validUntil: addMonths(config.endDay, 3),
        };
    }
    const yearly = Object.entries(best.byYear)
        .filter(([, value]) => value.signalCount >= 10)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([year, value]) => ({ year, net: value.meanNet }));
    const positiveYearCount = yearly.filter(item => item.net > 0).length;
    const negativeYearCount = yearly.filter(item => item.net <= 0).length;
    const bestYear = yearly.length > 0
        ? yearly.reduce((bestItem, item) => item.net > bestItem.net ? item : bestItem, yearly[0])
        : null;
    const exBestNets = bestYear == null ? [] : yearly.filter(item => item.year !== bestYear.year).map(item => item.net);
    const netExBestYear = exBestNets.length > 0 ? round(mean(exBestNets)) : null;
    const lastTwo = yearly.slice(-2);
    const lastTwoYearsNet = lastTwo.length > 0 ? round(mean(lastTwo.map(item => item.net))) : null;

    let confidence: Recommendation['confidence'] = 'low';
    if (excess != null && excess.ciLow > 0) {
        const stableAcrossYears = negativeYearCount === 0;
        const robustExBest = netExBestYear != null && netExBestYear > 0;
        const recentPositive = lastTwoYearsNet != null && lastTwoYearsNet > 0;
        if (stableAcrossYears && robustExBest && recentPositive) {
            confidence = 'high';
        } else if (robustExBest && recentPositive) {
            confidence = 'medium';
        }
    }
    const robustness = netExBestYear == null
        ? ''
        : `；剔除最佳年份后净收益 ${netExBestYear}%，最近两年净收益 ${lastTwoYearsNet}%`;
    const reason = excess != null
        ? `同日同池/指数超额 ${excess.mean}%，95% CI [${excess.ciLow}, ${excess.ciHigh}]，${excess.nDates} 个交易日，回退率 ${best.fallbackRate}%${robustness}`
        : `日期等权净收益 ${best.dateEqualNet}%，缺少基准数据，回退率 ${best.fallbackRate}%${robustness}`;
    return {
        entryMode: best.entryMode,
        horizon: best.horizon,
        exitRule: best.exitRule,
        rankBy: best.rankBy,
        topK: best.topK,
        confidence,
        score: best.recommendationScore,
        reason,
        validUntil: addMonths(config.endDay, 3),
        netExBestYear,
        lastTwoYearsNet,
        positiveYearCount,
        negativeYearCount,
    };
}

function buildHorizonCurve(
    summary: ConfigSummary[],
    recommendation: Recommendation,
    config: EvalConfig,
): HorizonCurvePoint[] {
    const entryMode = recommendation.entryMode ?? config.detailEntryMode;
    const exitRule = recommendation.exitRule ?? config.detailExitRule;
    const rankBy = recommendation.rankBy ?? config.detailRankBy;
    const topK = recommendation.topK ?? config.detailTopK;
    return summary
        .filter(item => item.entryMode === entryMode && item.exitRule === exitRule
            && item.rankBy === rankBy && item.topK === topK)
        .sort((a, b) => a.horizon - b.horizon)
        .map(item => ({
            horizon: item.horizon,
            rankBy: item.rankBy,
            topK: item.topK,
            meanExcess: item.samePoolExcess?.mean ?? null,
            ciLow: item.samePoolExcess?.ciLow ?? null,
            ciHigh: item.samePoolExcess?.ciHigh ?? null,
            meanNet: item.dateEqualNet,
            signalCount: item.eligibleCount,
        }));
}

function summarySignals(accumulators: Map<string, Accumulator>, config: EvalConfig): SignalEval[] {
    const acc = accumulators.get(detailConfigKey(config));
    return acc ? acc.details : [];
}

function baseSignalEval(
    signal: PredictionSignal,
    _series: BarSeries,
    spec: ConfigSpec,
    date: string,
    entryDate: string,
    entryPrice: number,
    eligible: boolean,
    excludeReason: string | undefined,
    entryFallback: boolean,
): SignalEval {
    return {
        predictKey: signal.predictKey,
        stockCode: signal.stockCode,
        signalDate: date,
        signalPrice: round(signal.price, 4),
        entryMode: spec.entryMode,
        horizon: spec.horizon,
        exitRule: spec.exitRule.name,
        entryDate,
        entryPrice: round(entryPrice, 4),
        entryFallback,
        exitDate: entryDate,
        exitPrice: 0,
        exitReason: 'incomplete',
        grossReturn: 0,
        netReturn: 0,
        mfe: 0,
        mae: 0,
        barsHeld: 0,
        eligible,
        excludeReason,
        limitDownExit: false,
        staleExitDays: 0,
        rsi7: round(signal.rsi7, 2),
        board: boardOf(signal.stockCode),
        priceBucket: priceBucket(entryPrice),
        regime: 'unknown',
        memo: signal.memo,
    };
}

function baseCandidateEval(
    stockCode: string,
    spec: ConfigSpec,
    date: string,
    entryDate: string,
    entryPrice: number,
    excludeReason: string | undefined,
): SignalEval {
    return {
        predictKey: '',
        stockCode,
        signalDate: date,
        signalPrice: 0,
        entryMode: spec.entryMode,
        horizon: spec.horizon,
        exitRule: spec.exitRule.name,
        entryDate,
        entryPrice: round(entryPrice, 4),
        entryFallback: false,
        exitDate: entryDate,
        exitPrice: 0,
        exitReason: 'incomplete',
        grossReturn: 0,
        netReturn: 0,
        mfe: 0,
        mae: 0,
        barsHeld: 0,
        eligible: false,
        excludeReason,
        limitDownExit: false,
        staleExitDays: 0,
        rsi7: 0,
        board: boardOf(stockCode),
        priceBucket: priceBucket(entryPrice),
        regime: 'unknown',
        memo: null,
    };
}

function groupSignalsByMonth(signals: PredictionSignal[]): Map<string, PredictionSignal[]> {
    const result = new Map<string, PredictionSignal[]>();
    for (const signal of signals) {
        if (!signal.dateKey) { continue; }
        const key = signal.dateKey.slice(0, 7);
        let list = result.get(key);
        if (!list) {
            list = [];
            result.set(key, list);
        }
        list.push(signal);
    }
    return result;
}

function groupBy<T>(items: T[], keyOf: (item: T) => string): Map<string, T[]> {
    const result = new Map<string, T[]>();
    for (const item of items) {
        const key = keyOf(item);
        let list = result.get(key);
        if (!list) {
            list = [];
            result.set(key, list);
        }
        list.push(item);
    }
    return result;
}

function monthsInRange(calendar: LoadedCalendar, startDay: string, endDay: string): string[] {
    const months = new Set<string>();
    for (const day of calendar.calendar) {
        if (day < startDay || day > endDay) { continue; }
        months.add(day.slice(0, 7));
    }
    return [...months].sort();
}

function monthRange(monthKey: string, config: EvalConfig): { start: string; end: string } {
    const start = `${monthKey}-01`;
    const date = new Date(`${start}T00:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    date.setUTCDate(0);
    const end = date.toISOString().slice(0, 10);
    return {
        start: start < config.startDay ? config.startDay : start,
        end: end > config.endDay ? config.endDay : end,
    };
}

/**
 * Q5 排除：用 T-1 收盘的因子值，和全市场 T-1 横截面的低分位阈值比较。
 * W 是 09:40 信号、YZM 是盘前信号，因此不能用信号日当天收盘数据。
 */
function filterQ5Signals(
    signals: PredictionSignal[],
    chunk: ChunkData,
    calendar: LoadedCalendar,
    date: string,
    config: EvalConfig,
    cache: Map<string, number | null>,
): PredictionSignal[] {
    if (signals.length === 0) { return signals; }
    const dateIndex = calendar.indexByDate.get(date);
    if (dateIndex == null || dateIndex === 0) { return signals; }
    const prevDate = calendar.calendar[dateIndex - 1];
    const thresholds = new Map<FactorName, number | null>();
    for (const factor of config.q5Factors) {
        thresholds.set(factor, q5Threshold(factor, prevDate, chunk, config, cache));
    }
    return signals.filter(signal => {
        const series = chunk.barsByStock.get(signal.stockCode);
        if (!series) { return true; }
        const index = series.indexByDate.get(prevDate);
        if (index == null) { return true; }
        const flags: boolean[] = [];
        for (const factor of config.q5Factors) {
            const value = computeFactor(series, index, factor);
            const threshold = thresholds.get(factor) ?? null;
            flags.push(value != null && threshold != null && value <= threshold);
        }
        if (flags.length === 0) { return true; }
        const excluded = config.q5Mode === 'all' ? flags.every(Boolean) : flags.some(Boolean);
        return !excluded;
    });
}

function q5Threshold(
    factor: FactorName,
    prevDate: string,
    chunk: ChunkData,
    config: EvalConfig,
    cache: Map<string, number | null>,
): number | null {
    const key = `${prevDate}|${factor}`;
    if (cache.has(key)) { return cache.get(key) ?? null; }
    const bars = chunk.barsByDate.get(prevDate);
    if (!bars) {
        cache.set(key, null);
        return null;
    }
    const values: number[] = [];
    for (const [code] of bars) {
        if (isIndexCode(code)) { continue; }
        const series = chunk.barsByStock.get(code);
        if (!series) { continue; }
        const index = series.indexByDate.get(prevDate);
        if (index == null) { continue; }
        const bar = series.bars[index];
        if (!(bar.close >= config.q5MinPrice) || !(bar.volume > 0)) { continue; }
        const value = computeFactor(series, index, factor);
        if (value != null) { values.push(value); }
    }
    if (values.length < 100) {
        cache.set(key, null);
        return null;
    }
    values.sort((a, b) => a - b);
    const threshold = quantile(values, config.q5Quantile);
    cache.set(key, threshold);
    return threshold;
}

function matchesMemoTags(memo: string | null, tags: string[], match: 'any' | 'all'): boolean {
    if (tags.length === 0) { return true; }
    const text = memo ?? '';
    return match === 'all'
        ? tags.every(tag => text.includes(tag))
        : tags.some(tag => text.includes(tag));
}

function dedupeSignals(signals: PredictionSignal[], days: number, warnings: string[]): PredictionSignal[] {
    if (days <= 0) { return signals; }
    const kept: PredictionSignal[] = [];
    const lastByStock = new Map<string, string>();
    let removed = 0;
    for (const signal of signals) {
        const last = lastByStock.get(signal.stockCode);
        if (last && diffDays(last, signal.dateKey) <= days) {
            removed++;
            continue;
        }
        lastByStock.set(signal.stockCode, signal.dateKey);
        kept.push(signal);
    }
    if (removed > 0) {
        warnings.push(`按 ${days} 天窗口去重，移除 ${removed} 条重复信号`);
    }
    return kept;
}

function diffDays(from: string, to: string): number {
    const a = new Date(`${from}T00:00:00.000Z`).getTime();
    const b = new Date(`${to}T00:00:00.000Z`).getTime();
    return Math.round((b - a) / 86400000);
}

function countTradingDays(calendar: LoadedCalendar, startDay: string, endDay: string): number {
    return calendar.calendar.filter(day => day >= startDay && day <= endDay).length;
}

function latestDataDay(calendar: LoadedCalendar, endDay: string): string | null {
    let result: string | null = null;
    for (const day of calendar.calendar) {
        if (day > endDay) { break; }
        result = day;
    }
    return result;
}

function addMonths(day: string, months: number): string {
    const date = new Date(`${day}T00:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + months);
    return date.toISOString().slice(0, 10);
}

interface NewsRegimeContext {
    values: Map<string, number>;
    threshold: number;
}

async function loadNewsRegime(config: EvalConfig): Promise<NewsRegimeContext | null> {
    const daily = await loadNewsDaily(
        addDays(config.startDay, -15),
        config.endDay,
        config.newsSnapshot,
    );
    const series = buildNewsRegimeSeries(daily, config.startDay, config.endDay);
    if (series.size === 0) { return null; }
    const scores = [...series.values()].map(point => point.score).sort((a, b) => a - b);
    return {
        values: new Map([...series.entries()].map(([date, point]) => [date, point.score])),
        threshold: quantile(scores, config.newsRegimeQuantile),
    };
}

/** 用 T-1 的新闻 regime 判断当天是否允许交易；数据缺失时保留。 */
function passesNewsRegime(
    dayIndex: number,
    calendar: LoadedCalendar,
    context: NewsRegimeContext | null,
    config: EvalConfig,
): boolean {
    if (!context) { return true; }
    const prevDate = calendar.calendar[dayIndex - 1];
    if (!prevDate) { return true; }
    const value = context.values.get(prevDate);
    if (value == null) { return true; }
    return config.newsRegimeSide === 'high'
        ? value >= context.threshold
        : value <= context.threshold;
}
