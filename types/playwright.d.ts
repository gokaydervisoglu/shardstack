import type { PlaywrightTestConfig } from '@playwright/test';

export declare const ENV: Readonly<Record<string, string>>;
export declare function shardConfig(base: PlaywrightTestConfig): PlaywrightTestConfig;
export declare function fileMatcher(file: string, rootDir?: string | null): RegExp;
export declare function supportProjects(projects?: PlaywrightTestConfig['projects']): Set<string>;
export declare function supportProjectsByProject(projects?: PlaywrightTestConfig['projects']): Record<string, string[]>;
export declare function resolvePlaywrightPackage(searchDirs: string | string[]): string;
export declare function playwrightCli(appDir: string, searchDirs?: string[]): string;
