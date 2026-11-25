import { EvalConfig } from './types';

export interface ReturnResult {
    grossReturn: number;
    netReturn: number;
}

/**
 * 按“固定名义本金”计算扣费后收益。
 *
 * 佣金按 max(成交额 * 费率, 最低佣金) 计算，因此小仓位会被最低 5 元显著拉高成本。
 * 滑点作为成本直接扣除，不修改报价。
 */
export function calcReturn(
    entryPrice: number,
    exitPrice: number,
    entryDate: string,
    exitDate: string,
    config: EvalConfig,
): ReturnResult {
    const grossReturn = (exitPrice / entryPrice - 1) * 100;

    const shares = config.positionSize / entryPrice;
    const buyAmount = shares * entryPrice;
    const buyCommission = Math.max(buyAmount * config.commissionRate, config.minCommission);
    const buyTransfer = buyAmount * config.transferFeeRate;
    const buySlippage = buyAmount * config.slippageRate;
    const buyTotal = buyAmount + buyCommission + buyTransfer + buySlippage;

    const sellAmount = shares * exitPrice;
    const sellCommission = Math.max(sellAmount * config.commissionRate, config.minCommission);
    const sellTransfer = sellAmount * config.transferFeeRate;
    const stampRate = exitDate >= config.stampDutyChangeDay
        ? config.stampDutyRate
        : config.stampDutyRateBefore;
    const sellStamp = sellAmount * stampRate;
    const sellSlippage = sellAmount * config.slippageRate;
    const sellNet = sellAmount - sellCommission - sellTransfer - sellStamp - sellSlippage;

    const netReturn = (sellNet / buyTotal - 1) * 100;
    return {
        grossReturn: round(grossReturn, 4),
        netReturn: round(netReturn, 4),
    };
}

export function round(value: number, digits: number): number {
    if (!Number.isFinite(value)) { return value; }
    const factor = Math.pow(10, digits);
    return Math.round(value * factor) / factor;
}
