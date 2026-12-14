# Scoring guide

Mando scores companies out of 100 for outreach readiness. Use the latest
assessment, its evidence and its assessment date together. Each category that
earns points must have a source link and a short reason. The score records
the rubric version used when it was saved.

| Category | Points | What to look for |
| --- | ---: | --- |
| Functional Authority | 25 | A sourced, current HRIS or IT leader. The pipeline can award bonuses for documented Workday ownership and sourced employer size of at least 3,000 employees. |
| Reachability & Conviction | 25 | A named contact with a sourced route such as a work email, direct phone or confirmed LinkedIn. A willing introduction or documented initiative can add points. |
| Customer Budget | 20 | Financial capacity and the strongest technology investment signal. Treat that signal as an indicator of potential budget. |
| Workday Release Alignment | 15 | Evidence that the company runs Workday and, for higher automated points, documented preparation for a confirmed release. |
| Timing Trigger | 15 | The strongest applicable event, such as an upcoming go-live, a recent rollout or Workday hiring. Automated triggers do not stack. |

The [shared rubric](../src/domain/scoring/rubric.ts) defines weights and thresholds.
The [pipeline scoring policy](../src/domain/ingestion/pipeline-score.ts) defines
how automatically collected evidence earns points.

## Tiers and missing evidence

| Score | Tier when evidence requirements are met |
| --- | --- |
| 70–100 | Qualified |
| 55 to under 70 | Maybe |
| Under 55 | Disqualified |

Both Authority and Reachability need resolved evidence with a source and
reason. An account with zero points across Authority, Reachability, and Budget
cannot qualify on Release and Timing alone. The dashboard displays
**Not Enough Evidence** for a Disqualified assessment with unresolved evidence.
A company without an assessment appears as **Unscored**. For example, a total
of 73 with unresolved Reachability should be treated as provisional. Check the
category reason before using the score for outreach.
See the [tier rules](../src/domain/scoring/tier-rules.ts) and
[display rules](../src/domain/scoring/display.ts).

## Release Alignment

The pipeline measures calendar days in America/Chicago to the next production
Workday release. It estimates unpublished dates using the second Saturday of
March and third Saturday of September.

| Situation | Automated points |
| --- | ---: |
| Current Workday deployment unconfirmed | 0 |
| Current deployment confirmed | 8 |
| Confirmed release in 42–84 days with documented preparation | 15 |
| Confirmed release in 85–126 days with documented preparation | 10 |

An estimated date or missing preparation keeps a confirmed deployment at 8.
For example, a company preparing for a confirmed release 60 days away gets
15 points. The same company gets 8 while the date remains estimated.
When Workday publishes a date, update the confirmed entries in the
[release calendar](../src/domain/scoring/releases.ts).

The calendar helper used by the evidence assessment has its own date bands.
For a company with verified deployment, that assessment uses 3 points for
0–13 days away, 9 for 14–41, 15 for 42–84, 10 for 85–126, and 5 beyond
126 days. Check the rubric version and saved evidence when comparing an
evidence assessment with an automated pipeline score.
See the [evidence assessment](../src/domain/scoring/evidence-assessment.ts).

## When to refresh a score

- The pipeline treats an assessment as due once it is 14 days old. On a scoring
  pass it can save a fresh assessment sooner if the outcome changes. A due
  assessment can be saved again even if its score is unchanged.
- A 14-day-old score remains in history. Refresh depends on another scoring
  pass and may be deferred if a financial source is unavailable and the
  incomplete lookup would reduce the saved Budget score.
- Hiring, release planning, known-customer, budget, and event signals have a
  separate freshness window based on when they were last seen. It defaults
  to 14 days and is configured by `signal_fresh_days`. Go-live evidence is
  scored against the event date instead.

See the [scoring stage](../src/pipeline/stages.ts) and
[signal freshness settings](../src/domain/ingestion/settings.ts).
