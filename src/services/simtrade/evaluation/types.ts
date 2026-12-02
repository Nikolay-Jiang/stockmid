import type { FactorName } from './factor-names';

/**
 * W 评估模块的公共类型。
 *
 * 设计原则：
 * - 信号质量与可执行策略分开看；
 * - 入场、持有期、退出规则都显式建模；
 * - 同时保留“信号加权”和“日期等权”两种口径。
 */

export type EntryMode =
    | 'signal'
    | 'vwap'
    | 'close'
    | 'same_open'
    | 'next_open'
    | 'morning_1030'
    | 'afternoon_1400'
    | 'afternoon_close'
    | 'market_rule';

export type ExitRuleName = 'fixed' | 'tp3sl2' | 'tp5sl3' | 'atr';

export type RankBy =
    | 'none' | 'rsi7_low' | 'rsi7_high' | 'bb_low' | 'width_low' | 'price_low' | 'v2_score';

export type EvalSource = 'shipped' | 'rescan' | 'rescan-w';

export type WVersion = 'v0' | 'v1' | 'v2' | 'v3';

export interface ExitRuleConfig {
    name: ExitRuleName;
    takeProfitPct?: number;
    stopLossPct?: number;
    atrTakeProfit?: number;
    atrStopLoss?: number;
}

export interface EvalConfig {
    startDay: string;
    endDay: string;
    type: string;
    source: EvalSource;
    wVersion: WVersion;
    entryModes: EntryMode[];
    horizons: number[];
    exitRules: ExitRuleConfig[];
    rankBy: RankBy[];
    topKPerDay: number[];
    filterBoards: string[];
    filterRegimes: string[];
    /** 对 shipped 信号应用 W v2 价格结构/量能/趋势过滤 */
    v2Filter: boolean;
    /** 只保留 Memo 命中指定标签的信号；空数组表示不过滤 */
    memoTags: string[];
    /** any=命中任一标签，all=必须全部命中 */
    memoMatch: 'any' | 'all';
    /** Q5 排除过滤器：用 T-1 收盘的因子值，剔除处于全市场最低分位的信号 */
    q5Factors: FactorName[];
    /** Q5 分位阈值，默认 0.2（最低 20%） */
    q5Quantile: number;
    /** any=任一因子处于 Q5 即剔除，all=全部因子处于 Q5 才剔除 */
    q5Mode: 'any' | 'all';
    /** 计算 Q5 阈值时的最低股价，默认 15 */
    q5MinPrice: number;

    /** 新闻 regime 过滤：all=不过滤；high=只做高分区；low=只做低分区 */
    newsRegimeSide: 'all' | 'high' | 'low';
    /** 分位阈值，默认 0.5（中位数） */
    newsRegimeQuantile: number;
    /** 使用哪个快照，默认 pm；过滤时取 T-1 的该快照 */
    newsSnapshot: 'am' | 'pm';

    // 成本
    positionSize: number;
    commissionRate: number;
    minCommission: number;
    transferFeeRate: number;
    slippageRate: number;
    stampDutyRate: number;
    stampDutyRateBefore: number;
    stampDutyChangeDay: string;

    // 市场状态 / market_rule
    strongBreadth: number;
    weakBreadth: number;
    indexStrongRet: number;
    indexWeakRet: number;

    // 统计
    bootstrapIterations: number;
    minSignals: number;
    minDates: number;
    dedupeDays: number;
    includeBenchmark: boolean;
    includeSignals: boolean;
    detailEntryMode: EntryMode;
    detailHorizon: number;
    detailExitRule: ExitRuleName;
    detailRankBy: RankBy;
    detailTopK: number;

    // 缓存
    cache: boolean;
    refresh: boolean;
    outputDir: string;
}

export interface Bar {
    stockCode: string;
    dateKey: string;
    open: number;
    close: number;
    high: number;
    low: number;
    volume: number;
    /** 当日成交额（元） */
    amount: number;
    vwap: number;
    rsi7: number;
    rsi14: number;
    bb: number;
    width: number;
    prevClose: number | null;
    atr14: number | null;
    oneWordLimitUp: boolean;
    oneWordLimitDown: boolean;
    /** 相对昨收的开盘跳空超过板块阈值，可能是除权/异常数据 */
    gapAnomaly: boolean;

    // ---- 参考数据（t_StockAdjust / t_StockShareCapital / t_StockSector）----
    /** 后复权因子；无复权数据时为 1 */
    adjFactor: number;
    adjOpen: number;
    adjClose: number;
    adjHigh: number;
    adjLow: number;
    /** 过去 12 个月每股现金分红 / 不复权收盘价；无数据为 NaN */
    divYield: number;
    /** 流通A股（股） */
    floatShares: number | null;
    /** 流通市值（元） */
    floatMktcap: number | null;
    /** 换手率（0.01 表示 1%）；无数据为 NaN */
    turnover: number;
    /** 东方财富一级行业；无数据为 null */
    industry: string | null;
    /** 所属指数代码（000300/000905/000852 等） */
    indices: string[];
}

export interface DaylogSnapshot {
    stockCode: string;
    dateKey: string;
    price1030: number | null;
    price1400: number | null;
    /** 实际采用的上午/下午快照分钟数，用于选择最接近 10:30 / 14:00 的记录 */
    morningMinute?: number;
    afternoonMinute?: number;
    open: number;
    prevClose: number;
    volume: number;
}

export interface MarketState {
    dateKey: string;
    breadth1030: number | null;
    breadth1400: number | null;
    indexRet1030: number | null;
    indexRet1400: number | null;
    regime: 'bull' | 'bear' | 'unknown';
}

export interface PredictionSignal {
    predictKey: string;
    stockCode: string;
    predictTime: Date;
    dateKey: string;
    price: number;
    rsi7: number;
    rsi14: number;
    type: string;
    memo: string | null;
    /** W v2 扫描评分，仅 source=rescan 时有值 */
    v2Score?: number;
}

export interface EntryResult {
    mode: EntryMode;
    entryDateKey: string;
    entryIndex: number;
    price: number;
    fallback: boolean;
    eligible: boolean;
    excludeReason?: string;
}

export interface ExitResult {
    exitDateKey: string;
    exitIndex: number;
    exitPrice: number;
    exitReason: 'fixed' | 'tp' | 'sl' | 'incomplete' | 'limit_down';
    grossReturn: number;
    netReturn: number;
    mfe: number;
    mae: number;
    barsHeld: number;
    incomplete: boolean;
    limitDownExit: boolean;
    staleExitDays: number;
}

export interface SignalEval {
    predictKey: string;
    stockCode: string;
    signalDate: string;
    signalPrice: number;
    entryMode: EntryMode;
    horizon: number;
    exitRule: ExitRuleName;
    entryDate: string;
    entryPrice: number;
    entryFallback: boolean;
    exitDate: string;
    exitPrice: number;
    exitReason: string;
    grossReturn: number;
    netReturn: number;
    mfe: number;
    mae: number;
    barsHeld: number;
    eligible: boolean;
    excludeReason?: string;
    limitDownExit: boolean;
    staleExitDays: number;
    rsi7: number;
    board: string;
    priceBucket: string;
    regime: string;
    /** 原始 Memo，便于按 YZM 标签离线分组 */
    memo: string | null;
}

export interface Stats {
    n: number;
    mean: number;
    median: number;
    winRate: number;
    p05: number;
    p95: number;
}

export interface ExcessStats {
    nDates: number;
    mean: number;
    median: number;
    ciLow: number;
    ciHigh: number;
    winDateRate: number;
}

export interface YearSummary {
    signalCount: number;
    dateCount: number;
    meanNet: number;
    winRate: number;
    meanExcess: number | null;
    excessCiLow: number | null;
    excessCiHigh: number | null;
}

export interface RegimeSummary {
    signalCount: number;
    dateCount: number;
    meanNet: number;
    winRate: number;
    meanExcess: number | null;
}

export interface ConfigSummary {
    key: string;
    entryMode: EntryMode;
    horizon: number;
    exitRule: ExitRuleName;
    rankBy: RankBy;
    topK: number;
    signalCount: number;
    eligibleCount: number;
    excludedCount: number;
    fallbackCount: number;
    fallbackRate: number;
    dateCount: number;
    net: Stats;
    gross: Stats;
    mfe: Stats;
    mae: Stats;
    profitFactor: number;
    avgWin: number;
    avgLoss: number;
    dateEqualNet: number;
    samePoolExcess: ExcessStats | null;
    indexExcess: ExcessStats | null;
    byYear: Record<string, YearSummary>;
    byRegime: Record<string, RegimeSummary>;
    byBoard: Record<string, Stats>;
    byPriceBucket: Record<string, Stats>;
    excludeReasons: Record<string, number>;
    recommendationScore: number;
}

export interface Recommendation {
    entryMode: EntryMode | null;
    horizon: number | null;
    exitRule: ExitRuleName | null;
    rankBy: RankBy | null;
    topK: number | null;
    confidence: 'high' | 'medium' | 'low' | 'none';
    score: number;
    reason: string;
    validUntil: string;
    /** 剔除最佳年份后的年度等权净收益，用于识别“只靠某一年”的策略 */
    netExBestYear?: number | null;
    /** 最近两个有样本年份的年度等权净收益 */
    lastTwoYearsNet?: number | null;
    positiveYearCount?: number;
    negativeYearCount?: number;
}

export interface HorizonCurvePoint {
    horizon: number;
    rankBy: RankBy;
    topK: number;
    meanExcess: number | null;
    ciLow: number | null;
    ciHigh: number | null;
    meanNet: number;
    signalCount: number;
}

export interface LegacyMetric {
    rule: string;
    signalCount: number;
    evaluatedCount: number;
    goodCount: number;
    goodRate: number;
}

export interface EvalReport {
    meta: {
        evalVersion: string;
        generatedAt: string;
        startDay: string;
        endDay: string;
        configHash: string;
        rawSignalCount: number;
        signalCount: number;
        dateCount: number;
        tradingDayCount: number;
        dataMaxDay: string | null;
        warnings: string[];
    };
    config: EvalConfig;
    legacy: LegacyMetric;
    summary: ConfigSummary[];
    recommendation: Recommendation;
    horizonCurve: HorizonCurvePoint[];
    detailConfig: string;
    signals: SignalEval[];
}
