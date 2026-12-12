import {z} from 'zod';
import {jobRequest} from './repository.ts';

const uuid=z.uuid();
const limits=z.object({
  max_companies:z.number().int().positive().max(2147483647),
  max_runtime_seconds:z.number().int().positive().max(2147483647),
  max_ai_usd:z.number().finite().nonnegative().max(99999999.999999),
  max_treg_usd:z.number().finite().nonnegative().max(99999999.999999),
});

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
  const company=target==='company'?uuid.parse(scope):null;
  const slice=target==='slice'?z.number().int().min(1).max(10).parse(Number(scope)):null;
  const caps=limits.parse({max_companies:opts['--max-companies']??1,max_runtime_seconds:opts['--max-runtime']??300,
    max_ai_usd:opts['--max-ai']??0,max_treg_usd:opts['--max-treg']??0});
  return {staging,command:'create',kind:target as 'company'|'slice',company_id:company,slice_number:slice,...caps,
    request:jobRequest.parse({no_llm:!!opts['--no-llm'],no_treg:!!opts['--no-treg']})} as const;
}
