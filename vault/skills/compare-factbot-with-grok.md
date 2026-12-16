---
title: "Compare Factbot with Grok"
description: "When replaying Grok cases or judging a new Factbot prompt against Grok"
date: 2026-12-15
last-used: 2026-12-16
n-times-used: 1
type: skill
human-initiated: true
tags: [factbot, grok, evaluation]
---
# Compare Factbot with Grok

## When to use

Use the saved exchanges to check how Factbot handles a question. Use fresh exchanges to measure answer quality. The [[cold-reference/factbot-vs-grok-2026-12-15|December 2026 benchmark]] illustrates why this distinction matters.

## Steps

1. **Check the replay offline.** From the repository root with Node.js 24 or later, run the suite or just the corpus test.

   ```sh
   node --test --test-concurrency=1
   node --test --test-name-pattern='Grok corpus' test.mjs
   ```

   [The test](../../test.mjs) sets the clock to each question’s UTC timestamp and adds the Grok answer one millisecond later to a simulated thread. It checks that the request carries the question, timestamp and earlier context only. A mock provider returns the stored Factbot reply or simulates a timeout for a null reply. The test checks the outgoing text, including mention handling. A pass establishes neither factual accuracy nor how a changed prompt will answer.

2. **Reserve fresh questions before tuning.** Collect public questions with their original Grok replies, timestamps, quoted material and preceding thread. Check that the reply answers that question. Keep all questions with the same thread root in one split. Exclude threads used to choose the prompt. Freeze the candidate, eligibility rules and scoring procedure before opening the evaluation set.

3. **Generate one answer per question under the same conditions.** Record the model, exact prompt, tool settings, reasoning budget and timeout policy. Supply the question timestamp as the evidence cutoff. Keep later replies and both saved answers out of the model input. Store failures alongside successes.

4. **Judge blind.** Shuffle answer positions independently per question and hide identities. Give judges the question, timestamp and prior context. Rank factual accuracy and evidence first, then relevance and clarity. Allow ties and score a timeout against a completed answer as a loss. Record major errors and use of later information separately. Check disputed claims against primary sources available by the cutoff before revealing identities.

5. **Report the full comparison.** Count wins, ties and losses from Factbot’s perspective. Give the number of questions and distinct threads, failure counts, major errors and hindsight flags by model. Report exclusions separately from the original scores. Keep results from reused questions explicitly exploratory.

## Tips

The [100 saved exchanges](../../fixtures/grok.json) contain historical answers from both systems. Either answer can be wrong. To investigate a hindsight flag, check when the source became available as well as when the event occurred. A later source can describe an earlier event.
