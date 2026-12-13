import { handlePipelineJob } from '@/server/pipeline-jobs-api';

export function POST(request: Request) {
  return handlePipelineJob(request, { type: 'create' });
}
