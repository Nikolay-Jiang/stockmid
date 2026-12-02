import dotenv from 'dotenv';
import commandLineArgs from 'command-line-args';
import fs from 'fs';
import path from 'path';
import logger from 'jet-logger';
import { Prisma } from '@prisma/client';
import prisma from '@repos/prisma';
import { loadNewsDaily } from '@repos/news-repo';

dotenv.config();

/**
 * 新闻 regime 评估：新闻指标（T 日 pm 快照）对 T+1 起的指数收益是否有预测力。
 *
 * 口径：
 * - 只用 T 日 15:35 之前的快照，T+1 开盘入场，避免未来信息；
 * - 目标：沪深300 / 中证1000 的 T+1 开盘到 T+H 收盘收益；
 * - 指标方向不做翻转，IC 为时间序列 Spearman，负值表示"指标越高、未来越弱"。
 */

const optionDefinitions = [
    { name: 'start', type: String },
    { name: 'end', type: String },
    { name: 'snapshot', type: String },
    { name: 'horizon', type: String },
    { name: 'output-dir', type: String },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    start?: string;
    end?: string;
    snapshot?: string;
    horizon?: string;
    'output-dir'?: string;
    help?: boolean;
}

interface IndexBar {
    date: string;
    open: number;
    close: number;
}

interface TargetReturn {
    hs300: Record<number, number | null>;
    csi1000: Record<number, number | null>;
}

interface Sample {
    date: string;
    metrics: Record<string, number>;
    returns: TargetReturn;
}

interface MetricSummary {
    metric: string;
    target: string;
    horizon: number;
    n: number;
    ic: number;
    t: number;
    q: number[];
    spread: number;
    byQuarter: Record<string, { n: number; ic: number; spread: number }>;
}

interface NewsReport {
    meta: {
        startDay: string;
        endDay: string;
        snapshot: string;
        sampleDays: number;
        generatedAt: string;
    };
    summary: MetricSummary[];
}

const DEFAULT_START = '2026-03-03';
const TARGETS: Array<{ key: 'hs300' | 'csi1000'; code: string; name: string }> = [
    { key: 'hs300', code: 'sh000300', name: '沪深300' },
    { key: 'csi1000', code: 'sh000852', name: '中证1000' },
];

const BASE_METRICS = [
    'risk_ratio',
    'risk_heat',
    'attention',
    'attention_avg',
    'attention_rate',
    'novelty',
    'breadth',
    'items',
    'snapshot_minute',
    'news_regime',
];

async function main(): Promise<void> {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help) { printUsage(); return; }

    const end = options.end ?? beijingToday();
    const snapshot = options.snapshot ?? 'pm';
    const horizons = (options.horizon ?? '1,3,5')
        .split(',')
        .map(value => Number(value.trim()))
        .filter(value => Number.isInteger(value) && value > 0);

    const news = await loadNewsDaily(DEFAULT_START, end, snapshot);
    if (news.size === 0) {
        throw new Error(`t_NewsDaily 没有数据（${DEFAULT_START} ~ ${end}, ${snapshot}），请先执行 sync:news`);
    }
    const firstDate = [...news.keys()].sort()[0];
    const start = options.start ?? firstDate;

    const series = await loadIndexSeries(start, end);
    const samples = buildSamples(news, series, start, end, horizons);
    addComposite(samples);
    if (samples.length === 0) {
        throw new Error('没有可评估的样本，请检查新闻日期与指数数据是否对齐');
    }

    const metricNames = resolveMetricNames(samples);
    const report = evaluate(samples, metricNames, horizons, snapshot, start, end);

    const outputDir = options['output-dir'] ?? 'data/eval';
    const file = path.resolve(process.cwd(), outputDir, 'news', `${start}_${end}_${snapshot}.json`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    printReport(report, file);
}

async function loadIndexSeries(start: string, end: string): Promise<Map<string, IndexBar[]>> {
    const fromDate = new Date(Date.parse(`${start}T00:00:00Z`) - 20 * 86400000);
    const toDate = new Date(Date.parse(`${end}T00:00:00Z`) + 40 * 86400000);
    const from = fromDate.toISOString().slice(0, 10);
    const to = toDate.toISOString().slice(0, 10);
    const codes = TARGETS.map(target => target.code);
    const rows = await prisma.$queryRaw<Array<{
        StockCode: string; ReportDay: Date; TodayOpenPrice: unknown; TodayClosePrice: unknown;
    }>>(Prisma.sql`
        SELECT StockCode, ReportDay, TodayOpenPrice, TodayClosePrice
        FROM t_StockDayReport
        WHERE StockCode IN (${Prisma.join(codes)})
          AND ReportDay BETWEEN ${from} AND ${to}
        ORDER BY StockCode ASC, ReportDay ASC
    `);
    const result = new Map<string, IndexBar[]>();
    for (const row of rows) {
        const open = Number(row.TodayOpenPrice);
        const close = Number(row.TodayClosePrice);
        if (!(open > 0) || !(close > 0)) { continue; }
        const list = result.get(row.StockCode) ?? [];
        list.push({ date: row.ReportDay.toISOString().slice(0, 10), open, close });
        result.set(row.StockCode, list);
    }
    return result;
}

function buildSamples(
    news: Map<string, Record<string, number>>,
    series: Map<string, IndexBar[]>,
    start: string,
    end: string,
    horizons: number[],
): Sample[] {
    const hs300 = series.get('sh000300') ?? [];
    const hs300Position = new Map<string, number>();
    hs300.forEach((bar, index) => hs300Position.set(bar.date, index));
    const byTarget = new Map<string, Map<string, IndexBar>>();
    for (const target of TARGETS) {
        const map = new Map<string, IndexBar>();
        for (const bar of series.get(target.code) ?? []) { map.set(bar.date, bar); }
        byTarget.set(target.key, map);
    }

    const samples: Sample[] = [];
    for (const [date, metrics] of news) {
        if (date < start || date > end) { continue; }
        const index = hs300Position.get(date);
        if (index == null) { continue; }                  // 非交易日
        const entryBar = hs300[index + 1];
        if (!entryBar) { continue; }

        const returns: TargetReturn = { hs300: {}, csi1000: {} };
        let hasReturn = false;
        for (const horizon of horizons) {
            const exitBar = hs300[index + 1 + horizon - 1];
            for (const target of TARGETS) {
                const bars = byTarget.get(target.key);
                const entry = bars?.get(entryBar.date);
                const exit = exitBar ? bars?.get(exitBar.date) : undefined;
                if (!entry || !exit) {
                    returns[target.key][horizon] = null;
                    continue;
                }
                returns[target.key][horizon] = exit.close / entry.open - 1;
                hasReturn = true;
            }
        }
        if (!hasReturn) { continue; }
        samples.push({ date, metrics: deriveMetrics(metrics), returns });
    }
    return samples;
}

/** 综合评分：z(每条平均出现次数) - z(NEW 占比)，越高越偏 risk-on。 */
function addComposite(samples: Sample[]): void {
    const attention = samples
        .map(sample => sample.metrics.attention_avg)
        .filter(value => Number.isFinite(value));
    const novelty = samples
        .map(sample => sample.metrics.novelty)
        .filter(value => Number.isFinite(value));
    if (attention.length < 20 || novelty.length < 20) { return; }
    const attentionMean = mean(attention);
    const attentionStd = std(attention);
    const noveltyMean = mean(novelty);
    const noveltyStd = std(novelty);
    if (attentionStd <= 0 || noveltyStd <= 0) { return; }
    for (const sample of samples) {
        const a = sample.metrics.attention_avg;
        const n = sample.metrics.novelty;
        if (!Number.isFinite(a) || !Number.isFinite(n)) { continue; }
        sample.metrics.news_regime = (a - attentionMean) / attentionStd
            - (n - noveltyMean) / noveltyStd;
    }
}

/** 派生指标：把注意力换算成「每条平均出现次数」和「每分钟出现次数」。 */
function deriveMetrics(metrics: Record<string, number>): Record<string, number> {
    const result = { ...metrics };
    const items = metrics.items;
    const attention = metrics.attention;
    if (items > 0 && attention != null) { result.attention_avg = attention / items; }
    const minute = metrics.snapshot_minute;
    if (minute > 0 && attention != null) { result.attention_rate = attention / minute; }
    return result;
}

function resolveMetricNames(samples: Sample[]): string[] {
    const names = new Set<string>(BASE_METRICS);
    for (const sample of samples) {
        for (const key of Object.keys(sample.metrics)) {
            if (key.startsWith('theme_')) { names.add(key); }
        }
    }
    return [...names];
}

function evaluate(
    samples: Sample[],
    metricNames: string[],
    horizons: number[],
    snapshot: string,
    start: string,
    end: string,
): NewsReport {
    const summary: MetricSummary[] = [];
    for (const metric of metricNames) {
        for (const target of TARGETS) {
            for (const horizon of horizons) {
                const points: Array<{ date: string; value: number; ret: number }> = [];
                for (const sample of samples) {
                    const value = sample.metrics[metric];
                    const ret = sample.returns[target.key][horizon];
                    if (value == null || ret == null || !Number.isFinite(value)) { continue; }
                    points.push({ date: sample.date, value, ret });
                }
                if (points.length < 20) { continue; }
                const q = quantileMeans(points, 5);
                const rho = spearman(points.map(p => p.value), points.map(p => p.ret));
                summary.push({
                    metric,
                    target: target.name,
                    horizon,
                    n: points.length,
                    ic: round(rho, 4),
                    t: round(tStat(rho, points.length), 2),
                    q: q.map(value => round(value * 100, 4)),
                    spread: round((q[0] - q[4]) * 100, 4),
                    byQuarter: byQuarter(points),
                });
            }
        }
    }
    summary.sort((a, b) => Math.abs(b.t) - Math.abs(a.t));
    return {
        meta: {
            startDay: start,
            endDay: end,
            snapshot,
            sampleDays: samples.length,
            generatedAt: new Date().toISOString(),
        },
        summary,
    };
}

function byQuarter(
    points: Array<{ date: string; value: number; ret: number }>,
): Record<string, { n: number; ic: number; spread: number }> {
    const groups = new Map<string, Array<{ date: string; value: number; ret: number }>>();
    for (const point of points) {
        const month = Number(point.date.slice(5, 7));
        const key = `${point.date.slice(0, 4)}Q${Math.floor((month - 1) / 3) + 1}`;
        const list = groups.get(key) ?? [];
        list.push(point);
        groups.set(key, list);
    }
    const result: Record<string, { n: number; ic: number; spread: number }> = {};
    for (const [key, list] of [...groups.entries()].sort()) {
        if (list.length < 10) { continue; }
        const q = quantileMeans(list, 5);
        result[key] = {
            n: list.length,
            ic: round(spearman(list.map(item => item.value), list.map(item => item.ret)), 4),
            spread: round((q[0] - q[4]) * 100, 4),
        };
    }
    return result;
}

/** 按指标值降序分成 groups 组，返回每组的平均收益。 */
function quantileMeans(points: Array<{ value: number; ret: number }>, groups: number): number[] {
    const sorted = [...points].sort((a, b) => b.value - a.value);
    const size = Math.floor(sorted.length / groups);
    if (size < 1) { return []; }
    const result: number[] = [];
    for (let group = 0; group < groups; group++) {
        const from = group * size;
        const to = group === groups - 1 ? sorted.length : from + size;
        result.push(mean(sorted.slice(from, to).map(item => item.ret)));
    }
    return result;
}

function spearman(xs: number[], ys: number[]): number {
    if (xs.length < 3) { return 0; }
    return pearson(ranks(xs), ranks(ys));
}

function ranks(values: number[]): number[] {
    const order = values.map((value, index) => ({ value, index }));
    order.sort((a, b) => a.value - b.value);
    const result = new Array<number>(values.length);
    let i = 0;
    while (i < order.length) {
        let j = i;
        while (j + 1 < order.length && order[j + 1].value === order[i].value) { j++; }
        const rank = (i + j) / 2 + 1;
        for (let k = i; k <= j; k++) { result[order[k].index] = rank; }
        i = j + 1;
    }
    return result;
}

function pearson(a: number[], b: number[]): number {
    const meanA = mean(a);
    const meanB = mean(b);
    let cov = 0;
    let varA = 0;
    let varB = 0;
    for (let i = 0; i < a.length; i++) {
        const da = a[i] - meanA;
        const db = b[i] - meanB;
        cov += da * db;
        varA += da * da;
        varB += db * db;
    }
    if (varA <= 0 || varB <= 0) { return 0; }
    return cov / Math.sqrt(varA * varB);
}

function tStat(correlation: number, n: number): number {
    if (n <= 2 || Math.abs(correlation) >= 1) { return 0; }
    return correlation * Math.sqrt((n - 2) / (1 - correlation * correlation));
}

function std(values: number[]): number {
    if (values.length < 2) { return 0; }
    const avg = mean(values);
    const variance = values.reduce((sum, value) => sum + (value - avg) ** 2, 0);
    return Math.sqrt(variance / (values.length - 1));
}

function mean(values: number[]): number {
    if (values.length === 0) { return 0; }
    return values.reduce((sum, value) => sum + value, 0) / values.length;
}

function round(value: number, digits: number): number {
    if (!Number.isFinite(value)) { return value; }
    const factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
}

function beijingToday(): string {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
}

function printReport(report: NewsReport, file: string): void {
    logger.info('============================================================');
    logger.info(`新闻 regime 评估 ${report.meta.startDay} ~ ${report.meta.endDay}`
        + `（${report.meta.snapshot} 快照，${report.meta.sampleDays} 个交易日样本）`);
    logger.info('指标           目标      H    n     IC        t     Q1%     Q5%     价差');
    for (const item of report.summary.slice(0, 24)) {
        logger.info([
            item.metric.padEnd(14),
            item.target.padEnd(6),
            String(item.horizon).padStart(2),
            String(item.n).padStart(4),
            formatSigned(item.ic, 4).padStart(8),
            formatSigned(item.t, 2).padStart(6),
            formatSigned(item.q[0], 2).padStart(7),
            formatSigned(item.q[4], 2).padStart(7),
            formatSigned(item.spread, 2).padStart(7),
        ].join('  '));
    }
    const focus = report.summary.filter(item => item.metric === 'risk_ratio'
        && item.target === '沪深300' && item.horizon === 1);
    for (const item of focus) {
        const quarters = Object.entries(item.byQuarter)
            .map(([key, value]) => `${key}:${formatSigned(value.spread, 2)}`)
            .join('  ');
        logger.info(`risk_ratio H1 分季度价差%：${quarters}`);
    }
    logger.info(`结果已写入 ${file}`);
}

function formatSigned(value: number, digits: number): string {
    const text = value.toFixed(digits);
    return value > 0 ? `+${text}` : text;
}

function printUsage(): void {
    logger.info('用法: npm run eval:news -- [options]');
    logger.info('  --start      起始日期，默认取库内最早一天');
    logger.info('  --end        结束日期，默认今天');
    logger.info('  --snapshot   am|pm，默认 pm');
    logger.info('  --horizon    逗号分隔，默认 1,3,5');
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
