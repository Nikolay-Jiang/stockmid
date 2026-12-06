import { buildNewsRegimeSeries } from '@services/simtrade/news/regime';
import { findLatestNewsSnapshot, loadNewsDaily, loadTradingDays } from '@repos/news-repo';

export type NewsSnapshotType = 'auto' | 'am' | 'pm';

export type NewsTodayMetrics = {
    items: number;
    attention: number;
    attentionAvg: number | null;
    novelty: number;
    riskHeat: number;
    riskRatio: number;
    breadth: number;
    categories: number;
    themes: Record<string, number>;
};

export type NewsTodayRegime = {
    score: number;
    percentile: number;
    level: 'high' | 'neutral' | 'low';
    sampleDays: number;
};

export type NewsTodaySummary = {
    date: string;
    snapshot: string | null;
    snapshotMinute: number | null;
    isToday: boolean;
    stale: boolean;
    isRestDay: boolean;
    metrics: NewsTodayMetrics | null;
    regime: NewsTodayRegime | null;
};

export type NewsHistoryMetrics = {
    items: number;
    novelty: number;
    attentionAvg: number | null;
    riskRatio: number;
    breadth: number;
    categories: number;
};

export type NewsHistoryPoint = {
    date: string;
    isRestDay: boolean;
    metrics: NewsHistoryMetrics;
    regime: NewsTodayRegime | null;
};

export type NewsHistorySummary = {
    snapshot: 'pm';
    start: string | null;
    end: string | null;
    days: number;
    points: NewsHistoryPoint[];
};

type NewsWindow = {
    daily: Map<string, Record<string, number>>;
    dates: string[];
    series: Map<string, { score: number }>;
    scores: number[];
    tradingDays: Set<string>;
    start: string | null;
    end: string | null;
};

const THEME_KEYS = ['ai', 'robot', 'space', 'energy', 'auto'];
const REGIME_WINDOW_DAYS = 60;
const CACHE_TTL_MS = 5 * 60 * 1000;

let cache: { key: string; expiresAt: number; value: NewsTodaySummary } | null = null;
let historyCache: { key: string; expiresAt: number; value: NewsHistorySummary } | null = null;

const beijingToday = (): string => {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
};

const shiftDay = (day: string, offset: number): string => {
    const time = Date.parse(`${day}T00:00:00Z`) + offset * 86400000;
    return new Date(time).toISOString().slice(0, 10);
};

const isWeekend = (day: string): boolean => {
    const weekday = new Date(`${day}T00:00:00Z`).getUTCDay();
    return weekday === 0 || weekday === 6;
};

const isRestDayDate = (
    day: string,
    today: string,
    tradingDays: Set<string>,
): boolean => {
    if (tradingDays.has(day)) return false;
    // 今日行情报告可能尚未生成；工作日先不误判为休息日。
    if (day === today) return isWeekend(day);
    return true;
};

const toNumber = (value: unknown, fallback = 0): number => {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : fallback;
};

const levelFromPercentile = (percentile: number): NewsTodayRegime['level'] => {
    if (percentile >= 0.7) { return 'high'; }
    if (percentile <= 0.3) { return 'low'; }
    return 'neutral';
};

const buildMetrics = (metrics: Record<string, number> | undefined): NewsTodayMetrics | null => {
    if (!metrics) { return null; }
    const items = toNumber(metrics.items);
    const attention = toNumber(metrics.attention);
    const themes = Object.fromEntries(
        THEME_KEYS.map(key => [key, toNumber(metrics[`theme_${key}`])]),
    );
    return {
        items,
        attention,
        attentionAvg: items > 0 ? attention / items : null,
        novelty: toNumber(metrics.novelty),
        riskHeat: toNumber(metrics.risk_heat),
        riskRatio: toNumber(metrics.risk_ratio),
        breadth: toNumber(metrics.breadth),
        categories: toNumber(metrics.categories),
        themes,
    };
};

const loadNewsWindow = async (
    endDate: string,
    days: number,
    snapshot: string,
): Promise<NewsWindow> => {
    const bufferDays = Math.max(days * 2, 90);
    const bufferStart = shiftDay(endDate, -bufferDays);
    // 新闻舆情按自然日更新；交易日历只用于标记休息日，不参与过滤。
    const [allDaily, tradingDays] = await Promise.all([
        loadNewsDaily(bufferStart, endDate, snapshot),
        loadTradingDays(bufferStart, endDate),
    ]);
    const filtered = allDaily;
    const dates = [...filtered.keys()].sort().slice(-days);
    const daily = new Map<string, Record<string, number>>();
    for (const date of dates) {
        const metrics = filtered.get(date);
        if (metrics) {
            daily.set(date, metrics);
        }
    }
    const start = dates[0] ?? null;
    const end = dates[dates.length - 1] ?? null;
    const series = start && end
        ? buildNewsRegimeSeries(daily, start, end)
        : new Map<string, { score: number }>();
    const scores = [...series.values()].map(item => item.score);
    return { daily, dates, series, scores, tradingDays, start, end };
};

const buildRegimeFromWindow = (
    window: NewsWindow,
    date: string,
): NewsTodayRegime | null => {
    const point = window.series.get(date);
    if (!point || window.scores.length === 0) { return null; }
    const percentile = window.scores.filter(score => score <= point.score).length
        / window.scores.length;
    return {
        score: point.score,
        percentile,
        level: levelFromPercentile(percentile),
        sampleDays: window.scores.length,
    };
};

export const getTodayNewsSummary = async (
    snapshotInput: NewsSnapshotType = 'auto',
): Promise<NewsTodaySummary> => {
    const today = beijingToday();
    const cacheKey = `${today}:${snapshotInput}`;
    if (cache && cache.key === cacheKey && cache.expiresAt > Date.now()) {
        return cache.value;
    }

    const latest = await findLatestNewsSnapshot(
        today,
        snapshotInput === 'auto' ? undefined : snapshotInput,
    );

    if (!latest) {
        const value: NewsTodaySummary = {
            date: today,
            snapshot: null,
            snapshotMinute: null,
            isToday: false,
            stale: true,
            isRestDay: isWeekend(today),
            metrics: null,
            regime: null,
        };
        cache = { key: cacheKey, expiresAt: Date.now() + CACHE_TTL_MS, value };
        return value;
    }

    const window = await loadNewsWindow(latest.date, REGIME_WINDOW_DAYS, latest.snapshot);
    const effectiveDate = window.end ?? latest.date;
    const metrics = buildMetrics(window.daily.get(effectiveDate));
    const regime = buildRegimeFromWindow(window, effectiveDate);

    const value: NewsTodaySummary = {
        date: effectiveDate,
        snapshot: latest.snapshot,
        snapshotMinute: metrics
            ? toNumber(window.daily.get(effectiveDate)?.snapshot_minute, latest.minute)
            : latest.minute,
        isToday: effectiveDate === today,
        stale: effectiveDate !== today,
        isRestDay: isRestDayDate(effectiveDate, today, window.tradingDays),
        metrics,
        regime,
    };
    cache = { key: cacheKey, expiresAt: Date.now() + CACHE_TTL_MS, value };
    return value;
};

export const getNewsHistory = async (daysInput = 60): Promise<NewsHistorySummary> => {
    const today = beijingToday();
    const days = Math.min(180, Math.max(20, Math.trunc(daysInput) || 60));
    const latest = await findLatestNewsSnapshot(today, 'pm');

    if (!latest) {
        return {
            snapshot: 'pm',
            start: null,
            end: null,
            days: 0,
            points: [],
        };
    }

    const cacheKey = `${today}:${latest.date}:${days}`;
    if (historyCache && historyCache.key === cacheKey && historyCache.expiresAt > Date.now()) {
        return historyCache.value;
    }

    const window = await loadNewsWindow(latest.date, days, 'pm');
    const points: NewsHistoryPoint[] = [];
    for (const date of window.dates) {
        const metrics = buildMetrics(window.daily.get(date));
        if (!metrics) { continue; }
        points.push({
            date,
            isRestDay: isRestDayDate(date, today, window.tradingDays),
            metrics: {
                items: metrics.items,
                novelty: metrics.novelty,
                attentionAvg: metrics.attentionAvg,
                riskRatio: metrics.riskRatio,
                breadth: metrics.breadth,
                categories: metrics.categories,
            },
            regime: buildRegimeFromWindow(window, date),
        });
    }

    const value: NewsHistorySummary = {
        snapshot: 'pm',
        start: window.start,
        end: window.end,
        days: points.length,
        points,
    };
    historyCache = { key: cacheKey, expiresAt: Date.now() + CACHE_TTL_MS, value };
    return value;
};
