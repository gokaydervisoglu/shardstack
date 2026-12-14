import type { PlaywrightTestConfig } from '@playwright/test';

export declare const ENV: Readonly<Record<'files' | 'appUrl' | 'outputDir' | 'reportJson' | 'blobDir' | 'runId' | 'index' | 'total' | 'mode', string>>;
/** Your Playwright config, narrowed to one shard: its spec files, its app URL and its reports. */
export declare function shardConfig<T extends PlaywrightTestConfig>(base: T): T;
export declare function fileMatcher(file: string): RegExp;
export declare function supportProjects(projects?: PlaywrightTestConfig['projects']): Set<string>;
export declare function playwrightCli(appDir: string): string;
