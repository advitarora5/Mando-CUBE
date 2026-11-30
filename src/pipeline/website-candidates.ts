import { isIP } from "node:net";
import { normalizeDomain, normalizeName } from "../domain/ingestion/normalize.ts";
import { exactSiteCapture } from "./identity-evidence.ts";
import { MAX_IDENTITY_AGE_MS } from "./identity.ts";
import type { TregTransport, WebsiteCapture, WorkdaySite } from "./types.ts";

const REFERENCE_HOSTS = /(^|\.)(linkedin\.com|facebook\.com|instagram\.com|youtube\.com|twitter\.com|x\.com|eeoc\.gov|dol\.gov|uscis\.gov|wikipedia\.org|myworkdayjobs\.com|myworkdaysite\.com|glassdoor\.com|indeed\.com|zoominfo\.com|rocketreach\.co|urldefense\.com)$/i;

export function corporateCandidateUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 2048) return null;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:" || url.username || url.password || url.port || !normalizeDomain(url.hostname)
      || isIP(url.hostname) || /\.(local|localhost|internal|home|arpa|invalid|test)$/.test(url.hostname)
      || REFERENCE_HOSTS.test(url.hostname)) return null;
    url.search = ""; url.hash = "";
    return url.href;
  } catch { return null; }
}

export type DiscoveredWebsite = { url: string; title: string; domain: string };
export type WebsiteCandidateManifest = { version: 1; generated_at: string; candidates: { name: string; corporate_urls: string[]; query: string; results: DiscoveredWebsite[] }[] };

export function searchWebsiteCandidates(body: unknown): DiscoveredWebsite[] {
  const rows = (body as { results?: unknown })?.results;
  if (!Array.isArray(rows)) throw Error("website search returned malformed results");
  const candidates: DiscoveredWebsite[] = [];
  for (const row of rows.slice(0, 10)) {
    if (!row || typeof row !== "object" || typeof row.url !== "string" || typeof row.title !== "string") throw Error("website search returned malformed results");
    const url = corporateCandidateUrl(row.url);
    if (!url) continue;
    const domain = normalizeDomain(url)!;
    if (!candidates.some(candidate => candidate.domain === domain)) candidates.push({ url, title: row.title.slice(0, 300), domain });
  }
  return candidates.slice(0, 3);
}

export function websiteEmployerNames(captures: WebsiteCapture[], sites: WorkdaySite[], name: string, now = new Date()): string[] {
  const normalized = normalizeName(name), names = new Map<string, string>();
  for (const capture of captures.slice(0, 20)) {
    const age = +now - Date.parse(capture.fetched_at);
    if (!Number.isFinite(age) || age < -300000 || age > MAX_IDENTITY_AGE_MS || capture.meta.normalized_name !== normalized) continue;
    if (!sites.some(site => site.enabled && site.normalized_name === normalized && exactSiteCapture(capture, {
      id: "website-search", target_name: name, corporate_url: "https://unused.example/", review_id: null,
      site: { tenant: site.tenant, pod: site.pod, site: site.site },
    }))) continue;
    try {
      const body = JSON.parse(capture.body);
      const employer = body.hiringOrganization?.name;
      if (typeof body.jobPostingInfo?.jobDescription !== "string" || typeof employer !== "string" || !employer.trim() || employer.length > 200 || /[<>\r\n]/.test(employer)) continue;
      const key = normalizeName(employer);
      if (!names.has(key)) names.set(key, employer.trim());
    } catch { continue; }
  }
  return [...names.values()].slice(0, 2);
}

export async function discoverWebsiteCandidates(treg: TregTransport, name: string, employerNames: string[] = []) {
  const query = `${employerNames[0] ?? name} official corporate website careers`;
  const response = await treg.call("tinyfish.web.search", { query: { query, domain_type: "web" },
    headers: { "X-Treg-Route-Max-Cost": "0", "X-Treg-Route-Waterfall": "0" }, timeoutMs: 15000 });
  if (!Number.isFinite(response.cost_usd) || response.cost_usd !== 0) throw Error("website discovery requires an explicit zero charge");
  if (!response.ok) throw Error(response.error);
  const results = searchWebsiteCandidates(response.body);
  return { name, corporate_urls: results.map(result => result.url), query, results, employer_names: employerNames };
}

export function parseWebsiteCandidateManifest(value: unknown): WebsiteCandidateManifest {
  const manifest = value as WebsiteCandidateManifest;
  if (!manifest || manifest.version !== 1 || !Number.isFinite(Date.parse(manifest.generated_at))
    || !Array.isArray(manifest.candidates) || manifest.candidates.length > 500) throw Error("Invalid website candidate manifest");
  const seen = new Set<string>();
  for (const candidate of manifest.candidates) {
    if (!candidate || typeof candidate.name !== "string" || !candidate.name.trim() || candidate.name.length > 200
      || !Array.isArray(candidate.corporate_urls) || candidate.corporate_urls.length > 3) throw Error("Invalid website candidate manifest entry");
    const key = normalizeName(candidate.name);
    if (seen.has(key)) throw Error("Duplicate company in website candidate manifest");
    seen.add(key);
    if (candidate.corporate_urls.some(url => !corporateCandidateUrl(url))) throw Error("Unsafe URL in website candidate manifest");
  }
  return manifest;
}
