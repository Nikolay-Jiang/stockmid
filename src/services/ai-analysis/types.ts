import { AiModel, AiProvider } from '@shared/constants/ai-constants';

export type AiReportStatus = 'ready' | 'generating' | 'failed';
export type AiAnalysisStatus = 'ready' | 'partial' | 'generating' | 'failed';

export interface AiReport {
    model: AiModel;
    label: string;
    provider: AiProvider;
    fallback: boolean;
    fallbackReason: string | null;
    status: AiReportStatus;
    content: string | null;
    generatedAt: string | null;
    dataAsOf: string | null;
    durationMs: number | null;
    error: string | null;
}

export interface AiAnalysisResponse {
    status: AiAnalysisStatus;
    /** 兼容旧前端：优先返回主模型内容，没有则返回提示文案。 */
    dscontent: string;
    reports: AiReport[];
    dataAsOf: string | null;
    generatedAt: string | null;
}

export interface BuiltContext {
    code: string;
    stockName: string;
    industry: string;
    dataAsOf: string;
    analysisDate: string;
    text: string;
}

export interface CachedReport {
    content: string;
    generatedAt: string;
    dataAsOf: string | null;
    durationMs: number | null;
    provider: AiProvider;
    fallback: boolean;
    fallbackReason: string | null;
}

export interface GeneratedReport {
    content: string;
    provider: AiProvider;
    fallback: boolean;
    fallbackReason: string | null;
    durationMs: number;
}
