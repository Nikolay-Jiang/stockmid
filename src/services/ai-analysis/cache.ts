/* eslint-disable max-len */
import fs from 'fs';
import path from 'path';
import { AI_CACHE_TTL_MS, AiModel } from '@shared/constants/ai-constants';
import { isValidStockCode } from '@shared/utils/stock-code';
import { CachedReport } from './types';

const CACHE_DIR = path.join(__dirname, '../../../data/qwen-cache');

export interface CacheMeta {
    code: string;
    model: AiModel;
    generatedAt: string;
    dataAsOf: string;
    durationMs: number;
}

function resolveCachePath(...segments: string[]): string {
    const root = path.resolve(CACHE_DIR);
    const target = path.resolve(root, ...segments);
    if (target !== root && !target.startsWith(root + path.sep)) {
        throw new Error('缓存路径越界');
    }
    return target;
}

function assertStockCode(code: string): void {
    if (!isValidStockCode(code)) {
        throw new Error('股票代码格式不正确');
    }
}

function reportDir(code: string): string {
    return resolveCachePath(code);
}

function contentPath(code: string, model: AiModel): string {
    return resolveCachePath(code, `${model}.md`);
}

function metaPath(code: string, model: AiModel): string {
    return resolveCachePath(code, `${model}.meta.json`);
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tempPath, content, 'utf-8');
    await fs.promises.rename(tempPath, filePath);
}

export async function readCachedReport(code: string, model: AiModel): Promise<CachedReport | null> {
    assertStockCode(code);
    const filePath = contentPath(code, model);
    try {
        const stat = await fs.promises.stat(filePath);
        if (Date.now() - stat.mtimeMs >= AI_CACHE_TTL_MS) {
            return null;
        }
        const content = await fs.promises.readFile(filePath, 'utf-8');
        if (!content.trim()) {
            return null;
        }
        let meta: Record<string, unknown> = {};
        try {
            meta = JSON.parse(await fs.promises.readFile(metaPath(code, model), 'utf-8')) as Record<string, unknown>;
        } catch {
            // meta 是可选增强信息，缺失时回退到文件时间。
        }
        return {
            content,
            generatedAt: typeof meta.generatedAt === 'string' ? meta.generatedAt : stat.mtime.toISOString(),
            dataAsOf: typeof meta.dataAsOf === 'string' ? meta.dataAsOf : null,
            durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : null,
        };
    } catch {
        return null;
    }
}

export async function writeCachedReport(
    code: string,
    model: AiModel,
    content: string,
    meta: CacheMeta,
): Promise<void> {
    assertStockCode(code);
    await fs.promises.mkdir(reportDir(code), { recursive: true });
    await writeAtomic(contentPath(code, model), content);
    await writeAtomic(metaPath(code, model), JSON.stringify(meta, null, 2));
}
