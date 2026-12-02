import StatusCodes from 'http-status-codes';
import qwenService from '@services/qwen-service';
import { NextFunction, Request, Response, Router } from 'express';
import { StockNotFoundError } from '@shared/errors';
import { isValidStockCode, normalizeStockCode } from '@shared/utils/stock-code';

// Constants
const router = Router();
const { BAD_REQUEST, NOT_FOUND, OK } = StatusCodes;

// Paths
export const p = {
    getds: '/callds/:stockcode',
} as const;

async function handleGetAnalysis(req: Request, res: Response, next: NextFunction): Promise<void> {
    const stockcode = normalizeStockCode(req.params.stockcode);
    if (!isValidStockCode(stockcode)) {
        res.status(BAD_REQUEST).json({
            error: '股票代码格式不正确，应为 sh/sz/bj + 6 位数字',
        });
        return;
    }

    try {
        const result = await qwenService.getAnalysis(stockcode);
        res.status(OK).json(result);
    } catch (error) {
        if (error instanceof StockNotFoundError) {
            res.status(NOT_FOUND).json({ error: '股票不存在' });
            return;
        }
        next(error);
    }
}

/**
 * Get AI analysis reports for a stock.
 * 未缓存时异步生成两个模型的报告；已缓存的模型直接返回。
 */
router.get(p.getds, (req: Request, res: Response, next: NextFunction) => {
    void handleGetAnalysis(req, res, next);
});

export default router;
