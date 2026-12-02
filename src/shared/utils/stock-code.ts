/**
 * A 股股票代码校验。
 * 期望格式：sh/sz/bj + 6 位数字，例如 sz000001、sh600519、bj430047。
 */
const STOCK_CODE_PATTERN = /^(sh|sz|bj)\d{6}$/i;

export function normalizeStockCode(code: string): string {
    return (code || '').trim().toLowerCase();
}

export function isValidStockCode(code: string): boolean {
    return STOCK_CODE_PATTERN.test(code);
}
