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

export const AI_PROVIDER_IDS = ['opencode-go', 'dashscope'] as const;
export type AiProvider = typeof AI_PROVIDER_IDS[number];

export const AI_PRIMARY_PROVIDER: AiProvider = 'opencode-go';
export const AI_FALLBACK_PROVIDER: AiProvider = 'dashscope';

export const AI_PROVIDER_LABELS: Record<AiProvider, string> = {
    'opencode-go': 'OpenCode Go',
    'dashscope': 'DashScope',
};

// 缓存保留 15 天。
export const AI_CACHE_TTL_MS = 15 * 24 * 60 * 60 * 1000;

// 回退报告缓存 1 小时，过期后重新优先尝试主 provider。
export const AI_FALLBACK_CACHE_TTL_MS = 60 * 60 * 1000;

// OpenCode Go 失败后的冷却时间，冷却期内直接走 DashScope。
export const AI_GO_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

// 搜索结果缓存 10 分钟。
export const AI_SEARCH_CACHE_TTL_MS = 10 * 60 * 1000;
export const AI_SEARCH_RESULT_COUNT = 5;
export const AI_SEARCH_SNIPPET_MAX = 300;

// 单次模型调用超时。
export const AI_TIMEOUT_MS = 180 * 1000;

// Go 工具回路总超时（包含模型调用和搜索调用）。
export const AI_GO_TOTAL_TIMEOUT_MS = 180 * 1000;
export const AI_TOOL_LOOP_MAX_ROUNDS = 3;

export const AI_MAX_OUTPUT_TOKENS = 5000;
export const AI_TEMPERATURE = 0.2;
export const AI_REASONING_EFFORT = 'low';
export const AI_MAX_SEARCHES = 2;

// 上下文：取 61 个交易日，展示最近 20 日。
export const AI_CONTEXT_DAYS = 61;
export const AI_RECENT_DAYS = 20;

// 单只股票某个模型失败后的冷却时间，避免上游故障时连续重试。
export const AI_FAILURE_COOLDOWN_MS = 60 * 1000;
