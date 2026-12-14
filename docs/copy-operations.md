# Copy operations

The dashboard and repository scripts use editable plain-text outreach prompts.
Edit the file that matches the generation flow:

| File | Used for |
| --- | --- |
| [draft.txt](../src/domain/outreach/prompts/draft.txt) | Shared context, factual rules, and JSON format for the combined email and LinkedIn generator. |
| [email.txt](../src/domain/outreach/prompts/email.txt) | Email word limits and sender sign-off for that combined generator. |
| [linkedin.txt](../src/domain/outreach/prompts/linkedin.txt) | LinkedIn character limit and format for that combined generator. |
| [hook-email.txt](../src/domain/outreach/prompts/hook-email.txt) | Email options and rerolls, including voice, a specific sourced fact, and the closing question. The app supplies the greeting and sign-off. |

Keep the `{{placeholder}}` names and expected JSON fields intact. The app fills
placeholders with stored account facts, sender settings, and the selected angle.
The generators validate the returned text in code, so coordinate any format or
length changes with those validators.

After editing, run this check from the repository root. It uses fixtures and
mocked model responses.

```bash
node --test tests/outreach-draft.test.mjs tests/hook-draft.test.mjs tests/email-options.test.mjs
```

Commit and redeploy to update the hosted dashboard's prompt files.
