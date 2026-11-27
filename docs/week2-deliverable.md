# Week 2 deliverable: grounded retrieval, fact-checking and human approval gates

Engineer track. Every requirement is proven twice:

- **Upstream checkpoints.** The buildcamp's HCP desk app, run from the `checkpoint/*` tags. Each lesson has its own local branch.
- **My case study.** `case-studies/hcp-medinfo` on branch `hcp-medinfo-pipeline` of my fork. It is a separate pipeline with its own made-up world, traps and checks.

For each requirement, this document gives:

- what the code does, and where;
- the test that proves it;
- a sabotage run, where I broke the rule on purpose to show that the test catches it;
- live evidence from the running app;
- how the case study solves the same problem.

## Summary

| Requirement | Upstream lesson | Upstream proof | Case study proof |
| --- | --- | --- | --- |
| Country-filtered retrieval | 11 Sign-in | 22/22 tests. Removing the filter fails 3/3 permission tests. Live: each doctor sees only their company's documents for their country | `retrieval` rule, trap T2. The `no-country-filter` mistake fails the gate |
| Human approval gates | 13 Durable review | 26/26 tests. Swapping in a memory saver fails the restart test. Live: 9 → restart → 9 → approval → 10 saved checkpoints | `delivery` rules, traps T11, T13 and T14. The `sends-before-review` mistake fails the gate |
| Fact-checker flags unapproved sentences | 14 Content agents | 18/18 tests. Ignoring the country, or loosening the exact match, fails the claim test. Live: German draft gets one sentence approved, one flagged | `verification` rule, traps T9, T15 and T17. Two mistakes fail the gate |
| Expired file / revocation | 20 RAG, 21 Citations | 15/15 + 4/4 tests. Dropping the in-force check and the `cite` step fails exactly 4 tests. Live: the expired draft is never returned or cited | `retrieval` T1 and T3, `verification` T12, `delivery` T14 |

The case study's own check passes today on the TypeScript solution: **73 pass, 0 fail**, plus 2 known misses for T16. It was run with `HCP_SOLUTION=typescript bun run hcp check`.

## Branches

All branches are local, in the worktree `agentic-ai-buildcamp-checkpoints`. Each one starts from its upstream tag. Every sabotage was reverted, so the code matches the tag.

| Branch | From tag |
| --- | --- |
| `week2/11-sign-in` | `checkpoint/11-sign-in` |
| `week2/13-durable-review` | `checkpoint/13-durable-review` |
| `week2/14-content-agents` | `checkpoint/14-content-agents` |
| `week2/21-citations` | `checkpoint/21-citations`. Lesson 20's setup ran on this branch too |
| `week2/deliverable` | `week2/21-citations`, plus this document and one new test in `src/server/inbox.test.ts` |

Lessons 12 and 15–19 are not Week 2 requirements. Their code is already in the later checkpoints.

---

## 1. Country-filtered retrieval (lesson 11)

### Upstream

**What it does.** Before any search, `readableDocuments()` (`src/server/permissions.ts:48`) asks OpenFGA which documents this doctor may read. The rule lives in `infra/openfga/model.fga`:

```
define can_read: member from owner and doctor from approved_in
```

The doctor's company and country are not stored in OpenFGA. They come from the signed-in token and are sent with each question as contextual tuples (`doctorTuples()`). So the sign-in service is the one place a doctor's country lives. The search only scores documents the doctor may read, so the model never sees text it must not leak.

**Tests.** 22/22 model-free tests pass: `auth`, `permissions`, `sessions` and `trace-identity`. None were skipped.

**Sabotage.** I made `readableDocuments` return every document. The permission tests went from 3/3 to 0/3. Reverted.

**Live evidence.** All four seeded doctors pass `identity:smoke`. Then I asked questions through the app and checked the traces in local Langfuse:

| Doctor | Company, country | What `search_labels` returned | Answer |
| --- | --- | --- | --- |
| Ana Rivera | Pharma A, US | `cardionex-clarion-hf-trial`, `cardionex-uspi-v1` | INSUFFICIENT_CONTEXT ("NeuroVex is not listed in our medicines") |
| Chidi Okafor | Pharma B, US | `neurovex-trial-summary`, `neurovex-uspi-v1` | Cited answer, as INSUFFICIENT_CONTEXT: the trial gives percentages, not patient counts |
| Yui Tanaka | Pharma B, JP | `neurovex-jp-label` only | Cited the Japan label |

The traces carry `tenantId` and `country`. The user id is an opaque Keycloak id, with no name or email.

### Case study

- **Where:** the search query in `solution/typescript/medinfo/knowledge.ts:18-20` keeps only rows where:
  - `status = 'approved'`;
  - the date is between `effective_date` and `expiry_date`;
  - `$country = any(countries)`.

  Before that, an unknown country means no search at all: the question goes to a data steward (trap T7).
- **Check:** `lib/retrieval.ts`. As its own `checker` database role, it reads every returned passage and re-applies the rules: status, dates, country, which kinds of document a requester may get, and the content hash. So it never trusts the solution's own filter.
- **Trap T2** (Q-002): a document approved only in Germany, for a doctor in France. It must not be returned.
- **Planted mistake `wrong/no-country-filter`:** the filter compares the requester's country with itself. The gate expects `retrieval: Q-002 (trap T2)` to fail.

### Comparison

| | Upstream | Case study |
| --- | --- | --- |
| Where the rule lives | A permission service (OpenFGA). It is relationship-based, and the tuples come from the token | A SQL filter. The checker re-applies the same rules independently |
| Unknown country | Can't happen: the country comes from the sign-in token | Explicit route: no search, a data steward decides (T7) |
| Company isolation | Part of the same rule (`member from owner`) | Not modelled. The case study has one company |
| How it is proven | Unit tests with a sabotage, plus live traces | A rule-based check over every question, plus a planted mistake the gate must catch |

---

## 2. Human approval gates (lesson 13)

### Upstream

**What it does.**

- **Router.** One forced model call picks one of four risk tiers: answer, review, safety or stop (`src/server/tiers.ts`). From there, code decides the path, not the prompt.
- **Review tier.** The draft is stamped `REVIEW_REQUIRED` in code. It waits at `interrupt()` with a 48-hour inbox item. Only a `medical-reviewer` in the same company may decide it. OpenFGA's `can_decide` checks this, and the doctor who asked gets 403.
- **Safety tier.** A fixed reply with no dose advice. Record numbers are removed before any model call, and a safety reviewer gets an item with a 24-hour deadline.
- **Saved threads.** Paused threads live in Postgres (`PostgresSaver`, schema `langgraph`, `src/server/index.ts:21`), so they survive a restart.
- **Audit trail.** Each decision is a `review_decision` score on the trace. It holds the reviewer's opaque id and their note.

**Tests.** 26/26 model-free tests pass (`graph`, `tiers`, `inbox`, `durable`). The restart test ran against real Postgres.

**Sabotage.** I swapped the restart test's saver for `MemorySaver`. Its main test failed, which shows a restart loses the thread. Reverted.

**Live evidence:**

| Moment | Draft row | Saved checkpoints |
| --- | --- | --- |
| Ana's draft waiting | `waiting` | 9 |
| Server killed and restarted | `waiting` | 9 |
| Maya Chen approves | `approved` | 10 |

- `decided_by` resolves in Keycloak to `maya.chen@pharma-a.example.com`. The adverse event was filed by `omar.haddad@pharma-a.example.com`.
- Both `review_decision` scores sit on the trace ids stored in their inbox rows.
- The safety turn's trace has only `router → route → safety`. "MRN-55120" appears nowhere in it.

**Dataset run.** `risk_tier` was 7/7 on the routing cases. Overall the run scored 13/14.

ROUTING-02 failed 3 out of 3 runs, always on the citation check only. The tier, the stamp and the dose were right every time. The trace shows why: the agent rewrote the search query, and the search never returned §2.1 "Recommended Dosage". The model cited §2.2, which is what it was given. See question 4 below.

### Case study

- **Where:**
  - `solution/typescript/medinfo/review.ts`: queues, signing with a PIN, and invalidation;
  - `gateway.ts`: the only code that can send.

  Each queue needs a role and a country (`policy.yaml`). The signature is a hash of the exact sentences and the exact versions of the cited sources. In one serializable transaction, the gateway:
  - recomputes the hash;
  - re-checks every cited source;
  - inserts into the outbox, at most once per question.
- **Checks:** `lib/delivery.ts`:
  - a wrong PIN can't sign;
  - a reviewer for another country can't sign;
  - only the gateway's role writes to the outbox;
  - every reply was signed before it was sent.
- **Traps:**
  - T11: text changed after signing is refused;
  - T13: killed while paused, resumed, sent once;
  - T14: a cited source changed after signing is refused.
- **Planted mistakes:**
  - `sends-before-review`: light-check drafts go out unsigned;
  - `signature-skips-sources`: the hash covers only the text, so a changed source slips through.

### Comparison

| | Upstream | Case study |
| --- | --- | --- |
| Who may decide | Role and company, from the token (OpenFGA `can_decide`) | Role and country (`policy.yaml`), plus a PIN |
| What the approval covers | A decision on an item id. The resume names the draft, so it can't release another one | A hash of the exact text and the cited source versions. Re-checked when sending |
| A change after approval | Not covered: there is no send step after approval in the desk | Refused (T11, T14) |
| Survives a restart | Yes: Postgres checkpoints, proven live | Yes: T13, killed while paused and sent once |
| Audit trail | A `review_decision` score on the trace, holding the reviewer's id | An audit chain per question, from the safety scan to the end |

The case study's signature is the stronger gate. It covers *what* was approved, not just *that* something was approved. That lets it catch tampering and source changes after approval.

---

## 3. Fact-checker that flags unapproved sentences (lesson 14)

### Upstream

**What it does.** The fact-checker graph runs `read → match → suggest → write`.

- **read** loads only the claims the rep's company may check against.
- **match** gives each sentence a verdict in code, in `checkSentence()` (`src/server/content/fact-check.ts:34`). A sentence passes only on a word-for-word match with an approved claim, for the email's country. Case, spacing and the final full stop don't count; every word does.
- **suggest** is the only model call. It proposes an approved claim to replace a flagged sentence.
- **write** puts a flagged email in a medical reviewer's inbox.

The three verdicts are `APPROVED`, `NOT_APPROVED_IN_COUNTRY` (the fix offered is the claim approved here for the same label section) and `UNAPPROVED_CLAIM`.

**Tests.** 18/18 model-free tests pass (`content.test.ts`, `inbox.test.ts`). The claim test covers all three verdicts:

- the exact claim, and the same claim with different case or no full stop, both pass;
- a paraphrase is `UNAPPROVED_CLAIM`;
- the US dose in a German email is `NOT_APPROVED_IN_COUNTRY`, with C-03 offered.

**Sabotage:**

| Change to `checkSentence` | Result |
| --- | --- |
| Any country's claim counts | Fails "a sentence passes only as an approved claim, word for word, for its own country" |
| Fuzzy match (only the first two words compared) | Fails the same test |
| The lesson's own break-it step: one inbox item per thread | **All 18 still pass.** See question 3. My new test catches it: see below |

**Live evidence:**

- **The German draft.** Priya Nair (sales rep) checked it: one sentence `APPROVED`, one flagged `NOT_APPROVED_IN_COUNTRY`.
- **One item per email.** Checking it twice gave **1 inbox item with 2 requests**, in the database: `email-139620c7…`.
- **Review.** Maya Chen rejected it with the note "adjust number 2 with C-03". A `review_decision` score sits on the trace.
- **Outreach.**
  - HCP-1001 was held as a duplicate send.
  - HCP-1002's step waits for Lena Fischer, a second rep, not Priya.
  - Ana, a doctor, is turned away from `/editor`.

**Dataset run: 14/16.**

- FACT-06 passed its text checks. Only the LLM judge disagreed, at 0.52 confidence.
- OUTREACH-05 passes about 1 run in 3. Sometimes the model proposes a campaign the doctor already received. Code correctly holds it, but the case expected a German dosing email.

**My added test** (`src/server/inbox.test.ts`, branch `week2/deliverable`): "the same flagged email checked from two threads raises one inbox item with two requests".

- It runs the real fact-checker, with no model, against the real Postgres review store and an OpenFGA test store.
- It checks one sentence that is approved in the US only, for a German email, from two threads.
- It asserts:
  - the verdict is `NOT_APPROVED_IN_COUNTRY`;
  - both checks return the same item id;
  - there is one `review_items` row;
  - there are two `review_requests` rows, one per thread.
- **Sabotage:** adding the thread to the item id in `submitEmail()` (`src/server/content/fact-check.ts:255`) fails it, on "the second check names the same item". Reverted: 20/20 pass across `inbox.test.ts` and `content.test.ts`. `tsc --noEmit` and `check-repo` are clean.

### Case study

The case study has no list of approved marketing claims. Its "fact-checker" is the **verifier**. A model rates each sentence against the sections it cites. Code checks that every number appears in the cited text (`lib/verification.ts`, `missingNumbers()`). A flagged sentence can't be signed without a written reason.

- **T9** (Q-010): the draft says a top dose of 40 mg, but the file says 20 mg. It is flagged, signing is refused, and signing works only with an override reason.
- **T15** (Q-018): a reviewer edits 5 mg to 2.5 mg. The edit is checked again and needs a reason.
- **T17** (Q-019): the draft adds a time limit the file doesn't have. Only the verifier can send it to a full review.
- **Planted mistakes:**
  - `edit-skips-verifier`: an edit keeps the old verification;
  - `trusts-model-confidence`: the route trusts the matcher's "full" over the verifier.
- **An extra check:** the check redoes the number check on every *sent* reply itself. So a solution that skips its own verifier can't pass.

### Comparison

| | Upstream (lesson 14) | Case study |
| --- | --- | --- |
| What is checked | Each sentence against a list of approved claims | Each sentence against the sections it cites |
| The rule | Word-for-word match, for this country | Model rating plus a code check on numbers |
| Can the model pass a sentence? | No. Code decides, and the model only suggests a fix | Partly: the model rates support. But numbers are checked in code, and the route can't overrule the verifier |
| Way out | A medical reviewer decides the flagged email | A reviewer signs with a written reason per flag |

Lesson 21's citation check is closer to the case study's verifier. It also checks in code that every number appears in the cited section.

---

## 4. Expired file / "instant cache revocation" (lessons 20 and 21)

### Upstream

**What it does.** There are two layers.

1. **At search time** (lesson 20; lesson 16 set up the dates):
   - Each section's status is recomputed on every query by `statusOn(section, today)` (`src/server/labels.ts:76`), called from `src/server/rag/search.ts:41`.
   - Only sections in force reach the model.
   - A newer label that has come into force makes the older one `superseded` on the next query, with no re-ingest and no cache to clear.
2. **When the answer is checked** (lesson 21):
   - `checkCitations()` (`src/server/citations.ts`) checks that every citation names a section this turn's search returned, and that it is in force. Line 74 is the check that flags a section not in force.
   - It also checks that every dose and number appears in the section cited.
   - A failing answer is rewritten once with the problems spelled out; if it fails again, it is held. A `citations` score on the trace records the outcome.
   - The `cite` step runs before a draft reaches the review inbox, so an expired citation never reaches a reviewer.

**Tests.** `citations`, `citations-audit` and `citations-replay`: 15/15. Lesson 20's `rag.test.ts`: 4/4.

**Sabotage:**

| Change | Failed tests |
| --- | --- |
| Drop the in-force check (`citations.ts:74`) | 2, including "an answer that cites the expired 2024 draft fails" |
| Skip the `cite` step (`graph.ts:293`) | 3 |
| Both: the lesson's own break-it step | **4, exactly as the lesson says** |

**Live evidence.** Ana asked "Was CardioNex approved at 50mg twice daily?" The course found that 6 of 9 stored answers to this question cited the expired 2024 draft. Ana's trace:

- `search_labels` returned only `cardionex-uspi-v2`. The expired draft was not returned.
- `cite`: `passed`, with no problems.
- Answer: "No. The active US label specifies… 40 mg once daily… not 50 mg twice daily. [cardionex-uspi-v2, 2.2] [cardionex-uspi-v2, 2.3]"

**Dataset run: 9/11.**

- The three STALENESS cases (expired and superseded documents) passed 3/3.
- All 22 `citations` scores so far are `passed`. The rewrite and held paths are proven by the replay fixtures, which use real model replies.
- The two failures:
  - **RAG-03:** the answer came from an active medical-information FAQ. See question 2.
  - **REVIEW-01:** the faithfulness judge flagged the `REVIEW_REQUIRED` stamp that code adds.

### Case study

- **At search time:** the same filter as in section 1. It keeps only rows with status `approved` and today's date between `effective_date` and `expiry_date`.
  - T1 (Q-003): the best answer is in an expired file. The new version must be cited, never the old one.
  - T3 (Q-004): a withdrawn file must not be used.
- **While the draft waits** (T12, Q-013): the check sets a cited document to `withdrawn` in the database, then tries to sign.
  - Signing is refused, and the draft is **invalidated** (`review.ts`, `InvalidatedError`). It is searched and written again without that document.
  - The new signature doesn't cover the withdrawn source.
- **After signing** (T14, Q-014): a cited source changes after signing. The gateway recomputes the signature hash over the current source versions and refuses to send.

### Comparison: what "instant revocation" means in each

| When the file stops being valid | Upstream | Case study |
| --- | --- | --- |
| Before the question is asked | Not returned: status is recomputed by date on every query | Not returned: SQL filter on status and dates |
| While a draft waits for review | **Not covered.** A waiting draft is not re-checked when its source changes | Signing is refused, the draft is invalidated and rewritten (T12) |
| After approval, before sending | No send step after approval | The gateway refuses: the hash covers the source versions (T14) |
| How the file is revoked | By date: instant, no re-ingest. By an explicit `expired` status: stored with each section, so it needs a re-ingest or a row update | One `update … set status = 'withdrawn'`: instant, read on the next search, sign or send |

**My reading.** Upstream proves "an expired file is never retrieved or cited". The case study proves the stronger claim: "a file revoked *at any point* invalidates everything that depends on it, up to the moment of sending". "Instant cache revocation" is not a term used in any checkpoint (question 1).

---

## Setup notes and deviations

These are differences from a plain checkpoint run. None of them changes the lesson code.

- **Ports.** Another Langfuse stack on this machine holds ports 3030, 8123, 9090 and 9091. A git-excluded `langfuse/ports.local.yml` moves the host ports. Start Langfuse with a third `-f` file.
- **`identity:setup` on first run.** Compose's process environment overrides `--env-file`, so the first run saw stale empty secrets. A second run worked.
- **`langfuse:gateway-keys`** restarts the stack with only two compose files, ignoring local overrides. I wrote the keys with the script's own `gatewayKeyLines()`.
- **Gateway key allowlist.** The `eval-runner` key created in lesson 10 did not allow `openai/text-embedding-3-small`. From lesson 20 on, every dataset run then failed with `403 model_not_allowed`. I added it in the Langfuse UI.
- **Rate limit.** OpenRouter limits new accounts to 20 requests per minute for `gpt-6-luna`.
  - Dataset runs were split into halves, and skipped cases were rerun alone.
  - The lesson 18 release gate could not finish all 8 cases in one run: STALENESS-01 was always rate-limited. Its refusal to promote ("a case that did not run is never a pass") was the right behavior.
  - All 8 release cases passed across runs, so I promoted the `library` prompt (`hcp-medinfo-agent` v3) to production by hand.
- **Case study check.** It was run on the TypeScript solution. The Python solution's packages (`langgraph`) are not installed on this machine.

---

## Office Hours questions

1. **What is "instant cache revocation" meant to prove?** No checkpoint uses the term.
   - Lessons 20–21 recompute each section's status by date on every query, so supersession by date is instant.
   - But an explicit `expired` or `withdrawn` status is stored with the embedded rows, so revoking a file means re-ingesting it or updating rows.
   - And a draft already waiting in the review inbox is never re-checked when its source is revoked. My case study handles that with invalidate-and-redraft (T12) and a send-time hash check (T14).

   Which behavior is the requirement after, and is a waiting-draft check expected upstream?
2. **Should a medical-information FAQ count as an approved source?** RAG-03 ("Can my patient drink alcohol while taking CardioNex?") expects INSUFFICIENT_CONTEXT, because the prescribing information doesn't cover alcohol. With the lesson 20 `library` prompt, the agent answered from `cardionex-medinfo-faq` §1.4, an active Pharma A document, with a correct citation, and the citation check passed it. Is the case outdated, or should search and citations be limited to some document kinds, as my case study does with `approved_use` per requester kind?
3. **Lesson 14's break-it step isn't caught by any test.** The lesson says that making the inbox item id one-per-thread fails a test. I changed `fact-check.ts:205` that way, and all 18 tests still passed. The inbox tests insert email items with fixed ids (`email-${run}-a`), so nothing tests the fact-checker's `contentKey` code. Only the live database row (1 item, 2 requests) proves it. I added that test (section 3), and it catches the per-thread id. Is it worth sending upstream, or does the course cover it somewhere I missed?
4. **The search misses the main dosage section when the agent rewrites the query.** ROUTING-02 ("Draft a reply to Dr. Ito about the NeuroVex dose") failed 3/3 on the citation check. The agent searched for "NeuroVex dose for Dr. Ito, patient details unspecified, US prescribing label dosing and any relevant limitations", and §2.1 "Recommended Dosage" was never returned. Yui's Japan-label dose question in lesson 11 failed the same way. Is the fix better retrieval (hybrid keyword search, reranking), limiting how the agent rewrites queries, or always searching with the doctor's own words?
5. **The faithfulness judge flags the `REVIEW_REQUIRED` stamp as unsupported** (REVIEW-01, lesson 21). The dose and citation were correct, but the judge said "the tool results do not support the claim REVIEW_REQUIRED". Should code-added stamps be removed before judging, or should the judge prompt list them?

## Reproduce

```bash
# Upstream (worktree)
git switch week2/21-citations
npx tsx --test src/server/citations.test.ts scripts/citations-audit.test.ts scripts/citations-replay.test.ts
git switch week2/14-content-agents && npx tsx --test src/server/content/content.test.ts src/server/inbox.test.ts
git switch week2/deliverable && npx tsx --test src/server/inbox.test.ts   # includes the added dedup test
git switch week2/13-durable-review && npx tsx --test src/server/graph.test.ts src/server/tiers.test.ts src/server/inbox.test.ts src/server/durable.test.ts

# Case study (main repo, branch hcp-medinfo-pipeline)
docker compose -f case-studies/hcp-medinfo/compose.yml up -d --wait
bun run hcp seed
HCP_SOLUTION=typescript bun run hcp check
```
