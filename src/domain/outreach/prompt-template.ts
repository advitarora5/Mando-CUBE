import { readFileSync } from "node:fs";
import { join } from "node:path";

type Prompt = "draft" | "email" | "linkedin" | "hook-email";

// Used by server actions and the repository's Node scripts.
export function renderOutreachPrompt(name: Prompt, values: Record<string, string | number>): string {
  const path = join(process.cwd(), "src/domain/outreach/prompts", `${name}.txt`);
  const template = readFileSync(path, "utf8").replace(/\r\n/g, "\n").replace(/\n$/, "");
  return template.replace(/{{([a-zA-Z][a-zA-Z0-9]*)}}/g, (_, key: string) => {
    if (!Object.hasOwn(values, key)) throw new Error(`Unknown placeholder {{${key}}} in ${name}.txt`);
    return String(values[key]);
  });
}
