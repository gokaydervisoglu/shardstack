/** Set by shardstack while it builds or starts a shard's app. */
export declare const BUILD_DIR_ENV: 'SHARDSTACK_BUILD_DIR';
/** Returns the config unchanged, except inside a shardstack run, where the build goes to the shard's own folder. */
export declare function withShardBuild<T>(config: T): T;
export declare function shardSettings(dir: string, appDir: string): { distDir: string; tsconfigPath: string | null };
