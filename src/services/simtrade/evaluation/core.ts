import { calcReturn, round } from './cost';
import { BarSeries } from './data-loader';
import { Bar, DaylogSnapshot, EntryMode, EntryResult, EvalConfig, ExitResult, ExitRuleConfig, MarketState } from './types';

export interface ResolveEntryParams {
    stockCode: string;
    signalDate: string;
    mode: EntryMode;
    signalPrice?: number;
    series: BarSeries;
    calendar: string[];
    calendarIndex: Map<string, number>;
    daylog: Map<string, DaylogSnapshot> | undefined;
    market: MarketState | undefined;
    config: EvalConfig;
}

export function resolveEntry(params: ResolveEntryParams): EntryResult {
    const { signalDate, calendarIndex, mode } = params;
    const signalIndex = calendarIndex.get(signalDate);
    if (signalIndex == null) {
        return ineligible(mode, signalDate, signalIndex ?? -1, 0, 'no_signal_bar');
    }
    return resolveEntryForMode(mode, params, signalIndex);
}

function resolveEntryForMode(
    mode: EntryMode,
    params: ResolveEntryParams,
    signalIndex: number,
): EntryResult {
    const { stockCode, signalDate, signalPrice, series, calendar, daylog, market, config } = params;

    let resolvedMode = mode;
    let fallback = false;
    if (mode === 'market_rule') {
        const resolved = resolveMarketMode(market, config);
        resolvedMode = resolved.mode;
        fallback = resolved.fallback;
    }

    const needsNextDay = resolvedMode === 'next_open';
    const entryIndex = needsNextDay ? signalIndex + 1 : signalIndex;
    if (entryIndex >= calendar.length) {
        return ineligible(resolvedMode, signalDate, entryIndex, 0, 'no_entry_day', fallback);
    }
    const entryDateKey = calendar[entryIndex];
    const entryBar = series.byDate.get(entryDateKey);
    if (!entryBar) {
        return ineligible(resolvedMode, entryDateKey, entryIndex, 0, 'suspended_entry', fallback);
    }

    let price = 0;
    switch (resolvedMode) {
        case 'signal':
            if (signalPrice != null && signalPrice > 0) {
                price = signalPrice;
            } else {
                price = entryBar.vwap;
                fallback = true;
            }
            break;
        case 'vwap':
            price = entryBar.vwap;
            if (!(price > 0)) { price = entryBar.close; fallback = true; }
            break;
        case 'close':
        case 'afternoon_close':
            price = entryBar.close;
            break;
        case 'same_open':
        case 'next_open':
            price = entryBar.open;
            break;
        case 'morning_1030': {
            const snapshot = daylog?.get(stockCode);
            if (snapshot?.price1030 != null && snapshot.price1030 > 0) {
                price = snapshot.price1030;
            } else {
                price = entryBar.vwap;
                fallback = true;
            }
            break;
        }
        case 'afternoon_1400': {
            const snapshot = daylog?.get(stockCode);
            if (snapshot?.price1400 != null && snapshot.price1400 > 0) {
                price = snapshot.price1400;
            } else {
                price = entryBar.close;
                fallback = true;
            }
            break;
        }
        case 'market_rule':
            // 上面已解析，不会走到这里。
            price = entryBar.close;
            fallback = true;
            break;
        default:
            price = entryBar.close;
            break;
    }

    if (!Number.isFinite(price) || price <= 0) {
        return ineligible(resolvedMode, entryDateKey, entryIndex, 0, 'bad_entry_price', fallback);
    }
    // 历史 t_Predict / TradingPriceAvg / daylog 里存在少量明显错误的价格，
    // 若价格不在当日振幅附近，退回收盘价，避免 +900% 这类异常值污染均值。
    if (!isPlausibleEntryPrice(price, entryBar)) {
        price = entryBar.close;
        fallback = true;
    }
    if (!(entryBar.volume > 0)) {
        return ineligible(resolvedMode, entryDateKey, entryIndex, 0, 'suspended_entry', fallback);
    }
    if (entryBar.oneWordLimitUp) {
        return ineligible(resolvedMode, entryDateKey, entryIndex, 0, 'limit_up_entry', fallback);
    }
    if (entryBar.gapAnomaly) {
        return ineligible(resolvedMode, entryDateKey, entryIndex, 0, 'price_gap_entry', fallback);
    }

    return {
        mode: resolvedMode,
        entryDateKey,
        entryIndex,
        price,
        fallback,
        eligible: true,
    };
}

export function resolveMarketMode(market: MarketState | undefined, config: EvalConfig): { mode: EntryMode; fallback: boolean } {
    if (!market || market.breadth1030 == null || market.indexRet1030 == null) {
        return { mode: 'afternoon_close', fallback: true };
    }
    const strongMorning = market.breadth1030 >= config.strongBreadth
        && market.indexRet1030 >= config.indexStrongRet;
    if (strongMorning) {
        return { mode: 'morning_1030', fallback: false };
    }
    if (market.breadth1400 == null || market.indexRet1400 == null) {
        return { mode: 'afternoon_close', fallback: true };
    }
    const strongAfternoon = market.breadth1400 >= config.strongBreadth
        && market.indexRet1400 >= config.indexStrongRet;
    const weakAfternoon = market.breadth1400 <= config.weakBreadth
        || market.indexRet1400 <= config.indexWeakRet;
    if (strongAfternoon || !weakAfternoon) {
        return { mode: 'afternoon_close', fallback: false };
    }
    return { mode: 'next_open', fallback: false };
}

export interface EvaluateExitParams {
    entry: EntryResult;
    series: BarSeries;
    calendar: string[];
    horizon: number;
    exitRule: ExitRuleConfig;
    config: EvalConfig;
}

export function evaluateExit(params: EvaluateExitParams): ExitResult {
    const { entry, series, calendar, horizon, exitRule, config } = params;
    const entryIndex = entry.entryIndex;
    const requestedExitIndex = entryIndex + horizon;
    if (requestedExitIndex >= calendar.length) {
        return incompleteResult(calendar[calendar.length - 1] ?? entry.entryDateKey, entryIndex);
    }

    let exitIndex = requestedExitIndex;
    let staleExitDays = 0;
    while (exitIndex < calendar.length && !series.byDate.has(calendar[exitIndex])) {
        exitIndex++;
        staleExitDays++;
        if (staleExitDays > 5) { break; }
    }
    if (exitIndex >= calendar.length || !series.byDate.has(calendar[exitIndex])) {
        return incompleteResult(calendar[calendar.length - 1] ?? entry.entryDateKey, entryIndex);
    }

    const pathStart = entryIndex + 1; // A 股 T+1，买入当天不能卖出
    const pathEnd = exitIndex;
    const targetStop = resolveTargetStop(entry, series, exitRule);
    if (targetStop.incomplete) {
        return incompleteResult(calendar[exitIndex], entryIndex);
    }

    const exitBarAtDate = series.byDate.get(calendar[exitIndex]);
    if (!exitBarAtDate) {
        return incompleteResult(calendar[exitIndex], entryIndex);
    }
    let exitBar = exitBarAtDate;
    let exitPrice = exitBar.close;
    let exitReason: ExitResult['exitReason'] = 'fixed';
    let limitDownExit = false;
    let actualExitIndex = exitIndex;

    if (targetStop.target != null || targetStop.stop != null) {
        const target = targetStop.target;
        const stop = targetStop.stop;
        let done = false;
        for (let index = pathStart; index <= pathEnd; index++) {
            const bar = series.byDate.get(calendar[index]);
            if (!bar) { continue; }
            const hitTp = target != null && bar.high >= target;
            const hitSl = stop != null && bar.low <= stop;
            if (hitTp && hitSl) {
                // 同日同时触发，按保守口径先止损
                exitBar = bar;
                actualExitIndex = index;
                exitPrice = bar.oneWordLimitDown ? bar.close : stop;
                exitReason = 'sl';
                limitDownExit = bar.oneWordLimitDown;
                done = true;
                break;
            }
            if (hitSl) {
                exitBar = bar;
                actualExitIndex = index;
                exitPrice = bar.oneWordLimitDown ? bar.close : stop;
                exitReason = 'sl';
                limitDownExit = bar.oneWordLimitDown;
                done = true;
                break;
            }
            if (hitTp) {
                exitBar = bar;
                actualExitIndex = index;
                exitPrice = target;
                exitReason = 'tp';
                done = true;
                break;
            }
        }
        if (!done) {
            // 到期未触发，按到期收盘退出
            exitReason = 'fixed';
        }
    }

    if (exitBar.oneWordLimitDown && exitReason === 'fixed') {
        limitDownExit = true;
        exitReason = 'limit_down';
    }

    const exitDateKey = exitBar.dateKey;
    const returns = calcReturn(entry.price, exitPrice, entry.entryDateKey, exitDateKey, config);
    const { mfe, mae } = pathExtremes(
        series,
        calendar,
        pathStart,
        Math.min(actualExitIndex, calendar.length - 1),
        entry.price,
    );

    return {
        exitDateKey,
        exitIndex: actualExitIndex,
        exitPrice: round(exitPrice, 4),
        exitReason,
        grossReturn: returns.grossReturn,
        netReturn: returns.netReturn,
        mfe,
        mae,
        barsHeld: actualExitIndex - entryIndex,
        incomplete: false,
        limitDownExit,
        staleExitDays,
    };
}

function resolveTargetStop(
    entry: EntryResult,
    series: BarSeries,
    exitRule: ExitRuleConfig,
): { target: number | null; stop: number | null; incomplete: boolean } {
    if (exitRule.name === 'fixed') {
        return { target: null, stop: null, incomplete: false };
    }
    if (exitRule.name === 'tp3sl2' || exitRule.name === 'tp5sl3') {
        const takeProfit = exitRule.takeProfitPct ?? (exitRule.name === 'tp3sl2' ? 3 : 5);
        const stopLoss = exitRule.stopLossPct ?? (exitRule.name === 'tp3sl2' ? 2 : 3);
        return {
            target: entry.price * (1 + takeProfit / 100),
            stop: entry.price * (1 - stopLoss / 100),
            incomplete: false,
        };
    }
    if (exitRule.name === 'atr') {
        const entryBarIndex = series.indexByDate.get(entry.entryDateKey);
        const prevBar = entryBarIndex != null && entryBarIndex > 0 ? series.bars[entryBarIndex - 1] : null;
        const atr = prevBar?.atr14 ?? null;
        if (atr == null || !(atr > 0)) {
            return { target: null, stop: null, incomplete: true };
        }
        const takeProfit = exitRule.atrTakeProfit ?? 1.5;
        const stopLoss = exitRule.atrStopLoss ?? 1.0;
        return {
            target: entry.price + takeProfit * atr,
            stop: entry.price - stopLoss * atr,
            incomplete: false,
        };
    }
    return { target: null, stop: null, incomplete: false };
}

function pathExtremes(
    series: BarSeries,
    calendar: string[],
    startIndex: number,
    endIndex: number,
    entryPrice: number,
): { mfe: number; mae: number } {
    let maxHigh = -Infinity;
    let minLow = Infinity;
    for (let index = startIndex; index <= endIndex; index++) {
        const bar = series.byDate.get(calendar[index]);
        if (!bar) { continue; }
        if (bar.high > maxHigh) { maxHigh = bar.high; }
        if (bar.low < minLow) { minLow = bar.low; }
    }
    if (!Number.isFinite(maxHigh) || !Number.isFinite(minLow)) {
        return { mfe: 0, mae: 0 };
    }
    return {
        mfe: round((maxHigh / entryPrice - 1) * 100, 4),
        mae: round((minLow / entryPrice - 1) * 100, 4),
    };
}

function incompleteResult(exitDateKey: string, entryIndex: number): ExitResult {
    return {
        exitDateKey,
        exitIndex: entryIndex,
        exitPrice: 0,
        exitReason: 'incomplete',
        grossReturn: 0,
        netReturn: 0,
        mfe: 0,
        mae: 0,
        barsHeld: 0,
        incomplete: true,
        limitDownExit: false,
        staleExitDays: 0,
    };
}

function isPlausibleEntryPrice(price: number, bar: Bar): boolean {
    if (!(bar.low > 0) || !(bar.high > 0) || !(bar.close > 0)) { return false; }
    if (price < bar.low * 0.9 || price > bar.high * 1.1) { return false; }
    if (price < bar.close * 0.5 || price > bar.close * 2) { return false; }
    return true;
}

function ineligible(
    mode: EntryMode,
    entryDateKey: string,
    entryIndex: number,
    price: number,
    reason: string,
    fallback = false,
): EntryResult {
    return {
        mode,
        entryDateKey,
        entryIndex,
        price,
        fallback,
        eligible: false,
        excludeReason: reason,
    };
}
