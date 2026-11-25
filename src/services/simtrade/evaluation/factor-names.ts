/**
 * 因子名称与展示标签。
 *
 * 单独放在这里，避免 `config.ts` 为了校验因子而反向依赖 `factors.ts`
 * （factors.ts 又依赖 config 的成本/版本常量）。
 */

export type FactorName =
    | 'rev_5'
    | 'rev_20'
    | 'vol_ratio_5'
    | 'amount_20'
    | 'dist_ma20'
    | 'bb_low'
    | 'atr_pct_low'
    | 'vol_20_low'
    | 'mom_20'
    | 'mom_60'
    | 'rsi7_low'
    | 'price_low'
    | 'mktcap_low'
    | 'turnover_20_low'
    | 'div_yield'
    | 'sector_mom_20'
    | 'rel_rev_20';

export const ALL_FACTORS: FactorName[] = [
    'rev_5',
    'rev_20',
    'vol_ratio_5',
    'amount_20',
    'dist_ma20',
    'bb_low',
    'atr_pct_low',
    'vol_20_low',
    'mom_20',
    'mom_60',
    'rsi7_low',
    'price_low',
    'mktcap_low',
    'turnover_20_low',
    'div_yield',
    'sector_mom_20',
    'rel_rev_20',
];

export const FACTOR_LABELS: Record<FactorName, string> = {
    rev_5: '5日反转',
    rev_20: '20日反转',
    vol_ratio_5: '5日量比',
    amount_20: '20日成交额',
    dist_ma20: 'MA20 下方距离',
    bb_low: '布林带低位',
    atr_pct_low: '低波动(ATR%)',
    vol_20_low: '低波动(20日)',
    mom_20: '20日动量',
    mom_60: '60日动量',
    rsi7_low: 'RSI7 低位',
    price_low: '低价股',
    mktcap_low: '小市值',
    turnover_20_low: '低换手(20日)',
    div_yield: '股息率',
    sector_mom_20: '行业动量(20日)',
    rel_rev_20: '行业相对反转',
};

/** 需要当日横截面信息（行业）才能计算的因子 */
export const CROSS_SECTION_FACTORS: FactorName[] = ['sector_mom_20', 'rel_rev_20'];

export function isFactorName(value: string): value is FactorName {
    return (ALL_FACTORS as string[]).includes(value);
}
