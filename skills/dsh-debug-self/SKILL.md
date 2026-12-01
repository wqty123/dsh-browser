---
name: dsh-debug-self
description: Use when a browser or DSH behaviour has failed more than once, or when the obvious explanation is environmental (needs a restart, a cache, a stale build). Turns a repeated failure into one measurable check so the same cause is not re-guessed, and records the check next to the work.
---

# Debugging without re-guessing

A repeated failure is not a new situation. It is the same one arriving again, and the second arrival
means the first explanation was never actually checked.

## The loop

1. **Write down what was observed, not what was concluded.** A tool returned `{title: "", elements: []}`;
   a file contains `surface: "builtin"`; a log line printed `surface=panel`. Inferences ("needs a
   restart", "the cache is stale") are hypotheses and belong in the next step, not this one.
2. **Move one variable per trial.** If two things changed between a working and a broken run, the result
   distinguishes nothing. Change one, re-run, note the outcome.
3. **Prefer a value the system prints over a value you compute.** A field in a response, a log line at
   registration, a file's own contents — these are facts. Reconstructing the same fact from behaviour
   ("it must be X because it did not do Y") is how the same wrong guess survives a whole session.
4. **Turn the conclusion into a check.** Something a later run can evaluate in one call: a field to read,
   a path to stat, a line to grep. If it cannot be written as a check, it is not a conclusion yet.
5. **Run the check first, every time after that.** Before touching code again, evaluate the check. That
   is what stops the loop.

## Signs the loop is happening

- The same wording appears in two rounds of notes ("this needs a restart").
- A change was made and its effect was never isolated from another change.
- Behaviour is explained by the environment while a fact that would settle it is one call away.
- The same file is edited repeatedly without any observation in between.

## What to record when closing one

Next to the fix, in the repo rather than in chat: the observed fact, the check, and the one-line rule it
implies. A note that cannot be re-evaluated by the next reader is a story, not a finding.
## Checks must happen before the action

Reporting an error afterward is not prevention: the call already happened, the cost was already paid, and the user only sees that the same mistake happened again.

Every retained lesson must therefore end as **one decision before the action**, not a message after it:

1. Write the mistake as a precondition: “when X holds, action A must not execute”.
2. Put that decision at the **earliest point that can stop A** — in code when possible (refuse before initiation), otherwise in the pre-call checklist.
3. A warning that exists only after the fact is not complete. Acceptance means: **the violating call was never sent**.
4. Incorrect (insufficient): the proxy returns 403 with an explanation. Correct: the proxy refuses before receiving the request, or the tool disallows the call before initiating it.

Example: the sidebar (same-origin proxy) cannot carry loopback addresses, because that would make the proxy fetch the server hosting it.
Insufficient — initiate first, then have the proxy return “cannot reach 127.0.0.1”;
correct — when the `panel` surface sees a loopback target, refuse before `open` is initiated and state that the `builtin` surface should be used instead.
