# Host-owned test runner

Gestalt Mobile enables the host-owned test runner by default. Root Codex
supervisors can run tests from source checkouts, including uncommitted work,
without a private operator configuration, manual fingerprint approval, or a
restart when suites change. No tests start automatically.

Tests run as the host user, outside the agent shell sandbox. This lets Serena
integration tests create their intended Codex sandbox without an outer agent
sandbox. The API does not escape a sandbox surrounding Mobile, repair Codex, or
disable Serena's permission enforcement. Use trusted workspaces and dependencies:
agents able to edit suite configuration can select host executables and arguments.
Host execution grants access to the host user's filesystem, including HOME.

## Runtime configuration

Start Mobile normally; no test-runner activation flag is required:

```bash
gestalt mobile --cwd "$HOME" --host 127.0.0.1 --port 3000 \
  --public-origin https://your-mobile.example
```

The root supervisor creates `.gestalt/host-tests.json` in its **session workspace**
using normal file tools. This is the selected project workspace, which may be
nested beneath the root browsed by Mobile's `--cwd`. For a session in `/work`:

```json
{
  "version": 1,
  "suites": [
    {
      "id": "manager-full",
      "repository": "/work/gestalt-playwright-mcp",
      "command": "/usr/bin/npm",
      "args": ["test"],
      "timeoutMs": 600000,
      "maxOutputBytes": 8388608
    }
  ]
}
```

Use actual absolute checkout and executable paths. A repository must be a Git
root or worktree within the session workspace. The runner reloads configuration
on each list, inspect, or new start request. A missing file means no suites;
malformed configuration fails closed. The file is bounded to 64 KiB and 32 suites;
symlink configuration files and paths escaping the workspace are rejected.
Each started run retains its resolved command and arguments. Editing configuration
affects future runs; status and cancellation remain available after file removal
or invalid edits. Keep the writer idle while its checkout is tested.

The old `--test-runner-config` option and candidate authorization fields have been
removed. To turn off host tests, start Mobile with `--disable-test-runner`.
Creating a workspace file cannot override that option.

## Supervisor API

Codex sessions expose `gestalt_test_runner`. Only the session's root thread can
use it; child and unknown callers are rejected. Tool arguments never accept
commands, environment, paths, or another session's identity.

```json
{ "operation": "list" }
{ "operation": "inspect", "suite": "manager-full" }
{ "operation": "start", "suite": "manager-full", "requestId": "<new UUID>" }
```

`list` and `inspect` identify the canonical source checkout. `inspect` reports an
automatically computed source fingerprint for evidence; no approval is required
and `start` does not accept a candidate fingerprint. Start returns promptly with
a `runId`. Reuse the same `requestId` only to recover the original response,
including after a restart or configuration/source change. Reusing it for a
different suite is rejected. Use a fresh UUID for a fresh run.

```json
{ "operation": "status", "runId": "<returned UUID>" }
{ "operation": "cancel", "runId": "<returned UUID>" }
```

Status and cancellation are session-scoped. Cancellation is asynchronous.
For supervised work, prefer a run-specific wait over repeated status calls:

```json
{ "operation": "wait", "runId": "<returned UUID>", "maxWaitMs": 600000 }
```

If the run has finished, this returns `accepted:false`, `next:continueSameTurn`
and its result immediately. Otherwise it registers a wait for that exact run and
returns `accepted:true`. Yield only after acceptance. Completion before or during
registration is detected; another command or test run cannot satisfy this wait.
Repeated requests in the same turn reuse the lease without extending its deadline.
The deadline defaults to ten minutes and accepts the same one-minute to 24-hour
range as a version-2 Autopilot lease. Read the result once after waking, using
`status` or `wait`. Unknown or foreign run IDs are rejected.

Registration requires an active root turn and already-enabled Autopilot. When
continuation is unavailable, continue supervising in the same turn; `wait` never
enables Autopilot, clears attention, or approves a milestone. A host restart
retains the run identity and consumes its completion when supervision is restored;
the safety deadline remains a fallback. Older hosts without `wait` still use
status and the version-2 process-event lease contract.

## Compact supervision reads

Use one `gestalt_org_plan_health` call instead of separate health, plan summary,
agent-list and test-status discovery calls:

```json
{ "view": "compact" }
{ "view": "compact", "sinceRevision": "<revision from the previous response>" }
```

The initial response contains a compact snapshot of control health, the current
L1/L2, executor binding and model-policy status, agent activity, running/unread
host runs, and the active wait. Follow-up reads return only changed top-level
sections or `{ "revision": "...", "unchanged": true }`. `null` explicitly clears
a removed section. A missing or evicted revision returns a full compact snapshot
with `reset:true`; history is bounded and session-scoped. Observation timestamps
alone do not change a revision. Agent and run lists contain at most eight entries
and include omitted counts; the current executor and active work take priority.
The plan section includes a content revision covering instructions, skills and
model policy while excluding measurement updates. When that revision changes,
read the relevant plan content; descriptions are intentionally absent from the
compact response.

An unchanged revision describes this read, not permission to skip future
ownership, policy or test gates. Compact reads preserve unknown and denied
states. Use `gestalt_org_plan_health({})` for full launch/model-policy evidence;
use a run's result for fingerprints, exit status, counts and private evidence paths.
Compact reads do not mark terminal test results as read.

## Ownership and evidence

The runner allows two concurrent repositories and one run per repository. Runtime
is capped at one hour and output at 16 MiB. Session closure and host shutdown
cancel owned jobs. A guardian lifetime pipe tears down the owned process group
when Mobile dies; descendants deliberately escaping the group are outside this
guarantee. This process ownership mechanism is not an OS sandbox.

The runner forwards only PATH, HOME, USER, LOGNAME, LANG, LC_ALL, TZ and TMPDIR,
plus CI=1 and NO_COLOR=1. It does not forward provider credentials or relay control
tokens. Configuration can select any executable and argv, so a test name or
environment filtering is not a security boundary.

Private artifacts live in the relay data directory's `host-test-runs/<runId>`:

- `invocation.json`: resolved command, argv, repository, fingerprint, limits and runtime.
- `output.log`: bounded stdout/stderr, excluded from tool responses and event logs.
- `result.json`: terminal state, exit code/signal, initial/final fingerprints,
  optional TAP counts, log digest and UTC observations.

Evidence must stay outside the **session workspace** and any additional
agent-writable roots. Mobile can browse `$HOME` while sessions use project
directories beneath it. If a session itself contains the evidence directory,
requests return `evidenceInsideWorkspace`; choose a narrower session workspace or
an external private `--data-dir`. Status/cancel for existing runs remain usable.
The host enforces private evidence-directory and file permissions.

`processExitedAt` records host receipt of the guardian's exit observation, not an
upstream timestamp or exact kernel exit time. `observedAt` is the final observation
after cleanup and source verification. Restart marks abandoned runs `interrupted`,
never successful, and never signals stored PIDs. Archive evidence while the host
is stopped after 1,000 retained results.

Fingerprints automatically bind HEAD, branch, index, Git-visible tracked/untracked
file contents and modes. `/usr/bin/git` is required. Submodules and escaping source
symlinks are unsupported. Ignored dependencies, environment, toolchains and external
services are not covered. Before/after checks are not snapshots and cannot detect
edits reverted during execution. Detected source changes produce `invalidated`
even when the command exits zero.

`passed` means the command exited zero and its source fingerprint stayed unchanged;
it does not accept an Org milestone. Mixed, large, or unsupported reporter output
returns `counts: null`; inspect logs for test identities, skips and coverage.
Timeout, cancellation, overflow and interrupted evidence never count as passes.
The runner does not install dependencies, update browsers, commit, or change plans.
Deploy this host version and restart before relying on the new behavior; source
implementation alone does not activate an already running host.

## Host-bound target contract

A suite can select a target instead of a local command:

```json
{
  "id": "windows-rendering",
  "repository": "/work/project",
  "target": "approved-windows",
  "timeoutMs": 600000,
  "maxOutputBytes": 8388608
}
```

Selection does not authorize a transport. `composeRelayApp` accepts trusted
`hostTestTargets` bindings separately from workspace configuration. An absent
binding returns `targetUnavailable`; target suites cannot contain commands or
arguments. Bindings pin the repository, suite, exact source-file allowlist,
target configuration digest, runtime identity, checkout root and retention.
Bindings also pin `qualification`: ordinary `process` execution or
`windowsRendering`. A rendering binding requires a Windows runtime, Windows
version, an interactive desktop, positive effective DPI and a positive actual
viewport. A successful process receipt alone never qualifies native rendering.
No SSH adapter or native Yoga suite is enabled by this change. The process
target used in tests qualifies this contract only.

The initial adapter contract supports a bounded clean tracked candidate of
regular files. Dirty inputs, submodules, symlinks, sensitive paths, portable
path collisions and an incomplete allowlist fail closed. Local suites retain
their existing dirty-source support. Private `submission.json` binds each
transferred file's bytes, mode and digest to the candidate, session, request,
run, suite configuration and target configuration. The request/run binding
and submission are persisted before dispatch. The receiving adapter must
verify the transferred manifest and its own configuration before executing,
deduplicate the session/request identity durably and report the actual checkout
manifest before and after execution.

Target metadata uses strict schemas with byte limits. Unknown/private fields,
oversized metadata, malformed runtime observations and a zero exit code paired
with a termination signal are rejected. Only validated allowlisted metadata is
written to `receipt.json` or returned in results. Invalid receipts retain their
bounded private output and a small nonpassing result. A separate bounded
`binding.json` preserves the dispatch identity if `result.json` is damaged or
exceeds its 16 KiB budget. Restart also compares valid-looking result identities
with this binding. A mismatch preserves the original session, request, run and
candidate, quarantines recovery, and never dispatches that request again.
An incomplete local run directory is ignored without disabling local execution.
Remote dispatch artifacts with missing or damaged correlation remain fail-closed.
The immutable binding also records the digest of the exact `submission.json`
bytes, including timeout, output limit and preparation time. Recovery and every
artifact operation verify these bytes before using a transport or cached copy.
Older target records without this digest cannot be requalified.

A stored success is requalified on restart against its original private receipt,
output bytes and artifact manifest. Reported counts are recomputed from retained
output and must match the summary; exit status, signal, runtime, completion time
and digests must match the validated receipt. Missing or altered evidence becomes
ineligible rather than trusting a modified `result.json`.

A lost acknowledgement invokes read-only reconciliation, never resubmission.
An unresolved outcome stays `interrupted` with `target.outcome: unknown` and
blocks fresh execution in the same repository. Retrying the same request or
reading its status can reattach to that exact backend job, including after relay
restart. Reconciliation returns unknown, confirmed termination, a completed
receipt, or a running observation with a completion promise. It never schedules
another execution or resets the original timeout.

Cancellation intent is durable before sending the cancellation request. A live
observation remains running with `terminationRequested` until termination or
completion is confirmed. Shutdown can detach that observation as interrupted;
restart reattaches to the same job. A cancellation request alone establishes
neither cancelled execution nor successful evidence. Confirmed termination or a
verified completion after cancellation settles with the original stop reason
and unknown counts. The local process guardian retains its existing behavior.
If shutdown or session cancellation wins before dispatch, the terminal record
uses `notDispatched`: retry keeps that run identity, no target operation is sent,
and a fresh request can proceed after restart.

Target completion time must fall within the original run deadline, including
completed receipts recovered after reconnect and successes requalified on restart.
A late receipt cannot grant passing evidence. An on-time receipt may still be
retrieved after the deadline, within its retention period.
Receipts bind the actual target checkout, runtime, configuration, source
manifest, output digest and expiry. Wrong, changed or stale receipts cannot
pass. Original diagnostics remain private and bounded; overflow cannot pass.
The trusted binding sets an expiry of at most 30 days. Expired evidence returns
`invalidated` with unknown counts. Expiry is an eligibility deadline, not proof
that the target deleted its retained files.
Compact supervision reads also project expired terminal results as invalidated
without consuming their unread completion.

Results derive `evidence.eligible` and compact summaries derive
`evidenceEligible`; stored projections cannot grant eligibility. A passed command
with unknown, zero, inconsistent or entirely skipped counts is ineligible.
Verified nonzero execution counts, matching candidate identity, completed target
observation and unexpired evidence are required. This is execution evidence, not
milestone acceptance. Completion notifications carry only the durable run ID and
observation time; repeated status, wait and compact reads never execute a suite.

Native rendering qualification additionally needs an authorized Windows suite,
approved transfer and retention policy, and observations of Windows version,
interactive desktop availability, effective DPI and actual viewport. A login,
synthetic runtime label or successful noninteractive process supplies none of
that rendering evidence.

## Scoped artifact delivery

Root supervisors inspect a target's bounded artifact manifest, retrieve a selected
artifact, then independently verify the staged copy:

```json
{ "operation": "artifacts", "runId": "<run UUID>" }
{ "operation": "retrieveArtifact", "runId": "<run UUID>", "artifactId": "<opaque UUID>" }
{ "operation": "verifyArtifact", "runId": "<run UUID>", "artifactId": "<opaque UUID>" }
```

No operation accepts a path, destination, writer identity or remote command.
Only the root can invoke them. Composition resolves the current resumable writer
from reconciled controller ownership and fresh runtime topology. Delivery is bound
to the session, plan, physical writer, generation and run. Missing or stale
assignment denies staging; observation never resumes a writer or changes automation.
The root hands the approved copy and manifest to that writer through the normal
supervision workflow.

Authoritative originals remain outside the session workspace. Root responses
include the selected original's private review path and a separate writer copy
under the owning session's authorized scratch. Staged manifests bind candidate,
attempt, verified target, suite, expiry, writer and artifact digest. Verification
reads the host record and both byte copies. An altered manifest, altered copy,
missing access or expired evidence remains unresolved; it never turns a failed run
into a pass. Duplicate names are scoped by run and opaque ID.
Each immutable run has one target-verified attempt (`1`); a new execution needs a
fresh request and run identity. Lost acknowledgements cannot create another attempt.

Up to 16 approved artifacts, 32 MiB in total, are allowed per manifest. PNGs are
limited to 8 MiB each and 32 MiB of decoded pixels. Supported images are
noninterlaced 8-bit RGB/RGBA PNGs with validated CRCs, dimensions and safe metadata.
Preview and region pixels, bounds, parent digests and complete claimed assertion
coverage are checked against the retained original. Synthetic scale labels remain
distinct from native Windows observations. Findings use a closed JSON format of
unique assertion IDs from the approved visual manifest, outcomes and reason codes,
limited to 64 KiB; arbitrary logs or text
are ineligible. Image bytes, findings and raw output never enter automatic
completion events or compact health summaries.

Findings bytes must be canonical UTF-8: compact `JSON.stringify` output of the
closed schema, with keys ordered `version`, `findings`, then `assertionId`,
`result`, `code` within each finding. No BOM, whitespace padding, duplicate keys,
alternate escaping or malformed UTF-8 is accepted. The host rejects ambiguous
bytes instead of rewriting a digest-bound artifact. PNG validation requires all
IDAT bytes to belong to exactly one complete zlib stream; trailing compressed
payload is rejected. Private-file reads use nonblocking opens before checking
regular-file type, so a substituted FIFO cannot hold the request open.

Staging currently requires a Linux host directory-descriptor namespace. Anchored
opens reject symlinks and avoid following replaced staged ancestors. Other host
platforms fail closed for staging; their existing local test adapter is unchanged.
The committed small visual example pins L1's source manifest and selected original
and preview digests. Mobile's compatibility tests use only its own copied fixture.
