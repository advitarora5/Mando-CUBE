import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingIncludes: {
    '/api/pipeline/jobs': ['./src/data/sec-sections-v1.json', './sec.json'],
    '/companies/*': ['./src/domain/outreach/prompts/*.txt'],
    '/todays-leads': ['./src/domain/outreach/prompts/*.txt'],
  },
};

export default nextConfig;
