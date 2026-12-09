"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import type { EmailOption } from "@/domain/outreach/options";
import { chooseEmailOption, generateEmailOptions, rerollEmailOption } from "./options-actions";

type Shown = EmailOption & { original?: boolean };
const writing = (option: EmailOption) => ({ subject: option.subject, body: option.body });

// Five very different email options for one contact. Re-roll one you don't like, press "More like this" on one you do,
// or "Use this one" to save it as the email draft (it stays editable). Nothing is saved until you use one.
export function EmailOptions({ contactId, companyId, locked }: { contactId: string; companyId: string; locked: boolean }) {
  const router = useRouter();
  const [options, setOptions] = useState<Shown[]>([]);
  const [like, setLike] = useState<{ subject: string; body: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null); // "all" while writing a set, otherwise the id of the option being re-rolled or saved
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  if (locked) return <p className="muted">This contact&apos;s email draft was edited or sent. Delete it to generate new options.</p>;

  async function generate(likeRef: { subject: string; body: string } | null, keep?: Shown) {
    setBusy("all"); setError(null); setMessage(null);
    const result = await generateEmailOptions({ contact_id: contactId, company_id: companyId, count: 5, like: likeRef ?? undefined, avoid: likeRef ? [] : options.map(writing) });
    setBusy(null);
    if (result.error || !result.options) { setError(result.error ?? "Could not write the emails."); return; }
    setLike(likeRef);
    setOptions(keep ? [{ ...keep, original: true }, ...result.options] : result.options);
    setMessage(result.notice ?? null);
  }

  async function reroll(option: Shown) {
    setBusy(option.id); setError(null); setMessage(null);
    const result = await rerollEmailOption({ contact_id: contactId, company_id: companyId, shown_style_ids: options.map(o => o.style), avoid: options.map(writing), like: like ?? undefined });
    setBusy(null);
    if (result.error || !result.option) { setError(result.error ?? "Could not write another email."); return; }
    const replacement = result.option;
    setOptions(list => list.map(o => (o.id === option.id ? replacement : o)));
  }

  async function choose(option: Shown) {
    setBusy(option.id); setError(null); setMessage(null);
    const result = await chooseEmailOption({ contact_id: contactId, company_id: companyId, style: option.style, subject: option.subject, body: option.body });
    setBusy(null);
    if (result.error) { setError(result.error); return; }
    setOptions([]); setLike(null);
    setMessage("Saved as the email draft above. You can still edit it.");
    router.refresh();
  }

  const writingSet = busy === "all";
  return <div className="options">
    <div className="form-buttons">
      <button className={options.length ? "button secondary" : "button"} disabled={!!busy} onClick={() => generate(null)}>
        {writingSet && !like ? "Writing…" : options.length ? "Generate 5 new options" : "Generate email options"}
      </button>
      {like && <button className="button secondary" disabled={!!busy} onClick={() => generate(null)}>Back to fresh ideas</button>}
    </div>
    {writingSet && <p role="status" className="muted">Writing five different emails. This takes around ten seconds.</p>}
    {!writingSet && message && <p role="status" className="muted">{message}</p>}
    {error && <p role="alert" className="error-text">{error}</p>}
    {options.length > 0 && <>
      {like && <p className="muted">Showing emails similar to your pick. Re-roll keeps them close to it.</p>}
      <div className="option-list">
        {options.map(option => <article key={option.id} className="option" aria-busy={busy === option.id}>
          <div className="option-head"><span className="chip neutral">{option.original ? "Your pick" : option.styleLabel}</span></div>
          <p className="option-subject">{option.subject}</p>
          <p className="option-email">{option.email}</p>
          <div className="form-buttons">
            <button className="button" disabled={!!busy} onClick={() => choose(option)}>Use this one</button>
            {!option.original && <button className="button secondary" disabled={!!busy} onClick={() => reroll(option)}>{busy === option.id ? "Re-rolling…" : "Re-roll"}</button>}
            <button className="button secondary" disabled={!!busy} onClick={() => generate(writing(option), option)}>More like this</button>
          </div>
        </article>)}
      </div>
    </>}
  </div>;
}
