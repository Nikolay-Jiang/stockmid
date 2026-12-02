import logger from 'jet-logger';
import qwenRepo from '@repos/qwen-repo';
import {
    AI_FAILURE_COOLDOWN_MS,
    AI_MODEL_IDS,
    AI_MODEL_LABELS,
    AI_PRIMARY_MODEL,
    AiModel,
} from '@shared/constants/ai-constants';
import { buildContext } from './ai-analysis/context';
import { writeCachedReport, readCachedReport } from './ai-analysis/cache';
import { buildUserPrompt, SYSTEM_PROMPT } from './ai-analysis/prompt';
import { AiAnalysisResponse, AiReport, BuiltContext, CachedReport } from './ai-analysis/types';

const generatingTasks = new Set<string>();
const failures = new Map<string, { at: number; error: string }>();

const taskKey = (code: string, model: AiModel): string => `${code}:${model}`;

function hasApiKey(): boolean {
    return Boolean((process.env.DASHSCOPE_API_KEY || '').trim());
}

async function readAllCached(code: string): Promise<Map<AiModel, CachedReport | null>> {
    const entries = await Promise.all(AI_MODEL_IDS.map(
        async (model): Promise<[AiModel, CachedReport | null]> => {
            return [model, await readCachedReport(code, model)];
        },
    ));
    return new Map(entries);
}

function startGeneration(code: string, model: AiModel, context: BuiltContext): void {
    const key = taskKey(code, model);
    if (generatingTasks.has(key)) {
        return;
    }
    generatingTasks.add(key);
    failures.delete(key);
    const startedAt = Date.now();

    void (async () => {
        try {
            logger.info(`[qwen-service] 开始生成: ${code} ${model}`);
            const result = await qwenRepo.callQwen(buildUserPrompt(context), {
                model,
                systemPrompt: SYSTEM_PROMPT,
            });
            const durationMs = Date.now() - startedAt;
            await writeCachedReport(code, model, result.content, {
                code,
                model,
                generatedAt: new Date().toISOString(),
                dataAsOf: context.dataAsOf,
                durationMs,
            });
            logger.info(
                `[qwen-service] 生成完成: ${code} ${model} ${durationMs}ms, `
                + `searches=${result.webSearchCount}`,
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            failures.set(key, { at: Date.now(), error: message });
            logger.err(`[qwen-service] 生成失败: ${code} ${model} - ${message}`);
        } finally {
            generatingTasks.delete(key);
        }
    })();
}

function toReport(model: AiModel, cached: CachedReport | null, code: string): AiReport {
    if (cached) {
        return {
            model,
            label: AI_MODEL_LABELS[model],
            status: 'ready',
            content: cached.content,
            generatedAt: cached.generatedAt,
            dataAsOf: cached.dataAsOf,
            durationMs: cached.durationMs,
            error: null,
        };
    }

    const key = taskKey(code, model);
    if (generatingTasks.has(key)) {
        return {
            model,
            label: AI_MODEL_LABELS[model],
            status: 'generating',
            content: null,
            generatedAt: null,
            dataAsOf: null,
            durationMs: null,
            error: null,
        };
    }

    const failure = failures.get(key);
    if (failure) {
        return {
            model,
            label: AI_MODEL_LABELS[model],
            status: 'failed',
            content: null,
            generatedAt: null,
            dataAsOf: null,
            durationMs: null,
            error: failure.error,
        };
    }

    return {
        model,
        label: AI_MODEL_LABELS[model],
        status: 'generating',
        content: null,
        generatedAt: null,
        dataAsOf: null,
        durationMs: null,
        error: null,
    };
}

/**
 * 获取个股 AI 分析。
 * 两个模型并行生成；命中缓存的模型直接返回，未命中的模型异步生成。
 */
async function getAnalysis(code: string): Promise<AiAnalysisResponse> {
    const cachedMap = await readAllCached(code);
    const missingModels = AI_MODEL_IDS.filter(model => !cachedMap.get(model));

    if (missingModels.length > 0) {
        if (!hasApiKey()) {
            for (const model of missingModels) {
                failures.set(taskKey(code, model), {
                    at: Date.now(),
                    error: 'DASHSCOPE_API_KEY 未配置',
                });
            }
        } else {
            const modelsToGenerate: AiModel[] = [];
            for (const model of missingModels) {
                const key = taskKey(code, model);
                if (generatingTasks.has(key)) {
                    continue;
                }
                const failure = failures.get(key);
                if (failure && Date.now() - failure.at < AI_FAILURE_COOLDOWN_MS) {
                    continue;
                }
                modelsToGenerate.push(model);
            }

            if (modelsToGenerate.length > 0) {
                // 先校验股票并构建一次上下文，两个模型共用。
                const context = await buildContext(code);
                for (const model of modelsToGenerate) {
                    startGeneration(code, model, context);
                }
            }
        }
    }

    const reports = AI_MODEL_IDS.map(model => toReport(model, cachedMap.get(model) ?? null, code));
    const readyReports = reports.filter(report => report.status === 'ready');
    const failedReports = reports.filter(report => report.status === 'failed');

    let status: AiAnalysisResponse['status'];
    if (readyReports.length === reports.length) {
        status = 'ready';
    } else if (readyReports.length > 0) {
        status = 'partial';
    } else if (failedReports.length === reports.length) {
        status = 'failed';
    } else {
        status = 'generating';
    }

    const primaryReport = reports.find(
        report => report.model === AI_PRIMARY_MODEL && report.status === 'ready',
    ) ?? readyReports[0] ?? null;
    const failureMessage = failedReports.find(report => report.error)?.error;
    const dscontent = primaryReport?.content
        ?? (status === 'failed'
            ? `AI 分析生成失败：${failureMessage ?? '请稍后再试'}`
            : '报告正在生成，请稍候');

    return {
        status,
        dscontent,
        reports,
        dataAsOf: readyReports[0]?.dataAsOf ?? null,
        generatedAt: primaryReport?.generatedAt ?? null,
    };
}

/**
 * 兼容旧调用：只返回主报告文本；无可用报告时返回 null。
 */
async function getds(code: string): Promise<string | null> {
    const result = await getAnalysis(code);
    const hasReadyReport = result.reports.some(report => report.status === 'ready');
    if (result.status === 'generating' && !hasReadyReport) {
        return null;
    }
    return result.dscontent;
}

export default {
    getAnalysis,
    getds,
} as const;
