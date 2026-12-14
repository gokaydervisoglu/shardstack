import type { NextConfig } from 'next';
import { withShardBuild } from 'shardstack/next';

const nextConfig: NextConfig = {
  reactStrictMode: true,
};

export default withShardBuild(nextConfig);
