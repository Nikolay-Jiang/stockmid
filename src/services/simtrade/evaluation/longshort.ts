import { calcReturn } from './cost';
import { BarSeries, isIndexCode, loadCalendar, loadChunk } from './data-loader';
import { FACTOR_LABELS, FactorName, computeFactor } from './factors';
import { boardOf, mean, round, std } from './metrics';
import { EvalConfig } from './types';

/**
 * Q1 多头 + Q5 空头的日频 cohort 模拟（第一版）。
 *
 * 简化：
 * - 每 H 个交易日调仓一次，cohort 不重叠；
 * - 多头买入 Q1（因子值最高）等权，空头卖出 Q5（因子值最低）等权；
 * - 空头池限制在成交额前 shortLiquidityTop，近似可借池；
 * - 多空各 50 万，1M gross；
 * - 多头用 calcReturn 扣费；空头单独扣佣金/印花税/滑点/借券；
 * - 每日盯市未实现，按 cohort 到期结算（下一版再加）。
 */

export interface LongShortConfig {
    startDay: string;
    endDay: string;
    factor: FactorName;
    horizon: number;
    longCount: number;
    shortCount: number;
    longGross: number;
    shortGross: number;
    /** 组合本金；默认 longGross + shortGross */
    capital: number;
    /** Q5 分位，默认 0.2（最低 20%） */
    shortQuantile: number;
    minPrice: number;
    /** 空头池保留成交额最高的比例，例如 0.5；1 表示不限制 */
    shortLiquidityTop: number;
    /** 年化借券费率，例如 0.08 */
    borrowRate: number;
    filterBoards: string[];
    cost: EvalConfig;
}

export interface LongShortCohort {
    rebalanceDate: string;
    entryDate: string;
    exitDate: string;
    longCount: number;
    shortCount: number;
    longReturnPct: number;
    shortReturnPct: number;
    spreadPct: number;
    portfolioReturnPct: number;
    nav: number;
    longNames: string[];
    shortNames: string[];
}

export interface LongShortYear {
    year: string;
    returnPct: number;
    maxDrawdownPct: number;
    cohorts: number;
}

export interface LongShortReport {
    meta: {
        generatedAt: string;
        startDay: string;
        endDay: string;
        factor: FactorName;
        factorLabel: string;
        horizon: number;
        longCount: number;
        shortCount: number;
        longGross: number;
        shortGross: number;
        capital: number;
        shortQuantile: number;
        minPrice: number;
        shortLiquidityTop: number;
        borrowRate: number;
    };
    summary: {
        cohorts: number;
        avgLongCount: number;
        avgShortCount: number;
        longTotalReturnPct: number;
        shortTotalReturnPct: number;
        totalReturnPct: number;
        annualizedReturnPct: number;
        maxDrawdownPct: number;
        sharpe: number;
        spreadMeanPct: number;
        spreadWinRatePct: number;
        borrowCostPct: number;
    };
    byYear: LongShortYear[];
    cohorts: LongShortCohort[];
}

export function createLongShortConfig(partial: Partial<LongShortConfig> & {
    startDay: string;
    endDay: string;
    cost: EvalConfig;
}): LongShortConfig {
    const config: LongShortConfig = {
        startDay: partial.startDay,
        endDay: partial.endDay,
        factor: partial.factor ?? 'rev_20',
        horizon: partial.horizon ?? 10,
        longCount: partial.longCount ?? 25,
        shortCount: partial.shortCount ?? 25,
        longGross: partial.longGross ?? 500000,
        shortGross: partial.shortGross ?? 500000,
        capital: partial.capital ?? (partial.longGross ?? 500000) + (partial.shortGross ?? 500000),
        shortQuantile: partial.shortQuantile ?? 0.2,
        minPrice: partial.minPrice ?? 15,
        shortLiquidityTop: partial.shortLiquidityTop ?? 0.5,
        borrowRate: partial.borrowRate ?? 0.08,
        filterBoards: partial.filterBoards ?? [],
        cost: partial.cost,
    };
    if (!(config.horizon >= 1 && config.horizon <= 30)) { throw new Error('horizon must be 1..30'); }
    if (!(config.longCount >= 5 && config.shortCount >= 5)) { throw new Error('longCount/shortCount must be >= 5'); }
    if (!(config.longGross > 0 && config.shortGross > 0)) { throw new Error('gross must be positive'); }
    if (!(config.capital > 0)) { throw new Error('capital must be positive'); }
    if (!(config.shortQuantile > 0 && config.shortQuantile < 0.5)) {
        throw new Error('shortQuantile must be between 0 and 0.5');
    }
    if (!(config.shortLiquidityTop > 0 && config.shortLiquidityTop <= 1)) {
        throw new Error('shortLiquidityTop must be (0,1]');
    }
    return config;
}

export async function simulateLongShort(
    config: LongShortConfig,
    onProgress?: (message: string) => void,
): Promise<LongShortReport> {
    const log = onProgress ?? (() => undefined);
    const calendar = await loadCalendar(config.startDay, config.endDay);
    const days = calendar.calendar.filter(day => day >= config.startDay && day <= config.endDay);
    const rebalanceDates = days.filter((_, index) => index % config.horizon === 0);
    const byMonth = new Map<string, string[]>();
    for (const day of rebalanceDates) {
        const key = day.slice(0, 7);
        let list = byMonth.get(key);
        if (!list) {
            list = [];
            byMonth.set(key, list);
        }
        list.push(day);
    }

    const cohorts: LongShortCohort[] = [];
    let nav = config.capital;
    for (const [month, dates] of [...byMonth.entries()].sort()) {
        const monthStart = `${month}-01`;
        const monthEnd = lastDayOfMonth(month);
        log(`加载 ${monthStart} ~ ${monthEnd}，${dates.length} 个调仓日`);
        const chunk = await loadChunk(monthStart, monthEnd, [], calendar, 90, 30);
        for (const date of dates) {
            const cohort = buildCohort(date, chunk, calendar, config);
            if (!cohort) { continue; }
            nav *= 1 + cohort.portfolioReturnPct / 100;
            cohorts.push({ ...cohort, nav: round(nav, 2) });
        }
        chunk.barsByStock.clear();
        chunk.barsByDate.clear();
        chunk.daylogByDate.clear();
        chunk.marketByDate.clear();
    }

    const summary = summarize(cohorts, nav, config);
    return {
        meta: {
            generatedAt: new Date().toISOString(),
            startDay: config.startDay,
            endDay: config.endDay,
            factor: config.factor,
            factorLabel: FACTOR_LABELS[config.factor],
            horizon: config.horizon,
            longCount: config.longCount,
            shortCount: config.shortCount,
            longGross: config.longGross,
            shortGross: config.shortGross,
            capital: config.capital,
            shortQuantile: config.shortQuantile,
            minPrice: config.minPrice,
            shortLiquidityTop: config.shortLiquidityTop,
            borrowRate: config.borrowRate,
        },
        summary,
        byYear: byYear(cohorts),
        cohorts,
    };
}

function buildCohort(
    date: string,
    chunk: Awaited<ReturnType<typeof loadChunk>>,
    calendar: Awaited<ReturnType<typeof loadCalendar>>,
    config: LongShortConfig,
): Omit<LongShortCohort, 'nav'> | null {
    const dateIndex = calendar.indexByDate.get(date);
    if (dateIndex == null || dateIndex + 1 >= calendar.calendar.length) { return null; }
    const entryDate = calendar.calendar[dateIndex + 1];
    const exitIndex = dateIndex + 1 + config.horizon;
    if (exitIndex >= calendar.calendar.length) { return null; }
    const exitDate = calendar.calendar[exitIndex];
    const bars = chunk.barsByDate.get(date);
    if (!bars) { return null; }

    interface Candidate {
        code: string;
        factorValue: number;
        amountValue: number | null;
        series: BarSeries;
    }
    const candidates: Candidate[] = [];
    for (const [code] of bars) {
        if (isIndexCode(code)) { continue; }
        const series = chunk.barsByStock.get(code);
        if (!series) { continue; }
        const index = series.indexByDate.get(date);
        if (index == null) { continue; }
        const bar = series.bars[index];
        if (!(bar.close >= config.minPrice) || !(bar.volume > 0)) { continue; }
        if (bar.oneWordLimitUp) { continue; }
        if (config.filterBoards.length > 0 && !config.filterBoards.includes(boardOf(code))) { continue; }
        const factorValue = computeFactor(series, index, config.factor);
        if (factorValue == null) { continue; }
        const entryBar = series.byDate.get(entryDate);
        if (!entryBar || !(entryBar.open > 0) || !(entryBar.volume > 0)) { continue; }
        if (entryBar.oneWordLimitUp || entryBar.gapAnomaly) { continue; }
        candidates.push({
            code,
            factorValue,
            amountValue: computeFactor(series, index, 'amount_20'),
            series,
        });
    }
    if (candidates.length < config.longCount + config.shortCount + 20) { return null; }
    candidates.sort((a, b) => b.factorValue - a.factorValue);

    const longs = candidates.slice(0, config.longCount);
    const q5Start = Math.max(config.longCount, Math.floor(candidates.length * (1 - config.shortQuantile)));
    const q5Pool = candidates.slice(q5Start);
    const liquidPool = q5Pool
        .filter(item => item.amountValue != null)
        .sort((a, b) => (b.amountValue ?? 0) - (a.amountValue ?? 0));
    // 先按流动性上限截断，再按 shortCount 取；否则 shortLiquidityTop 实际不生效。
    const liquidityCap = Math.max(1, Math.floor(q5Pool.length * config.shortLiquidityTop));
    const shorts = liquidPool.slice(0, Math.min(config.shortCount, liquidityCap));
    if (longs.length < 5 || shorts.length < 5) { return null; }

    const longNets: number[] = [];
    for (const item of longs) {
        const net = longNet(item.series, entryDate, config.horizon, config.cost);
        if (net != null) { longNets.push(net); }
    }
    const shortNets: number[] = [];
    for (const item of shorts) {
        const net = shortNet(item.series, entryDate, config.horizon, config);
        if (net != null) { shortNets.push(net); }
    }
    if (longNets.length < 5 || shortNets.length < 5) { return null; }

    const longReturnPct = mean(longNets);
    const shortReturnPct = mean(shortNets);
    const totalGross = config.longGross + config.shortGross;
    const portfolioReturnPct = totalGross > 0
        ? (config.longGross * longReturnPct + config.shortGross * shortReturnPct) / totalGross
        : 0;
    return {
        rebalanceDate: date,
        entryDate,
        exitDate,
        longCount: longNets.length,
        shortCount: shortNets.length,
        longReturnPct: round(longReturnPct, 4),
        shortReturnPct: round(shortReturnPct, 4),
        spreadPct: round(longReturnPct + shortReturnPct, 4),
        portfolioReturnPct: round(portfolioReturnPct, 4),
        longNames: longs.map(item => item.code),
        shortNames: shorts.map(item => item.code),
    };
}

function longNet(series: BarSeries, entryDate: string, horizon: number, cost: EvalConfig): number | null {
    const entryIndex = series.indexByDate.get(entryDate);
    if (entryIndex == null) { return null; }
    const exitIndex = entryIndex + horizon;
    if (exitIndex >= series.bars.length) { return null; }
    const entry = series.bars[entryIndex];
    const exit = series.bars[exitIndex];
    if (!(entry.open > 0) || !(exit.close > 0) || exit.oneWordLimitDown) { return null; }
    return calcReturn(entry.open, exit.close, entry.dateKey, exit.dateKey, cost).netReturn;
}

function shortNet(series: BarSeries, entryDate: string, horizon: number, config: LongShortConfig): number | null {
    const entryIndex = series.indexByDate.get(entryDate);
    if (entryIndex == null) { return null; }
    const exitIndex = entryIndex + horizon;
    if (exitIndex >= series.bars.length) { return null; }
    const entry = series.bars[entryIndex];
    const exit = series.bars[exitIndex];
    if (!(entry.open > 0) || !(exit.close > 0)) { return null; }
    if (entry.oneWordLimitUp) { return null; }
    const gross = (entry.open - exit.close) / entry.open * 100;
    const cost = config.cost;
    const commission = cost.commissionRate * 2 * 100;
    const transfer = cost.transferFeeRate * 2 * 100;
    const slippage = cost.slippageRate * 2 * 100;
    const stamp = (entry.dateKey >= cost.stampDutyChangeDay ? cost.stampDutyRate : cost.stampDutyRateBefore) * 100;
    const borrow = config.borrowRate * horizon / 252 * 100;
    return gross - commission - transfer - slippage - stamp - borrow;
}

function summarize(cohorts: LongShortCohort[], nav: number, config: LongShortConfig): LongShortReport['summary'] {
    if (cohorts.length === 0) {
        return {
            cohorts: 0, avgLongCount: 0, avgShortCount: 0,
            longTotalReturnPct: 0, shortTotalReturnPct: 0, totalReturnPct: 0,
            annualizedReturnPct: 0, maxDrawdownPct: 0, sharpe: 0,
            spreadMeanPct: 0, spreadWinRatePct: 0, borrowCostPct: 0,
        };
    }
    const returns = cohorts.map(item => item.portfolioReturnPct);
    const totalReturnPct = (nav / config.capital - 1) * 100;
    const years = cohorts.length * config.horizon / 252;
    const annualized = years > 0 ? (Math.pow(nav / config.capital, 1 / years) - 1) * 100 : 0;
    const dailyStd = std(returns);
    const sharpe = dailyStd > 0 ? mean(returns) / dailyStd * Math.sqrt(252 / config.horizon) : 0;
    let longNav = 1;
    let shortNav = 1;
    for (const item of cohorts) {
        longNav *= 1 + item.longReturnPct / 100;
        shortNav *= 1 + item.shortReturnPct / 100;
    }
    return {
        cohorts: cohorts.length,
        avgLongCount: round(mean(cohorts.map(item => item.longCount)), 1),
        avgShortCount: round(mean(cohorts.map(item => item.shortCount)), 1),
        longTotalReturnPct: round((longNav - 1) * 100, 4),
        shortTotalReturnPct: round((shortNav - 1) * 100, 4),
        totalReturnPct: round(totalReturnPct, 4),
        annualizedReturnPct: round(annualized, 4),
        maxDrawdownPct: round(maxDrawdown(cohorts.map(item => item.nav)), 4),
        sharpe: round(sharpe, 4),
        spreadMeanPct: round(mean(cohorts.map(item => item.spreadPct)), 4),
        spreadWinRatePct: round(cohorts.filter(item => item.spreadPct > 0).length / cohorts.length * 100, 2),
        borrowCostPct: round(config.borrowRate * years * 100, 4),
    };
}

function byYear(cohorts: LongShortCohort[]): LongShortYear[] {
    const years = [...new Set(cohorts.map(item => item.exitDate.slice(0, 4)))].sort();
    const result: LongShortYear[] = [];
    for (const year of years) {
        const rows = cohorts.filter(item => item.exitDate.slice(0, 4) === year);
        if (rows.length === 0) { continue; }
        let nav = 1;
        for (const row of rows) { nav *= 1 + row.portfolioReturnPct / 100; }
        result.push({
            year,
            returnPct: round((nav - 1) * 100, 4),
            maxDrawdownPct: round(maxDrawdown(rows.map(item => item.nav)), 4),
            cohorts: rows.length,
        });
    }
    return result;
}

function maxDrawdown(navs: number[]): number {
    let peak = -Infinity;
    let maxDd = 0;
    for (const nav of navs) {
        if (nav > peak) { peak = nav; }
        if (peak > 0) {
            const dd = (nav / peak - 1) * 100;
            if (dd < maxDd) { maxDd = dd; }
        }
    }
    return maxDd;
}

function lastDayOfMonth(month: string): string {
    const date = new Date(`${month}-01T00:00:00.000Z`);
    date.setUTCMonth(date.getUTCMonth() + 1);
    date.setUTCDate(0);
    return date.toISOString().slice(0, 10);
}
