import prisma from '@repos/prisma';
import { addDays, dbDate, dateKey } from './data-loader';
import { mean, round, std } from './metrics';
import { SignalEval } from './types';

/**
 * 日频组合账本（第一阶段只做多头；后续 B 复用同一结构做多空）。
 *
 * 设计原则：
 * - 逐笔收益来自评估器（已扣费），组合层只负责资金、持仓、现金和每日盯市；
 * - 每日净值 = 现金 + 持仓市值；
 * - 组合层不再重复扣费，避免和逐笔 netReturn 重复计算；
 * - 所有价格使用未复权收盘价，和现有评估口径一致。
 */

export interface PortfolioConfig {
    startDay: string;
    endDay: string;
    initialCapital: number;
    positionSize: number;
    maxPositions: number;
    /** 保留现金占总初始资金的比例，例如 0.2 */
    cashBufferRate: number;
    /** 同一股票多少自然日内不重复开仓；0 表示不去重 */
    dedupeDays: number;
    /** 组合回撤达到该比例后永久停止新开仓；例如 0.08 */
    maxDrawdownStopRate?: number;
}

export interface PortfolioTrade {
    stockCode: string;
    signalDate: string;
    entryDate: string;
    exitDate: string;
    entryPrice: number;
    exitPrice: number;
    /** 评估器给出的扣费后单笔收益（%） */
    netReturn: number;
    rsi7: number;
}

export interface PortfolioDaily {
    date: string;
    cash: number;
    marketValue: number;
    nav: number;
    invested: number;
    positions: number;
    indexClose: number | null;
    navReturn: number | null;
    indexReturn: number | null;
    excessReturn: number | null;
}

export interface PortfolioYear {
    year: string;
    returnPct: number;
    maxDrawdownPct: number;
    days: number;
}

export interface PortfolioSummary {
    initialCapital: number;
    finalNav: number;
    totalReturnPct: number;
    annualizedReturnPct: number;
    maxDrawdownPct: number;
    volatilityPct: number;
    sharpe: number;
    indexReturnPct: number | null;
    indexExcessPct: number | null;
    /** 按平均资金使用率折算的“现金+指数”基准收益 */
    cashAdjustedBenchmarkPct: number | null;
    /** 总收益 - 现金调整后基准 */
    cashAdjustedExcessPct: number | null;
    /** 总收益 / 平均资金使用率，近似“投入资金回报率” */
    returnOnInvestedPct: number;
    investedRatePct: number;
    turnover: number;
    days: number;
    tradeCount: number;
    winRatePct: number;
    profitFactor: number;
    avgWinPct: number;
    avgLossPct: number;
}

export interface PortfolioReport {
    meta: {
        generatedAt: string;
        startDay: string;
        endDay: string;
        initialCapital: number;
        positionSize: number;
        maxPositions: number;
        cashBufferRate: number;
        dedupeDays: number;
        maxDrawdownStopRate: number | null;
        haltedDate: string | null;
        haltedDays: number;
        signalCount: number;
        acceptedCount: number;
        skippedCash: number;
        skippedMaxPositions: number;
        skippedDuplicate: number;
        skippedInvalid: number;
        skippedDrawdown: number;
    };
    summary: PortfolioSummary;
    byYear: PortfolioYear[];
    daily: PortfolioDaily[];
}

interface Position {
    trade: PortfolioTrade;
    shares: number;
    lastClose: number;
}

export function tradesFromSignals(signals: SignalEval[]): PortfolioTrade[] {
    return signals
        .filter(signal => signal.eligible)
        .filter(signal => signal.entryPrice > 0 && signal.exitDate && signal.entryDate)
        .map(signal => ({
            stockCode: signal.stockCode,
            signalDate: signal.signalDate,
            entryDate: signal.entryDate,
            exitDate: signal.exitDate,
            entryPrice: signal.entryPrice,
            exitPrice: signal.exitPrice,
            netReturn: signal.netReturn,
            rsi7: signal.rsi7,
        }))
        .sort((a, b) => {
            if (a.entryDate !== b.entryDate) { return a.entryDate.localeCompare(b.entryDate); }
            return a.rsi7 - b.rsi7;
        });
}

export interface SimulateParams {
    trades: PortfolioTrade[];
    calendar: string[];
    closes: Map<string, Map<string, number>>;
    indexCloses: Map<string, number>;
    config: PortfolioConfig;
}

export function simulateLongPortfolio(params: SimulateParams): PortfolioReport {
    const { trades, calendar, closes, indexCloses, config } = params;
    const days = calendar.filter(day => day >= config.startDay && day <= config.endDay);
    if (days.length === 0) {
        throw new Error('No trading days in the requested range');
    }
    const tradesByEntry = new Map<string, PortfolioTrade[]>();
    for (const trade of trades) {
        if (trade.entryDate > config.endDay || trade.exitDate < config.startDay) { continue; }
        let list = tradesByEntry.get(trade.entryDate);
        if (!list) {
            list = [];
            tradesByEntry.set(trade.entryDate, list);
        }
        list.push(trade);
    }
    for (const list of tradesByEntry.values()) {
        list.sort((a, b) => a.rsi7 - b.rsi7);
    }

    const positions = new Map<string, Position>();
    const lastEntryByStock = new Map<string, string>();
    let cash = config.initialCapital;
    let skippedCash = 0;
    let skippedMaxPositions = 0;
    let skippedDuplicate = 0;
    let skippedInvalid = 0;
    let skippedDrawdown = 0;
    let acceptedCount = 0;
    let peakNav = config.initialCapital;
    let halted = false;
    let haltedDate: string | null = null;
    let haltedDays = 0;
    let previousNav: number | null = null;
    let previousIndexClose: number | null = null;
    const daily: PortfolioDaily[] = [];
    const acceptedTrades: PortfolioTrade[] = [];

    for (const day of days) {
        // 1) 先处理到期退出，释放现金。
        for (const [key, position] of [...positions.entries()]) {
            if (position.trade.exitDate === day) {
                cash += config.positionSize * (1 + position.trade.netReturn / 100);
                positions.delete(key);
            }
        }

        // 2) 回撤停止：用“上一交易日收盘”的持仓市值判断，触发后永久停止新开仓。
        if (!halted && config.maxDrawdownStopRate != null && config.maxDrawdownStopRate > 0) {
            const preNav = cash + [...positions.values()]
                .reduce((sum, position) => sum + position.shares * position.lastClose, 0);
            if (peakNav > 0 && preNav / peakNav - 1 <= -config.maxDrawdownStopRate) {
                halted = true;
                haltedDate = day;
            }
        }
        if (halted) { haltedDays++; }

        // 3) 再处理当日新开仓。
        const entries = tradesByEntry.get(day) ?? [];
        if (halted) {
            skippedDrawdown += entries.length;
        }
        for (const trade of halted ? [] : entries) {
            if (positions.size >= config.maxPositions) { skippedMaxPositions++; continue; }
            if (!(trade.entryPrice > 0)) { skippedInvalid++; continue; }
            if (config.dedupeDays > 0) {
                const last = lastEntryByStock.get(trade.stockCode);
                if (last != null && diffDays(last, trade.entryDate) <= config.dedupeDays) {
                    skippedDuplicate++;
                    continue;
                }
            }
            if (cash - config.positionSize < config.initialCapital * config.cashBufferRate) {
                skippedCash++;
                continue;
            }
            const series = closes.get(trade.stockCode);
            const entryClose = series?.get(trade.entryDate) ?? trade.entryPrice;
            // 同一股票可能在 H7 内再次开仓，必须按“股票+入场日+信号日”区分 lot。
            const positionKey = `${trade.stockCode}|${trade.entryDate}|${trade.signalDate}`;
            positions.set(positionKey, {
                trade,
                shares: config.positionSize / trade.entryPrice,
                lastClose: entryClose,
            });
            cash -= config.positionSize;
            lastEntryByStock.set(trade.stockCode, trade.entryDate);
            acceptedCount++;
            acceptedTrades.push(trade);
        }

        // 4) 盯市。
        let marketValue = 0;
        for (const position of positions.values()) {
            const close = closes.get(position.trade.stockCode)?.get(day);
            if (close != null && close > 0) { position.lastClose = close; }
            marketValue += position.shares * position.lastClose;
        }
        const nav = cash + marketValue;
        const navReturn = previousNav != null && previousNav > 0 ? (nav / previousNav - 1) * 100 : null;
        const indexClose = indexCloses.get(day) ?? null;
        const indexReturn = previousIndexClose != null && previousIndexClose > 0 && indexClose != null
            ? (indexClose / previousIndexClose - 1) * 100
            : null;
        daily.push({
            date: day,
            cash: round(cash, 2),
            marketValue: round(marketValue, 2),
            nav: round(nav, 2),
            invested: round(marketValue / nav * 100, 2),
            positions: positions.size,
            indexClose,
            navReturn: navReturn == null ? null : round(navReturn, 4),
            indexReturn: indexReturn == null ? null : round(indexReturn, 4),
            excessReturn: navReturn == null || indexReturn == null ? null : round(navReturn - indexReturn, 4),
        });
        previousNav = nav;
        if (nav > peakNav) { peakNav = nav; }
        if (indexClose != null) { previousIndexClose = indexClose; }
    }

    const finalNav = daily[daily.length - 1].nav;
    const totalReturnPct = (finalNav / config.initialCapital - 1) * 100;
    const years = days.length / 252;
    const annualizedReturnPct = years > 0
        ? (Math.pow(finalNav / config.initialCapital, 1 / years) - 1) * 100
        : 0;
    const dailyReturns = daily
        .slice(1)
        .map((item, index) => item.nav / daily[index].nav - 1)
        .filter(value => Number.isFinite(value));
    const volatility = std(dailyReturns) * Math.sqrt(252) * 100;
    const dailyMean = mean(dailyReturns);
    const dailyStd = std(dailyReturns);
    const sharpe = dailyStd > 0 ? dailyMean / dailyStd * Math.sqrt(252) : 0;
    const maxDrawdownPct = maxDrawdown(daily.map(item => item.nav));
    const indexReturnPct = indexReturnOf(daily, config.initialCapital);
    const investedRatePct = mean(daily.map(item => item.invested));
    const cashAdjustedBenchmarkPct = indexReturnPct == null
        ? null
        : indexReturnPct * investedRatePct / 100;
    const cashAdjustedExcessPct = cashAdjustedBenchmarkPct == null
        ? null
        : totalReturnPct - cashAdjustedBenchmarkPct;
    const returnOnInvestedPct = investedRatePct > 0
        ? totalReturnPct / (investedRatePct / 100)
        : 0;
    const turnover = mean(daily.map(item => item.nav)) > 0
        ? acceptedTrades.length * config.positionSize / mean(daily.map(item => item.nav)) / Math.max(years, 1e-9)
        : 0;
    const nets = acceptedTrades.map(trade => trade.netReturn);
    const wins = nets.filter(value => value > 0);
    const losses = nets.filter(value => value < 0);
    const profitFactor = losses.length > 0
        ? wins.reduce((sum, value) => sum + value, 0) / Math.abs(losses.reduce((sum, value) => sum + value, 0))
        : (wins.length > 0 ? 999 : 0);

    return {
        meta: {
            generatedAt: new Date().toISOString(),
            startDay: config.startDay,
            endDay: config.endDay,
            initialCapital: config.initialCapital,
            positionSize: config.positionSize,
            maxPositions: config.maxPositions,
            cashBufferRate: config.cashBufferRate,
            dedupeDays: config.dedupeDays,
            maxDrawdownStopRate: config.maxDrawdownStopRate ?? null,
            haltedDate,
            haltedDays,
            signalCount: trades.length,
            acceptedCount,
            skippedCash,
            skippedMaxPositions,
            skippedDuplicate,
            skippedInvalid,
            skippedDrawdown,
        },
        summary: {
            initialCapital: config.initialCapital,
            finalNav: round(finalNav, 2),
            totalReturnPct: round(totalReturnPct, 4),
            annualizedReturnPct: round(annualizedReturnPct, 4),
            maxDrawdownPct: round(maxDrawdownPct, 4),
            volatilityPct: round(volatility, 4),
            sharpe: round(sharpe, 4),
            indexReturnPct: indexReturnPct == null ? null : round(indexReturnPct, 4),
            indexExcessPct: indexReturnPct == null ? null : round(totalReturnPct - indexReturnPct, 4),
            cashAdjustedBenchmarkPct: cashAdjustedBenchmarkPct == null ? null : round(cashAdjustedBenchmarkPct, 4),
            cashAdjustedExcessPct: cashAdjustedExcessPct == null ? null : round(cashAdjustedExcessPct, 4),
            returnOnInvestedPct: round(returnOnInvestedPct, 4),
            investedRatePct: round(investedRatePct, 2),
            turnover: round(turnover, 2),
            days: daily.length,
            tradeCount: acceptedCount,
            winRatePct: nets.length > 0 ? round(wins.length / nets.length * 100, 2) : 0,
            profitFactor: round(profitFactor, 4),
            avgWinPct: wins.length > 0 ? round(mean(wins), 4) : 0,
            avgLossPct: losses.length > 0 ? round(mean(losses), 4) : 0,
        },
        byYear: byYear(daily),
        daily,
    };
}

export async function loadPortfolioCloses(
    trades: PortfolioTrade[],
    startDay: string,
    endDay: string,
): Promise<{ closes: Map<string, Map<string, number>>; indexCloses: Map<string, number> }> {
    const codes = [...new Set(trades.map(trade => trade.stockCode))];
    const from = addDays(startDay, -5);
    const to = addDays(endDay, 5);
    const closes = new Map<string, Map<string, number>>();
    if (codes.length > 0) {
        const rows = await prisma.t_StockDayReport.findMany({
            where: {
                StockCode: { in: codes },
                ReportDay: { gte: dbDate(from), lte: dbDate(to) },
            },
            select: { StockCode: true, ReportDay: true, TodayClosePrice: true },
            orderBy: [{ StockCode: 'asc' }, { ReportDay: 'asc' }],
        });
        for (const row of rows) {
            const close = Number(row.TodayClosePrice);
            if (!Number.isFinite(close) || close <= 0) { continue; }
            const day = dateKey(row.ReportDay);
            let series = closes.get(row.StockCode);
            if (!series) {
                series = new Map<string, number>();
                closes.set(row.StockCode, series);
            }
            series.set(day, close);
        }
    }

    const indexCloses = new Map<string, number>();
    const indexRows = await prisma.t_StockDayReport.findMany({
        where: {
            StockCode: 'sh000300',
            ReportDay: { gte: dbDate(from), lte: dbDate(to) },
        },
        select: { ReportDay: true, TodayClosePrice: true },
        orderBy: { ReportDay: 'asc' },
    });
    for (const row of indexRows) {
        const close = Number(row.TodayClosePrice);
        if (Number.isFinite(close) && close > 0) {
            indexCloses.set(dateKey(row.ReportDay), close);
        }
    }
    return { closes, indexCloses };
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

function indexReturnOf(daily: PortfolioDaily[], initialCapital: number): number | null {
    const first = daily.find(item => item.indexClose != null);
    const last = [...daily].reverse().find(item => item.indexClose != null);
    if (!first || !last || first.indexClose == null || last.indexClose == null) { return null; }
    if (first.indexClose <= 0 || initialCapital <= 0) { return null; }
    return (last.indexClose / first.indexClose - 1) * 100;
}

function byYear(daily: PortfolioDaily[]): PortfolioYear[] {
    const years = [...new Set(daily.map(item => item.date.slice(0, 4)))].sort();
    const result: PortfolioYear[] = [];
    for (const year of years) {
        const rows = daily.filter(item => item.date.slice(0, 4) === year);
        if (rows.length === 0) { continue; }
        const startNav = rows[0].nav;
        const endNav = rows[rows.length - 1].nav;
        result.push({
            year,
            returnPct: startNav > 0 ? round((endNav / startNav - 1) * 100, 4) : 0,
            maxDrawdownPct: round(maxDrawdown(rows.map(item => item.nav)), 4),
            days: rows.length,
        });
    }
    return result;
}

function diffDays(from: string, to: string): number {
    const a = new Date(`${from}T00:00:00.000Z`).getTime();
    const b = new Date(`${to}T00:00:00.000Z`).getTime();
    return Math.round((b - a) / 86400000);
}
