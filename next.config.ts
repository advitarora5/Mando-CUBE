import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    '/api/pipeline/jobs': ['./src/data/sec-sections-v1.json', './sec.json'],
  },
};

export default nextConfig;
