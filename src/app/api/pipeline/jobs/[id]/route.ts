import { handlePipelineJob } from '@/server/pipeline-jobs-api';

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return handlePipelineJob(request, { type: 'status', id });
}
