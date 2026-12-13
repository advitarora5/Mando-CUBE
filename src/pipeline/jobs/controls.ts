import {z} from 'zod';
import { SECTION_COUNT } from '../sections.ts';
import {jobRequest} from './repository.ts';

const uuid=z.uuid();
const limits = {
  max_companies: z.number().int().positive().max(2147483647).default(1),
  max_runtime_seconds: z.number().int().positive().max(2147483647).default(300),
  max_ai_usd: z.number().finite().nonnegative().max(99999999.999999).default(0),
  max_treg_usd: z.number().finite().nonnegative().max(99999999.999999).default(0),
};
const options = { ...limits, request: jobRequest.default(jobRequest.parse({})) };
export const createJobRequest = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('company'), company_id: uuid.transform(id => id.toLowerCase()), ...options }),
  z.strictObject({ kind: z.literal('slice'), slice_number: z.number().int().min(1).max(SECTION_COUNT), ...options }),
]);
export type CreateJobRequest = z.output<typeof createJobRequest>;

export function parseJobControl(argv:string[]) {
  if (argv.filter(a=>a==='--staging').length>1) throw Error('Repeated --staging option');
  const staging=argv.includes('--staging');
  const [command,target,...args]=argv.filter(a=>a!=='--staging');
  if (['status','cancel','resume'].includes(command)) {
    if (args.length) throw Error('Usage: pipeline-job [--staging] status|cancel|resume <job-id>');
    return {staging,command:command as 'status'|'cancel'|'resume',id:uuid.parse(target)} as const;
  }
  if (command!=='create' || !['company','slice'].includes(target)) throw Error('Usage: pipeline-job [--staging] create company <uuid>|slice <1-10> [limits] [--no-llm] [--no-treg]');
  const [scope,...flags]=args,opts:Record<string,number|boolean>={};
  for(let i=0;i<flags.length;i++) {
    const flag=flags[i];
    if (!['--max-companies','--max-runtime','--max-ai','--max-treg','--no-llm','--no-treg'].includes(flag) || flag in opts) throw Error('Unknown or repeated option');
    if(flag.startsWith('--no-')) opts[flag]=true;
    else {
      const value=flags[++i];
      if(!value?.trim() || value.startsWith('--')) throw Error(`Missing value for ${flag}`);
      opts[flag]=Number(value);
    }
  }
  const scopeInput = target === 'company' ? { company_id: scope } : { slice_number: Number(scope) };
  const job = createJobRequest.parse({
    kind: target,
    ...scopeInput,
    max_companies: opts['--max-companies'],
    max_runtime_seconds: opts['--max-runtime'],
    max_ai_usd: opts['--max-ai'],
    max_treg_usd: opts['--max-treg'],
    request: { no_llm: !!opts['--no-llm'], no_treg: !!opts['--no-treg'] },
  });
  const scopeFields = job.kind === 'company' ? { ...job, slice_number: null } : { ...job, company_id: null };
  return { ...scopeFields, staging, command: 'create' } as const;
}
