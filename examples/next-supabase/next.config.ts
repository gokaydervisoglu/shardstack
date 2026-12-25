import type { NextConfig } from 'next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
};

export default process.env.SHARDSTACK_BUILD_DIR
  ? async (phase: string, ctx: unknown) => {
      const pkg = 'shardstack/next';
      const { withShardBuild } = await import(pkg);
      const wrapped = withShardBuild(nextConfig);
      return typeof wrapped === 'function' ? wrapped(phase, ctx) : wrapped;
    }
  : nextConfig;
