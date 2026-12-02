import StatusCodes from 'http-status-codes';
import { Request, Response, Router } from 'express';

import { getNewsHistory, getTodayNewsSummary } from '@services/news-service';
import type { NewsSnapshotType } from '@services/news-service';
import { GetUserIDByHeader } from './middleware';

const router = Router();
const { OK, UNAUTHORIZED, BAD_REQUEST, INTERNAL_SERVER_ERROR } = StatusCodes;

const SNAPSHOTS: NewsSnapshotType[] = ['auto', 'am', 'pm'];

const asyncHandler = (
    handler: (req: Request, res: Response) => Promise<unknown>,
) => (req: Request, res: Response): void => {
    void handler(req, res);
};

router.get('/today', asyncHandler(async (req: Request, res: Response) => {
    const authorization = req.headers.authorization;
    if (!authorization) {
        return res.status(UNAUTHORIZED).json({ error: 'Unauthorized' });
    }
    try {
        await GetUserIDByHeader(String(authorization));
    }
    catch {
        return res.status(UNAUTHORIZED).json({ error: 'Unauthorized' });
    }

    const snapshotParam = typeof req.query.snapshot === 'string' ? req.query.snapshot : 'auto';
    if (!SNAPSHOTS.includes(snapshotParam as NewsSnapshotType)) {
        return res.status(BAD_REQUEST).json({ error: 'snapshot must be auto, am or pm' });
    }

    try {
        const data = await getTodayNewsSummary(snapshotParam as NewsSnapshotType);
        return res.status(OK).json(data);
    }
    catch (error) {
        return res.status(INTERNAL_SERVER_ERROR).json({
            error: error instanceof Error ? error.message : 'Failed to load news summary',
        });
    }
}));

router.get('/history', asyncHandler(async (req: Request, res: Response) => {
    const authorization = req.headers.authorization;
    if (!authorization) {
        return res.status(UNAUTHORIZED).json({ error: 'Unauthorized' });
    }
    try {
        await GetUserIDByHeader(String(authorization));
    }
    catch {
        return res.status(UNAUTHORIZED).json({ error: 'Unauthorized' });
    }

    const daysParam = Number(req.query.days);
    const days = Number.isFinite(daysParam)
        ? Math.min(180, Math.max(20, Math.trunc(daysParam)))
        : 60;

    try {
        const data = await getNewsHistory(days);
        return res.status(OK).json(data);
    }
    catch (error) {
        return res.status(INTERNAL_SERVER_ERROR).json({
            error: error instanceof Error ? error.message : 'Failed to load news history',
        });
    }
}));

export default router;
