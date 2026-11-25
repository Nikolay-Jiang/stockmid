import fs from 'fs';
import path from 'path';
import { configHash } from './config';
import { EvalConfig, EvalReport } from './types';

export function cachePath(config: EvalConfig): string {
    return path.resolve(
        process.cwd(),
        config.outputDir,
        'w',
        configHash(config),
        `${config.startDay}_${config.endDay}.json`,
    );
}

export function readCache(config: EvalConfig): EvalReport | null {
    if (!config.cache) { return null; }
    const file = cachePath(config);
    if (!fs.existsSync(file)) { return null; }
    try {
        return JSON.parse(fs.readFileSync(file, 'utf-8')) as EvalReport;
    } catch {
        return null;
    }
}

export function writeCache(config: EvalConfig, report: EvalReport): string {
    const file = cachePath(config);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(report, null, 2), 'utf-8');
    return file;
}
