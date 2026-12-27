# Cross-repository account isolation matrix

Run the source rehearsal from `gestalt-mobile`:

```sh
TMPDIR=/tmp npm run test:accounts:isolation -- --evidence-dir ABS
```

`ABS` must be a fresh task evidence directory below the session workspace's
`tmp/`. The script records each actual manager, agent and relay HEAD, branch and
dirty candidate fingerprint, including sorted untracked source, and verifies
that they remain unchanged through the run. Reviewers match these identities to
their approved candidates. No precommit HEAD is baked into the rehearsal, so it
also runs after milestone commits and during terminal verification. It keeps
generated fixtures, the native ownership helper and its
build provenance, signed Git objects, exported public keys, process scans,
diagnostic and scratch manifests, and a timestamped report in one run directory.
It never installs live profiles or uses a live credential, remote, workflow or
deployment. Its two nominal GitHub.com destinations are intercepted by private
request callbacks; no external socket is opened.

| Boundary           | Executed behavior                                                                                                                                                                               | Evidence qualification                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Account authority  | Production M registry, protected authority and lifecycle enroll four independent Codex/GitHub principals                                                                                        | Native vault/storage primitives are synthetic                                                         |
| Concurrent launch  | M runtime gate, app-server handler and compiled native ownership helper launch two engines through R JSON-RPC and account runtime                                                               | Actual Linux processes; synthetic Codex engine and positive admission                                 |
| Git identity       | M public identity configuration appends signing settings; two disposable OpenPGP keys sign native Git objects with Jaromil as both author and committer; missing-key signing fails              | Actual Git/GnuPG; keys never touch a live keyring                                                     |
| HTTPS push         | M repository resolver and HTTPS transfer build real packs and deliver them to local `git-http-backend` callbacks                                                                                | Actual smart-HTTP plumbing and signature verification; no external HTTPS/TLS connection               |
| Actions and Pages  | R scoped dispatch calls M broker and typed API under independent immutable actor/owner/repository selections                                                                                    | Mock HTTP, artifact and OIDC primitives; no real operation occurs                                     |
| Retry and takeover | Persistent synthetic journal preserves an ambiguous Pages result without replay; old child/confirmation grants lose authority on takeover                                                       | Production broker and relay checks; synthetic authenticated host events                               |
| Quota              | R principal-scoped usage cache, reset ledger and account-choice use cases preserve pins, deny rotation and make no debit without a candidate                                                    | Synthetic usage provider; no live billing action                                                      |
| Removal/restart    | Queued work is cancelled; actual relay SQLite invalidations and M binding tombstones survive reopen                                                                                             | Production rules with disposable persistence                                                          |
| Adversarial scope  | Hostile hooks, helper and URL-rewrite config cannot affect trusted pack plumbing; unsafe launch flags and denied native admission stop before preparation; 24 concurrent reads stay partitioned | Focused source fixtures, not a complete native secrecy proof                                          |
| Output sinks       | Scans cover managed protocol output, owned engines and ownership parents, journal/scratch artifacts, zeroed transient buffers and an actual sanitized diagnostics projection                    | One designated synthetic vault file intentionally contains its secret marker and is listed explicitly |

Temporary signing data resides below the run directory. Fresh short `/tmp`
aliases exist only for GnuPG socket names; cleanup kills the fixture agents,
destroys signing keyrings and removes those aliases. Exported public keys and
signed repositories remain for independent verification. Never substitute a live
key or modify global signing configuration to make the rehearsal pass.

Protected GnuPG agents can deny reads of `/proc/PID/environ`. The rehearsal
respects that protection, scans the exact allowlisted environment supplied when
starting the fixture agent and its observed command arguments, and records the
protected environment as unavailable with the actual permission error. Engine
and ownership-helper environment scans remain strict. Scratch scanning happens
after process/keyring/database cleanup; setup, scenario and cleanup failures are
retained independently in the report.

Engine-reported PIDs belong to M's private PID namespaces. Process scanning
starts from the rehearsal controller's kernel children, verifies native helper
and engine command identities, and traverses their actual outer ownership trees.
It never uses an inner telemetry PID to select an unrelated `/proc` entry.

Under heavy contention the production registry deliberately returns
`REGISTRY_BUSY` after its bounded lock deadline. Stress reports preserve each
request and separate confirmed reads from denied reads. A denial is accepted
only when its request reference directly correlates with the observed registry
contention error; unknown denials fail the rehearsal. No request is replayed and
no operation timeout or concurrency level is relaxed.

Known integrated diagnostic limitation for terminal M review against L9.2:
`github-repositories.ts` sanitizes downstream broker errors through its resolver
allowlist, so actual `OIDC_REQUIRED` and `TARGET_MISMATCH` reasons can reach R as
`MAPPING_INVALID`. R conservatively retains `outcome: unknown` once a write has
entered M. The rehearsal records the original bounded reason before resolver
sanitization, the actual returned shape and unchanged mutation count, including
repeated denial without replay. Authorization remains denied, but OIDC/target
remediation is lost in the product response. This rehearsal does not modify M.

Browser evidence is a separate required check against the same source candidate:

```sh
PLAYWRIGHT_EVIDENCE_DIR=ABS/screenshots npm run test:e2e -- \
  test/e2e/configuration-width.spec.ts \
  test/e2e/codex-accounts.spec.ts \
  test/e2e/session-account-choice.spec.ts \
  test/e2e/github-accounts.spec.ts \
  --output=ABS/browser-output --workers=1
```

Create the screenshot directory before running. These existing suites exercise
Configuration, the session picker/limit notice and GitHub form at 360×800,
768×1024 and 1440×900, each at 100% and 200% font scale, with focus/clipping
assertions and retained screenshots. The GitHub suite disables trace, video and
automatic screenshots around synthetic entry; manual screenshots contain empty
forms and public metadata only. It scans DOM, browser stores, caches, history,
performance URLs and public messages after exit. The browser fixtures use mock
public endpoints and synthetic passkey responses; they do not prove an installed
relay's native authentication or host admission.

Stock managed mode remains disabled because protected native credential and
same-user process/filesystem/IPC isolation is not admitted. Native macOS and
Windows, installed upgrade/adoption, real Codex portability/billing, protected
vault recovery, live HTTPS/TLS/provider outcomes and native OIDC/artifact
verification remain open gates. Source tests and synthetic positive admission
cannot close them or authorize release.
