import type { IdentityCase, IdentityResult } from "./identity.ts";

export function identityAttemptDiagnostics(packet: IdentityCase, result: IdentityResult) {
  const failures = new Set<string>();
  for (const error of packet.errors) {
    if (/ENOTFOUND|EAI_AGAIN/i.test(error)) failures.add("website_dns_failure");
    else if (/HTTP (401|403|429)|challenge|captcha|robots unavailable/i.test(error)) failures.add("website_access_blocked");
    else if (/disallowed by robots/i.test(error)) failures.add("robots_disallowed");
    else if (/evidence too thin|too little readable text/i.test(error)) failures.add("thin_corporate_evidence");
    else if (/unsafe|non-public|off-host/i.test(error)) failures.add("unsafe_or_off_host_url");
    else if (/no available jobs/i.test(error)) failures.add("no_workday_jobs");
    else failures.add("evidence_fetch_error");
  }
  if (!packet.sources.some(source => source.side === "corporate" && source.text.trim())) failures.add("missing_corporate_input");
  if (!packet.sources.some(source => source.side === "workday" && source.text.trim())) failures.add("missing_workday_input");
  if (result.status === "model_error") failures.add("model_error");
  if (result.status === "invalid_output") failures.add("invalid_model_output");
  if (result.status === "insufficient_input") failures.add("insufficient_input");
  if (result.answer?.consistency_holds.length) failures.add("identity_policy_hold");
  else if (result.status === "done" && result.verdict === "different_company") failures.add("model_company_mismatch");
  else if (result.status === "done" && result.verdict === "insufficient_evidence") failures.add("model_uncertain");
  return { case_id: packet.id, corporate_url: packet.corporate_url, status: result.status, verdict: result.verdict,
    failure_codes: [...failures], collection_errors: [...packet.errors], model_error: result.error,
    consistency_holds: result.answer?.consistency_holds ?? [], explanation: result.answer?.explanation ?? null };
}
