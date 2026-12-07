/* eslint-disable max-len */
import fs from 'fs';
import path from 'path';
import {
    AI_CACHE_TTL_MS,
    AI_PROVIDER_IDS,
    AiModel,
    AiProvider,
} from '@shared/constants/ai-constants';
import { isValidStockCode } from '@shared/utils/stock-code';
import { CachedReport } from './types';

const CACHE_DIR = path.join(__dirname, '../../../data/qwen-cache');

export interface CacheMeta {
    code: string;
    model: AiModel;
    provider: AiProvider;
    fallback: boolean;
    fallbackReason: string | null;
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

function assertProvider(provider: string): asserts provider is AiProvider {
    if (!AI_PROVIDER_IDS.includes(provider as AiProvider)) {
        throw new Error('未知的 AI provider');
    }
}

function reportDir(provider: AiProvider, code: string): string {
    return resolveCachePath(provider, code);
}

function contentPath(provider: AiProvider, code: string, model: AiModel): string {
    return resolveCachePath(provider, code, `${model}.md`);
}

function metaPath(provider: AiProvider, code: string, model: AiModel): string {
    return resolveCachePath(provider, code, `${model}.meta.json`);
}

function legacyContentPath(code: string, model: AiModel): string {
    return resolveCachePath(code, `${model}.md`);
}

function legacyMetaPath(code: string, model: AiModel): string {
    return resolveCachePath(code, `${model}.meta.json`);
}

async function writeAtomic(filePath: string, content: string): Promise<void> {
    const tempPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
    await fs.promises.writeFile(tempPath, content, 'utf-8');
    await fs.promises.rename(tempPath, filePath);
}

async function readFile(
    filePath: string,
    metaFilePath: string,
    provider: AiProvider,
    fallback: boolean,
    fallbackReason: string | null,
    maxAgeMs: number,
): Promise<CachedReport | null> {
    try {
        const stat = await fs.promises.stat(filePath);
        if (Date.now() - stat.mtimeMs >= maxAgeMs) {
            return null;
        }
        const content = await fs.promises.readFile(filePath, 'utf-8');
        if (!content.trim()) {
            return null;
        }
        let meta: Record<string, unknown> = {};
        try {
            meta = JSON.parse(await fs.promises.readFile(metaFilePath, 'utf-8')) as Record<string, unknown>;
        } catch {
            // meta 是可选增强信息，缺失时回退到文件时间。
        }
        return {
            content,
            generatedAt: typeof meta.generatedAt === 'string' ? meta.generatedAt : stat.mtime.toISOString(),
            dataAsOf: typeof meta.dataAsOf === 'string' ? meta.dataAsOf : null,
            durationMs: typeof meta.durationMs === 'number' ? meta.durationMs : null,
            provider: AI_PROVIDER_IDS.includes(meta.provider as AiProvider)
                ? meta.provider as AiProvider
                : provider,
            fallback: typeof meta.fallback === 'boolean' ? meta.fallback : fallback,
            fallbackReason: typeof meta.fallbackReason === 'string'
                ? meta.fallbackReason
                : fallbackReason,
        };
    } catch {
        return null;
    }
}

export async function readCachedReport(
    code: string,
    model: AiModel,
    provider: AiProvider,
    maxAgeMs = AI_CACHE_TTL_MS,
): Promise<CachedReport | null> {
    assertStockCode(code);
    assertProvider(provider);

    const current = await readFile(
        contentPath(provider, code, model),
        metaPath(provider, code, model),
        provider,
        provider === 'dashscope',
        provider === 'dashscope' ? 'dashscope fallback cache' : null,
        maxAgeMs,
    );
    if (current) {
        return current;
    }

    // 兼容上一版没有 provider 目录、但由 DashScope 生成的缓存。
    if (provider === 'dashscope') {
        return readFile(
            legacyContentPath(code, model),
            legacyMetaPath(code, model),
            'dashscope',
            true,
            'legacy dashscope cache',
            maxAgeMs,
        );
    }

    return null;
}

export async function writeCachedReport(
    code: string,
    model: AiModel,
    provider: AiProvider,
    content: string,
    meta: CacheMeta,
): Promise<void> {
    assertStockCode(code);
    assertProvider(provider);
    await fs.promises.mkdir(reportDir(provider, code), { recursive: true });
    await writeAtomic(contentPath(provider, code, model), content);
    await writeAtomic(metaPath(provider, code, model), JSON.stringify(meta, null, 2));
}
