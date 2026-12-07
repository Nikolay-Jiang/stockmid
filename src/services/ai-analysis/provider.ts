/* eslint-disable max-len */
import logger from 'jet-logger';
import qwenRepo from '@repos/qwen-repo';
import opencodeGoRepo from '@repos/opencode-go-repo';
import {
    AI_GO_FAILURE_COOLDOWN_MS,
    AI_PRIMARY_PROVIDER,
    AiModel,
    AiProvider,
} from '@shared/constants/ai-constants';
import { GeneratedReport, BuiltContext } from './types';
import { buildUserPrompt, SYSTEM_PROMPT } from './prompt';
import { executeWebSearch, WEB_SEARCH_TOOL } from './web-search';

interface CooldownEntry {
    until: number;
    reason: string;
}

const goCooldowns = new Map<AiModel, CooldownEntry>();

function configuredPrimaryProvider(): AiProvider {
    const value = (process.env.AI_PRIMARY_PROVIDER || AI_PRIMARY_PROVIDER).toLowerCase();
    return value === 'dashscope' ? 'dashscope' : 'opencode-go';
}

function goCooldownReason(model: AiModel): string | null {
    const entry = goCooldowns.get(model);
    if (!entry) {
        return null;
    }
    if (entry.until <= Date.now()) {
        goCooldowns.delete(model);
        return null;
    }
    return entry.reason;
}

function isGoAvailable(model: AiModel): boolean {
    if (!(process.env.OPENCODE_GO_API_KEY || '').trim()) {
        return false;
    }
    return goCooldownReason(model) === null;
}

function sessionId(code: string, model: AiModel, dataAsOf: string): string {
    const safeModel = model.replace(/[^a-z0-9]+/gi, '_');
    const safeDate = dataAsOf.replace(/[^0-9]/g, '');
    return `ses_stockmid_${code}_${safeModel}_${safeDate}`;
}

function usageSummary(usage: Record<string, unknown> | null): string {
    if (!usage || typeof usage.opencode !== 'object' || usage.opencode === null) {
        return 'n/a';
    }
    const opencode = usage.opencode as Record<string, unknown>;
    return `list_cost=${String(opencode.list_cost ?? '-')} allowance=${String(opencode.allowance ?? '-')}`;
}

async function tryOpenCodeGo(
    code: string,
    model: AiModel,
    context: BuiltContext,
): Promise<GeneratedReport | null> {
    if (configuredPrimaryProvider() !== 'opencode-go') {
        return null;
    }
    if (!isGoAvailable(model)) {
        return null;
    }

    const usage = await opencodeGoRepo.getGoUsage();
    if (opencodeGoRepo.isGoRateLimited(usage)) {
        const reason = 'opencode-go rate-limited';
        goCooldowns.set(model, { until: Date.now() + AI_GO_FAILURE_COOLDOWN_MS, reason });
        logger.warn(`[ai-provider] ${code} ${model} ${reason}，回退 DashScope`);
        return null;
    }

    try {
        const result = await opencodeGoRepo.callGoModel({
            model,
            systemPrompt: SYSTEM_PROMPT,
            userPrompt: buildUserPrompt(context),
            tools: [WEB_SEARCH_TOOL],
            sessionId: sessionId(code, model, context.dataAsOf),
            executeTool: async (call) => {
                if (call.name !== WEB_SEARCH_TOOL.name) {
                    return `未知工具: ${call.name}`;
                }
                const search = await executeWebSearch(call.args);
                logger.info(
                    `[ai-provider] ${code} ${model} search via ${search.provider}`
                    + `${search.fallback ? ' (fallback)' : ''}`
                    + `: ${String(call.args.query || '').slice(0, 60)}`,
                );
                return search.output;
            },
        });
        logger.info(
            `[ai-provider] ${code} ${model} provider=opencode-go `
            + `duration=${result.durationMs}ms searches=${result.toolCalls} ${usageSummary(result.usage)}`,
        );
        return {
            content: result.content,
            provider: 'opencode-go',
            fallback: false,
            fallbackReason: null,
            durationMs: result.durationMs,
        };
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        goCooldowns.set(model, { until: Date.now() + AI_GO_FAILURE_COOLDOWN_MS, reason });
        logger.err(`[ai-provider] ${code} ${model} OpenCode Go 失败，回退 DashScope: ${reason}`);
        return null;
    }
}

async function tryDashScope(
    code: string,
    model: AiModel,
    context: BuiltContext,
    fallbackReason: string | null,
): Promise<GeneratedReport> {
    const startedAt = Date.now();
    try {
        const result = await qwenRepo.callQwen(buildUserPrompt(context), {
            model,
            systemPrompt: SYSTEM_PROMPT,
        });
        const durationMs = Date.now() - startedAt;
        logger.info(
            `[ai-provider] ${code} ${model} provider=dashscope `
            + `fallback=${fallbackReason ? 'true' : 'false'} duration=${durationMs}ms `
            + `searches=${result.webSearchCount}`,
        );
        return {
            content: result.content,
            provider: 'dashscope',
            fallback: Boolean(fallbackReason),
            fallbackReason,
            durationMs,
        };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new Error(
            fallbackReason
                ? `OpenCode Go 失败: ${fallbackReason}; DashScope 也失败: ${message}`
                : `DashScope 失败: ${message}`,
        );
    }
}

/**
 * 主备生成：默认 OpenCode Go，失败/限流/超时回退 DashScope。
 */
export async function generateReport(
    code: string,
    model: AiModel,
    context: BuiltContext,
): Promise<GeneratedReport> {
    if (configuredPrimaryProvider() === 'opencode-go') {
        const goReport = await tryOpenCodeGo(code, model, context);
        if (goReport) {
            return goReport;
        }
    }

    const fallbackReason = goCooldownReason(model)
        ?? (configuredPrimaryProvider() === 'opencode-go'
            ? 'opencode-go unavailable'
            : null);
    return tryDashScope(code, model, context, fallbackReason);
}

export default {
    generateReport,
} as const;
