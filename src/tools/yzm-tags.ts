import fs from 'fs';
import path from 'path';
import commandLineArgs from 'command-line-args';
import logger from 'jet-logger';
import { EvalReport, SignalEval } from '@services/simtrade/evaluation';

/**
 * 从 eval:w 的 JSON 明细中按 Memo 标签分组，输出日期等权净收益。
 *
 * 用法：
 *   npm run eval:yzm-tags -- --json data/eval/w/<hash>/2022-06-01_2026-11-20.json
 */

const optionDefinitions = [
    { name: 'json', type: String },
    { name: 'entry', type: String, defaultValue: 'same_open' },
    { name: 'horizon', type: Number, defaultValue: 10 },
    { name: 'exit', type: String, defaultValue: 'fixed' },
    { name: 'help', type: Boolean, alias: 'h' },
];

interface Options {
    json?: string;
    entry?: string;
    horizon?: number;
    exit?: string;
    help?: boolean;
}

interface TagDef {
    label: string;
    match: string | null;
}

const TAGS: TagDef[] = [
    { label: 'baseline', match: null },
    { label: '双强', match: '双强' },
    { label: '双6', match: '双6' },
    { label: '量价齐升', match: '量价齐升' },
    { label: '*5*', match: '*5*' },
    { label: '***', match: '***' },
    { label: '**4', match: '**4' },
    { label: '5**', match: '5**' },
    { label: '2|双强', match: '2|双强' },
    { label: '3|双强', match: '3|双强' },
    { label: '4|双强', match: '4|双强' },
    { label: '*2|双强', match: '*2|双强' },
    { label: '双强+双6', match: '双强|双6' },
    { label: '双强+*5*', match: '双强|*5*' },
    { label: '双强+***', match: '双强|***' },
];

interface TagStats {
    label: string;
    n: number;
    days: number;
    mean: number;
    win: number;
    vsBase: number;
    years: Record<string, number>;
}

function main(): void {
    const options = commandLineArgs(optionDefinitions) as Options;
    if (options.help || !options.json) {
        printUsage();
        return;
    }
    const file = path.resolve(process.cwd(), options.json);
    const report = JSON.parse(fs.readFileSync(file, 'utf-8')) as EvalReport;
    const rows = report.signals.filter(signal =>
        signal.eligible
        && signal.entryMode === options.entry
        && signal.horizon === options.horizon
        && signal.exitRule === options.exit,
    );
    if (rows.length === 0) {
        throw new Error(`没有匹配的明细：entry=${options.entry} horizon=${options.horizon} exit=${options.exit}`);
    }
    const base = computeStats('baseline', rows);
    const stats: TagStats[] = [];
    for (const tag of TAGS) {
        const subset = tag.match == null
            ? rows
            : rows.filter(signal => (signal.memo ?? '').includes(tag.match as string));
        if (subset.length === 0) { continue; }
        const value = computeStats(tag.label, subset);
        value.vsBase = value.mean - base.mean;
        stats.push(value);
    }
    stats.sort((a, b) => b.mean - a.mean);

    logger.info(`YZM Memo 标签分层  ${report.meta.startDay} ~ ${report.meta.endDay}`);
    logger.info(`明细: entry=${options.entry} horizon=${options.horizon} exit=${options.exit}  信号 ${rows.length} 条`);
    logger.info(`基准: n=${base.n} days=${base.days} net=${formatPct(base.mean)}% win=${base.win.toFixed(1)}%`);
    logger.info('');
    logger.info('tag            n       days   net%    vsBase  win%   2022    2023    2024    2025    2026');
    for (const item of stats) {
        logger.info([
            item.label.padEnd(14),
            String(item.n).padEnd(7),
            String(item.days).padEnd(6),
            formatPct(item.mean).padEnd(7),
            formatPct(item.vsBase).padEnd(7),
            `${item.win.toFixed(1)}%`.padEnd(6),
            ...['2022', '2023', '2024', '2025', '2026'].map(year =>
                formatPct(item.years[year] ?? null).padEnd(7),
            ),
        ].join(' '));
    }
}

function computeStats(label: string, rows: SignalEval[]): TagStats {
    const byDate = new Map<string, number[]>();
    for (const signal of rows) {
        let list = byDate.get(signal.signalDate);
        if (!list) {
            list = [];
            byDate.set(signal.signalDate, list);
        }
        list.push(signal.netReturn);
    }
    const byYear = new Map<string, number[]>();
    let sum = 0;
    for (const [date, values] of byDate.entries()) {
        const daily = mean(values);
        sum += daily;
        const year = date.slice(0, 4);
        let yearValues = byYear.get(year);
        if (!yearValues) {
            yearValues = [];
            byYear.set(year, yearValues);
        }
        yearValues.push(daily);
    }
    const years: Record<string, number> = {};
    for (const [year, values] of byYear.entries()) {
        years[year] = mean(values);
    }
    return {
        label,
        n: rows.length,
        days: byDate.size,
        mean: byDate.size > 0 ? sum / byDate.size : 0,
        win: rows.filter(signal => signal.netReturn > 0).length / rows.length * 100,
        vsBase: 0,
        years,
    };
}

function mean(values: number[]): number {
    if (values.length === 0) { return 0; }
    let sum = 0;
    for (const value of values) { sum += value; }
    return sum / values.length;
}

function formatPct(value: number | null): string {
    if (value == null || !Number.isFinite(value)) { return '-'; }
    return `${value >= 0 ? '+' : ''}${value.toFixed(2)}`;
}

function printUsage(): void {
    logger.info('用法: npm run eval:yzm-tags -- --json data/eval/w/<hash>/2022-06-01_2026-11-20.json');
    logger.info('可选: --entry same_open --horizon 10 --exit fixed');
}

main();
