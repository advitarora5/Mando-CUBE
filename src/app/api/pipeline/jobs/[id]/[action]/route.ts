import { handlePipelineJob } from '@/server/pipeline-jobs-api';

export async function POST(request: Request, { params }: { params: Promise<{ id: string; action: string }> }) {
  const { id, action } = await params;
  return handlePipelineJob(request, { type: 'control', id, action });
}
