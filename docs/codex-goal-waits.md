# Codex goal waits

## Verified boundary

The Codex collaboration tool exposed on 2026-12-27 is
`collaboration.wait_agent({ timeout_ms?: number })`. Its default is 30,000 ms,
minimum 10,000 ms and maximum 3,600,000 ms. It returns a mailbox-update,
steering or timeout summary, rather than message content. Any agent mailbox
update, including queued progress and final-status notifications, or new user
input can end the wait. There is no event predicate, progress-only exclusion,
cursor or acknowledgement argument. This is a runtime observation, not a
version admission rule; recheck the exposed schema after a runtime change.

Mobile does not implement that tool. Codex owns the same-turn mailbox wait
and model continuation. `CodexSessionRuntime` observes app-server notifications;
`decodeAgentActivityFacts` identifies commentary as progress and collaboration
status as activity. Composition publishes those facts and normalized messages
to Mobile's activity and durable event journal. These observations happen
outside the owning mailbox boundary. Dropping them cannot prevent a Codex wake
and would discard visible progress or audit evidence. Text, unknown and mixed
messages do not establish that an event is safe to suppress.

## Safe existing behavior

Only a matching plan with `driver: codexGoal` and `goalStatus: active` uses
the goal supplement. While its verified writer works and no decision is due,
the supervisor uses a long same-turn `wait_agent`. After progress or timeout it
checks for actionable changes and resumes waiting. Neither event requires an
unstable diff inspection, writer nudge, new writer or Autopilot activation.
User steering, failure, attention, test requests, completion and unknown/mixed
events remain actionable. Stable handoffs and checkpoints retain their existing
ownership. Paused, blocked, conflicting or unavailable goals grant no automatic
continuation; Manual Off stays off.

Compact health with `sinceRevision` omits progress text and observation clocks,
while retaining changed control, interaction, activity and result state. A
completion before a read is visible in the first snapshot; after a baseline it
is visible in a delta. Cache loss returns a full reset snapshot. Reads do not
consume completion or unread host results. This is observation conformance,
not evidence that the upstream mailbox filters events or guarantees reconnect
delivery.

Autopilot wait leases and host-run waits are separate contracts. A host wait is
bound to an exact run ID; neither mechanism filters a same-turn Codex wait.
Never enable another scheduler as a fallback for a paused or unavailable goal.

## Upstream dependency and qualification

Runtime coalescing requires an owning Codex mailbox capability that positively
identifies routine progress while preserving ordered audit/UI delivery and
immediate user input, unknown/mixed events, failures and stable completion.
It also needs a retained cursor or equivalent atomic registration/replay
guarantee across reconnect, with duplicate-safe delivery. That capability is
absent from the exposed timeout-only schema. Mobile therefore retains the
existing behavior and does not add a polling loop or guessed classifier.

`supervision-snapshot.test.ts` exercises a working writer, repeated progress,
timeout-equivalent unchanged reads, interaction, failure, completion around
reads/cache loss, paused/conflicting goals and Manual Off. Composition contracts
exercise event retention and goal controls. These tests establish Mobile's
fallback contract. Actual model wake counts, upstream wait-registration races
and reconnect delivery require a controlled live Codex trial; UI events,
snapshot reads and synthetic replays are not model invocations. No reduction
in model wakes is established by these tests.

`goal-wait-fallback.test.ts` consumes a local, digest-pinned transcript from
Agents L3's accepted sender replay. Its sender settings, source sequence and
sender implementation digest stay fixed across four alternating pairs. Both
arms keep the timeout-only boundary: each retains 18 decision packets, 25
visible progress entries and 44 audit receipts including two reconnect
duplicates. The production progress decoder/reducer and message normalizer
receive that frozen output. Mixed and unknown packets, user input, failure,
stale completion, attention, checkpoint and terminal packets remain in order.
Negative controls reject missing, duplicate, delayed, reordered or substituted
decisions. These are offline adapter observations; 18 packets is not a measured
model wake count, and equal coverage supports retaining the fallback.

New generated plan objectives spell out the supported long same-turn wait,
reassessment after progress or timeout, continued waiting only while the writer
is still working and no decision is due, immediate actionable delivery and the
prohibition on enabling Autopilot as a fallback. Existing stored objectives
remain verbatim. Instruction conformance does not establish that a running
model adopted the guidance. The accepted host-run completion tests remain the
authority for durable run results; a sender's synthetic `runSettled` packet
cannot establish candidate validity, test coverage or review acceptance.
