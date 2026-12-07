export type SearchScope = 'finance' | 'general';

export type SearchTimeRange = 'OneDay' | 'OneWeek' | 'OneMonth' | 'OneYear' | 'NoLimit';

export interface SearchResult {
    title: string;
    url: string;
    snippet: string;
    source?: string;
    date?: string;
}

export interface SearchToolArgs {
    query: string;
    scope?: SearchScope;
    timeRange?: SearchTimeRange;
}

export interface SearchExecutionResult {
    results: SearchResult[];
    provider: 'enhanced' | 'web';
    fallback: boolean;
    error?: string;
}
