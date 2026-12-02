/**
 * AI 个股分析相关常量。
 */

// 双模型：Qwen4-Max 负责深度，DeepSeek-V4.1-Flash 负责快速/审慎对照。
export const AI_MODEL_IDS = ['qwen4-max', 'deepseek-v4.1-flash'] as const;
export type AiModel = typeof AI_MODEL_IDS[number];

export const AI_PRIMARY_MODEL: AiModel = 'qwen4-max';

export const AI_MODEL_LABELS: Record<AiModel, string> = {
    'qwen4-max': 'Qwen4-Max',
    'deepseek-v4.1-flash': 'DeepSeek-V4.1-Flash',
};

// 缓存保留 15 天。
export const AI_CACHE_TTL_MS = 15 * 24 * 60 * 60 * 1000;

// 单次模型调用超时。
export const AI_TIMEOUT_MS = 180 * 1000;

export const AI_MAX_OUTPUT_TOKENS = 5000;
export const AI_TEMPERATURE = 0.2;
export const AI_REASONING_EFFORT = 'low';
export const AI_MAX_SEARCHES = 2;

// 上下文：取 61 个交易日，展示最近 20 日。
export const AI_CONTEXT_DAYS = 61;
export const AI_RECENT_DAYS = 20;

// 单只股票某个模型失败后的冷却时间，避免上游故障时连续重试。
export const AI_FAILURE_COOLDOWN_MS = 60 * 1000;
