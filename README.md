# Gestalt Mobile

Mobile-first web relay for [Gestalt](https://dyne.org/gestalt) orchestrated
development with durable Codex sessions.

## Git commits

Open **Configuration → Git commits** to set the author and committer name
and email for this host. Enter a full OpenPGP fingerprint to require signing.
**Test signing** signs and verifies a disposable commit without changing the
saved settings or a workspace. Unlock the key on the host if needed. Save the
identity with an empty fingerprint for unsigned commits, or clear all three
fields to restore Git defaults. The settings file is
`~/.codex-gestalt/gestalt-mobile/git.json`. It holds no private key or passphrase.

Mobile's `gestalt_git_commit` tool reads the saved settings for each request.
Review and stage the intended files first. The tool takes a workspace-relative
repository root and a commit message. It uses Git plumbing without running
repository hooks on the host. Run project checks separately. Git metadata must
be inside the workspace. A signing failure leaves the branch unchanged.
Push the resulting commit directly to preserve its signature.

In Mobile Chat, use `/sign` to check host signing for the current session.
The command runs locally in Mobile and does not start a model turn.

| Command               | Effect                                                                        |
| --------------------- | ----------------------------------------------------------------------------- |
| `/sign on`            | Follow the app fingerprint. Requires a configured fingerprint.                |
| `/sign off`           | Disable host signing for this session.                                        |
| `/sign <fingerprint>` | Use a full 40- or 64-digit hexadecimal OpenPGP fingerprint for this session.  |
| `/sign inherit`       | Clear the override and follow the app setting, including when signing is off. |

Sessions inherit the app setting by default. Overrides survive reopening the
session. Set your Git name and email before selecting a key. Never paste a
private key or passphrase. An unavailable key causes signing to fail.
The command does not change the GitHub publication method. Commits created
through the GitHub app remain unsigned.

On reopen, Mobile checks for stale shell settings. Before publishing, the
agent passes the workspace-relative repository to `gestalt_github_route`.
Mobile checks Git signing policy and the push destination. For a GitHub.com
origin with the CLI selected, it checks authentication and repository push
access. App and managed permissions need verification through the selected
provider. Preflight never stages, signs or pushes changes.

Host commit requests use the current setting immediately. Mobile refreshes
the shell environment before the next turn when the writer and its children
are idle. Existing processes retain their environment until then. Restart
standalone CLI sessions to refresh app defaults.
Process defaults cannot enforce identity for commands that explicitly override
them, remote API-created commits or commits created by GitHub during a merge.

## Org Plan agent defaults

Open **Configuration → Org Plan agents** to choose a model and thinking depth
for L1 executors and the terminal reviewer. Each list uses the Codex host's
available models and supported depths. Both Mobile and the Org Plan CLI skill
read `$GESTALT_HOME/org-plan-models.json` (normally `~/.gestalt/org-plan-models.json`).

```json
{
  "executor": { "model": "gpt-6.2-sol", "reasoningEffort": "medium" },
  "terminalReview": { "model": "gpt-6.2-astra", "reasoningEffort": "high" }
}
```

Save each role separately. To reset one, select **Default (sol / medium)**
and save that role. New plans record the selected pairs. An explicit choice
in a plan takes precedence over later changes to its role default.

## Experimental Org Plan goals

In **Configuration**, enable **Use Codex goals for new Org Plan supervision**.
Execute a plan normally. When its supervisor publishes the supervision start,
Mobile sets a native Codex thread goal for that plan. The chat and session
controls show the goal status and let you pause or resume it. You can also
start a goal for an attached plan using the same control. Existing supervised
runs keep their driver. A Codex app-server with thread goal support is required.

If another goal exists on the same thread, tap the plan goal button marked
**!** in Chat or Sessions, or send `/goal link` in Mobile Chat. Confirm **Link goal**
only if that goal belongs to this plan. Linking preserves the objective, progress
and active, paused or blocked status. It turns off the Mobile Autopilot scheduler
for this plan. Cancel leaves both controls unchanged.

For an imported plan, start supervision in the new session. Mobile creates a
goal on that thread when the plan attaches. Type `/goal` to see the actions or
send `/goal status` to check the goal. Use `/goal resume` to start or resume it.
If a goal already exists for the plan, choose **Link and resume**. If an
attention request is open, choose **Link goal**, review the request and
choose **Resume** when ready. Use `/goal pause`
to stop automatic continuation. These commands run locally in Mobile and do
not delete goals or interrupt a running turn.

## Supervision recovery

Run native tests locally. Choose how to verify additional targets. If you choose
GitHub Actions, you can save permission in the **Optional guidance** field of a
permission request. Enter only `/ci allow OWNER/REPO verify/NAME` and resume.
Use `/ci revoke OWNER/REPO verify/NAME` to remove that grant. It covers the
named GitHub.com verification branch and draft PR for this plan, including
leased updates. It grants no merge or deployment rights. Mobile records the
decision locally. The supervisor still needs its own GitHub access.

Compact Org health returns the latest three accepted milestones, current
evidence and decision IDs, pending attention and verification grants under
`continuity`. Full health includes all recorded milestones. Token deltas cover
root usage from observed L1 work to review acceptance, excluding cached input.
Missing samples or changed threads yield unknown counts. Review rounds come
from the supervisor. Blocked time counts overlapping attention requests once.

## Prerequisites

- Node.js 24 or newer.
- The `codex` CLI installed, available on `PATH`, and authenticated. Gestalt's
  launcher establishes the environment and Mobile starts `codex app-server --stdio`
  directly within it.

## Install and run

Run the latest release without a permanent installation:

```sh
npx gestalt-mobile --cwd .
npx --yes gestalt-mobile@latest --cwd ~/devel --port 3000
```

For frequent use, install the executable globally:

```sh
npm install --global gestalt-mobile
gestalt-mobile --cwd .
```

The command prints the loopback URL when it is ready. Open that URL in a
browser. Choose **Quit** from the configuration menu and confirm to stop the
HTTP server and every managed Codex process, including running work.
Pressing Ctrl-C or sending SIGINT or SIGTERM uses the same clean shutdown path.

The header configuration menu lists the installed **Playwright MCP** version,
Chrome version, and startup readiness. **Working** means an isolated local page
check passed using installed Chrome; **Ready** means only prerequisites were
checked (for example, with an older manager). The check does not acquire a
session browser lease or use its saved profile. This is a startup observation,
not a continuous browser health monitor.

### Configuration

Open **Menu → Configuration** in the header after signing in. On wide screens,
**Host status** appears beside **Settings**. On narrow screens, scroll past
the settings to see it. **Host status**
reports the relay host's storage and load. Storage shows the GiB available to
the Mobile account, total filesystem GiB, and the percentage free. When relay
data and the active workspace are on the same filesystem, Mobile shows one
storage reading. It refreshes every 15 seconds while Configuration and the
browser tab are visible. Load averages are the operating system's 1-, 5-, and
15-minute readings. The logical CPU count gives context for those readings.

In **Settings**, **Appearance** applies immediately in this browser. The
workspace **Current** value is the root used by the running relay. To change
the default for a future launch, enter an absolute directory path on the
relay host and choose **Save workspace**. Mobile shows **Saved for next start** when the
saved root differs from **Current**. Saving keeps this relay and its sessions
running. An explicit `--cwd` takes precedence for that launch. Start without
`--cwd` to use the saved default. **Copy** beside **Data directory** copies
the full path in use by the running relay.

Use `--icon <path>` to replace the installed PWA application icon with a local
SVG or PNG. Relative paths resolve from the directory where Mobile is started:

```sh
gestalt-mobile --cwd . --icon ./branding/project-icon.svg
```

Without `--icon`, Mobile keeps its packaged Gestalt icons. SVG icons are
declared scalable; PNG dimensions are read from the file. A square PNG of at
least 512×512 is recommended for consistent launcher presentation.

### Run this checkout

`npm run start` builds and runs the current checkout with the same managed
`CODEX_HOME` and `GESTALT_HOME` defaults as `gestalt mobile`. Explicit overrides
remain authoritative. The wrapper also prepends the usual user command paths so
the locally installed `codex` executable remains discoverable. It defaults
to port 3001 and isolated state under `.gestalt/start-state`, allowing the managed
instance to remain on port 3000; pass explicit `--port` or `--data-dir` options to
override either default.

For live development, run `npm run dev` and open `http://localhost:5173`.
Vite proxies API and WebSocket traffic to the source server on port 3001, so a
managed Gestalt Mobile instance can continue using port 3000. Development uses
repository-local relay state under `.gestalt/dev-state` and disables passkey
access control; it remains loopback-only and does not reuse production state.

## Session defaults

The Sessions tab starts with the session base, skills profile and supervisor model.
Advanced settings control supervisor thinking, provider, sandbox, and approval policy.
Org plan authors choose a model class and effort for each L1. Mobile resolves
the latest release of that class from the runtime catalog when work starts or resumes.
Existing exact model selections remain pinned.

**Save as defaults** stores the
current session settings in `~/.gestalt/session-defaults.json` on the relay host.
New browser visits load those settings; Advanced settings starts collapsed.
Recent sessions expose **Copy to CLI** directly, and the header
menu offers **Copy session to CLI** for the selected session while viewing Chat.
Without saved settings, Mobile uses the workspace root, the default skills
profile, Codex, Git-writable workspace access, and automatic approvals.

## Plan discovery

The Plan catalog searches from the application-wide `--cwd` root, regardless of
the selected session or new-session base. It lists `.org` files inside any
`.gestalt` folder below that root, including folders inside repositories.
Discovery uses `bfs` when installed, falling back to `find`, with NUL-delimited
paths and without following symlinks. Other Org files remain accessible through
links in their session's chat.

The relay caches parsed entries, checks file metadata in parallel, and rereads
only changed files. Concurrent catalog requests share a scan; results are reused
for one second for internal callers; browser catalog requests always check for changes.
The browser keeps its previous catalog visible during refreshes and retries.
Switching to or clicking the Plan tab refreshes it, without periodic polling.
The **ORG Plans** heading reserves space for an inline refresh indicator,
and plan rows show compact paths, completion bars, and right-side **Open** and
**Archive** actions. Archive adds the standard `ARCHIVE` Org file tag while
preserving task state, existing tags, and content; tagged plans join
**Completed and archived**, where **Reopen** is the only action. Plan previews
start at the top when opened; later live task changes can still scroll to the
current task. Opening a
catalog entry reads it relative to the application root; chat links retain their
session-relative interpretation.

Plan text supports Org links such as `[[https://example.org/guide][Guide]]` and
`[[file:runbook.md][Runbook]]`, along with Markdown links. File links open in
Mobile's workspace viewer after the relay verifies the target.

### Versioned model policy

Version-1 plans separate requested model choices from assurance. Existing plans
without `#+MODEL_POLICY_ASSURANCE` use disclosed **configured compatibility**;
their policy metadata and file bytes need no migration. An explicit
`#+MODEL_POLICY_ASSURANCE: configured` selects the same mode. Mobile validates
bounded model/effort identifiers and any optional detailed effort rationale, checks the active runtime
catalog before versioned root dispatch, and directs the root to launch the exact
L1 model/effort through supported overrides with inherited sandbox and approval
policy. Automatic executor resumes use that L1 policy rather than session defaults.
The supervisor may revise each L1 choice without a separate model/effort approval.
After pausing an active writer and recording/resyncing the revised policy,
Mobile validates support and applies it to the same child's next safe turn.
Unavailable model/effort pairs fail explicitly; defaults never replace them silently.

`#+MODEL_POLICY_ASSURANCE: runtime-attested` explicitly requires strict runtime
receipts. The current adapter cannot supply runtime-issued settings revisions;
strict plans fail with `RUNTIME_ATTESTATION_UNAVAILABLE` and remain strict until
the user authorizes a change. Repeated approvals or attention resolution cannot
provide that capability. Manual Off is independently respected. Legacy plans
without model policy preserve their executor's existing settings on follow-up.

`gestalt_org_plan_health` reports `executionAdmission.allowed`, configured
assurance and `executorLaunch`, which checks the requested L1 model/effort using
the owning runtime's `model/list` before any executor exists. `CATALOG_MATCH`
includes a normalized-content fingerprint and observation time, never a fabricated
server revision. Child `modelPolicy.catalogRevision:null` does not mean the
prelaunch catalog is unavailable. `CHILD_NOT_LAUNCHED` is expected before dispatch.
Actual missing/incompatible catalogs retain explicit failure codes.

When the user explicitly requests a replacement in the current supervisor
session, call `gestalt_org_plan_replace_executor` with `version:1`,
`reason:"userDirectedReplacement"` and the canonical `canonicalTaskName`
(for example `l3`). That instruction supplies permission. Mobile checks the
current plan, root ownership and stopped writer/processes, then persists and
returns the exact physical identity. Retrying returns the same pending identity;
resume it if already present in this root, otherwise spawn it once. Full and
compact `gestalt_org_plan_health` expose it as `executorReplacement` until
adoption or invalidation. Manual Off and unresolved attention remain independent
gates. Use the attention tool's `executorReplacement` metadata only when user
permission is still needed; use takeover only for a new supervisor session.

Health retains `runtimeEnforcement:false`. Its `modelPolicy` evidence separately
reports `admissionScope: runtime-attestation`, `admitted:false`, `attested:false`,
requested values and observed configured thread settings. Unknown values remain
null, never copied from requests. A configured match is not runtime attestation.
Controller-owned resume guards reject stale identities and observed mismatches,
and recheck authority immediately before dispatch and after thread recovery.
Native collaboration spawn/followup calls remain cooperatively root-supervised;
Mobile does not intercept them or guarantee universal pre-spawn enforcement.
One writer per L1, independent review, evidence gates, checkpoint continuation
and terminal whole-branch review remain required. See
[update and rollback guidance](docs/org-plan-policy-compatibility.md) and
[prelaunch catalog recovery](docs/org-plan-prelaunch-catalog.md).

## Continuing a plan in a new session

An explicit instruction to a new session to take over an unfinished Org Plan
authorizes `gestalt_org_plan_takeover({version:1,reason:"userDirectedTakeover"})`.
No additional approval is required. Mobile reserves plan ownership, fences old
supervisors, verifies their actor trees and background writers stopped, and
returns the exact executor identity to launch under the new root. It preserves
the plan, checkpoint history and verification gates. Old-root agent IDs are not
reused through native follow-up calls. Repeated calls do not launch another
executor; a failed stop returns a specific recovery code and grants no launch.
Manual Off racing the takeover and unrelated pending interactions remain gates.

## Skill profiles

The manager and relay use `$GESTALT_HOME/skill-profiles/<name>.yml` (by default
`~/.gestalt/skill-profiles/`). An override selects a separate collection. To migrate,
copy the desired YAML files into the selected directory after checking for name
conflicts. Profiles are limited to 64 KiB. Exact paths win on upgrade. Only a
unique old path and a unique installed replacement can inherit a saved choice.

Version 1 stores the skill selection. Version 2 also records Mobile browser consent.
The CLI checks its separate Codex `--profile` setting. A version 1 example follows.

```yaml
version: 1
name: focused
skills:
  - name: typescript-advanced-types
    path: /absolute/path/to/SKILL.md
    enabled: true
```

Use `gestalt-mobile --skills focused` to apply that profile to every Codex child,
or `gestalt-mobile --skills list` to inspect saved profiles and their enabled
skill paths without starting the server. Without `--skills`, a workspace
`gestalt-skills.yml` is used when present; otherwise Codex-native selection is
preserved. Explicit profiles take precedence over project defaults, which take
precedence over native configuration. Gestalt Mobile never rewrites Codex
configuration or skill files. Exact skill paths remain authoritative, while
paths inside Codex's versioned plugin cache are rebound to the currently
discovered plugin version when their marketplace, plugin, and skill-relative
path still match. Fixed Gestalt workflow skills are session infrastructure: Mobile
always enables and advertises its workflow skills, including skills
added after a profile was saved. Fixed infrastructure is filtered out of the
profile editor and does not offer a disable control. Refresh discovery and start a new session
after upgrading Gestalt Agents; running sessions retain their startup catalog.

The optional [Dyne.org collection](https://github.com/dyne/gestalt-skills) uses
ordinary skill names, starting with `nuklear-gui`. Its **Gestalt verified** badge
marks a current canonical managed installation whose manifest and bundled files
match the installer receipt. It does not enable the skill, start runtime tools,
or represent a separate security audit. Disable it in **Manage skill profiles**,
save the complete selection, and choose that profile for a new session. Updates
retain saved choices; newly installed paths absent from a complete profile stay
disabled. Missing or invalid receipts remove only the badge. See the
[installed collection workflow and qualification](docs/verified-skills.md).

Browser access is a separate, explicit profile choice. The profile editor's
**Browser access (Playwright)** control permits the host to activate a managed
browser when the root supervisor or current Org milestone requests it; enabling
the control leaves an idle session idle. Existing version-1 profiles remain off.
New saved sessions retain their validated capability snapshot, including on
resume; changing an ambient profile does not silently change existing consent.
`gestalt:playwright` is conditional and appears only with verified connected
browser tools. See [Managed browser access](docs/managed-playwright.md)
for installation, the distinct CLI profile format, controls, permissions,
workspace state, supported runtime boundaries, and component compatibility.

Advertised skills are available to consult; their instructions are loaded only
when relevant, not all at session startup. Org Plan `:SKILLS:` may include exact
`$gestalt:*` references alongside other available skills. Declared skills are
required preparation, not an exclusive allowlist: executors may load additional
relevant skills when challenges arise without revising the plan. Skill use does
not expand scope or authority, and plan declarations do not enable unavailable
conditional tools. Agents owns validation and the execution-time loading rules.
Discovery reads `skill-activation.json` from the exact installed Gestalt plugin
version. A declaration can restrict activation. Only host readiness can enable
a capability. Older installations still require readiness for Serena and Playwright.

`gestalt:serena` provides automatic semantic navigation and editing for Codex sessions.
It is hidden from skill profiles and loaded when the session readiness check succeeds.
It is enabled only when native hooks are enabled, the manager installation is valid, and the owning
thread's MCP connection exposes the expected tools. Serena and managed browser tools have
independent availability and fallback. A connected catalog proves the connection;
language readiness remains unverified until a model-authorized
`get_symbols_overview` call succeeds on a current source file. On failure, use
native code tools. Connection failures appear in session activity and the shared
warning notifications; resumes and process recovery recheck availability.
Running sessions retain their selected profile; apply a changed profile by
starting a new session.

The manager launches Serena with native `--context codex --mode editing`.
Read-only sessions still retain their actual native filesystem policy; neither
Mobile nor a listed editing tool grants write authority. Native child agents
inherit their own effective permissions and approval rules, and plan mode
prohibits edits. Mobile does not install/update Serena, switch projects or modes,
or automatically approve its tools. Codex's default tool approval is prompt:
with approval policy `never`, prompted tools are denied. Operators may explicitly
set `mcp_servers.gestalt-serena.default_tools_approval_mode = "approve"` for a
trusted server while preserving native filesystem confinement. Per-tool rules,
such as `tools.replace_symbol_body.approval_mode = "prompt"`, remain authoritative.

Serena executables are shared under `$GESTALT_HOME/serena`; writable project
state belongs to the canonical session workspace's `.gestalt/serena`, never
Mobile's application root or another session's workspace. Each native thread
owns its stdio connection; stopping Mobile closes only its owned processes.
The configuration menu lists the validated manager-provided Serena, uv, and
Python versions, or **Unavailable** when metadata is missing or invalid.

Install or update explicitly with `gestalt serena install` and
`gestalt serena update`; inspect versions with `gestalt serena version`.
`gestalt serena doctor --cwd /absolute/project --json` checks installation and
project language services with operator authority; its success does not prove a
session's permission-constrained semantic readiness. `gestalt serena index --cwd
/absolute/project` is an explicit operator action. Language services may need
the language runtime and the project's dependencies/build configuration (for
example Python dependencies or a TypeScript project's dependencies). Missing
services or restricted session network/bootstrap access produce a fallback;
permissions are never broadened to repair them.

Managed launch provides `GESTALT_MANAGER_BIN`; direct launch discovers the manager
on `PATH` or accepts an absolute executable path in that variable. Optional
capabilities fall back to native tools when unavailable. The shared preparation
budget defaults to five seconds; `GESTALT_CAPABILITY_TIMEOUT_MS` accepts integer
values from 100 through 60000 milliseconds. Expired operations report
`CAPABILITY_READINESS_TIMEOUT`. Serena connection verification receives a
separate bounded allowance after preparation. Startup does not install tools,
index repositories or widen session permissions.

Xerj integration has been retired. Old manual `--xerj` invocations fail with
recovery guidance before startup. Run `gestalt update` to migrate positively
identified managed configuration before reopening an older installation.
User-defined MCP services, installed binaries, indexes and session data are
preserved. See [retirement compatibility](docs/xerj.md).

## Themes

Themes are registered once in `src/client/features/theme/theme-registry.ts`. Add a
stable ID, user-facing label, `colorScheme`, and `logoTone` there; the Appearance
control is registry-driven. The bootstrap boundary resolves storage before Svelte
mounts: `light` and `dark` migrate to the Minimal themes, while missing, malformed,
unknown, retired, and `system` values use the `dyne-org` default. Keep the
`gestalt-mobile.theme` storage key compatible and never persist a migration until a
user makes an explicit choice.

Each registry entry needs a complete semantic-token values file under
`src/client/features/theme/styles/`, including surfaces, text, borders, focus,
controls, status states, code, typography, motion, and the declared color scheme.
Components consume those shared tokens and must not branch on theme IDs. Fonts and
branding assets are bundled locally (no runtime CDN); preserve their licenses.
Keep normal text at 4.5:1 contrast and large text, icons, and control boundaries at
3:1 or better. Gestalt branding remains unchanged. Dyne.org is intentionally
light-only today; a separate light/dark mode axis requires a future product decision.
See the authoritative [Dyne.org branding](https://dyne.org/branding/) and
[Delta style reference](https://delta.dyne.org/899/).

Before adding a fourth theme, update registry/token unit tests, selector/component
coverage, and the Playwright evidence matrix in `test/e2e/theme-evidence.ts`: all
themes at 390×844/100% for each representative state, plus the named dense states at
320×568 and 768×1024 with 200% text. Verify pre-navigation storage, 44px controls,
focus/non-color state cues, no visible horizontal overflow, zero unexpected console
or request errors, and no failed local font/branding request. Dry-run the release
checks with `npm run format:check`, `npm run license:check`, `npm run check`,
`npm test`, `npm run lint`, `npm run build`, `npm run test:e2e`, and
`npm run test:package`.

## Command-line options

| Option                            | Default                         | Purpose                                                            |
| --------------------------------- | ------------------------------- | ------------------------------------------------------------------ |
| `--cwd <path>`                    | Saved root or current directory | Root containing selectable workspaces                              |
| `--host <address>`                | `127.0.0.1`                     | HTTP listen address                                                |
| `--port <number>`                 | `3000`                          | HTTP listen port, from 1 through 65535                             |
| `--public-origin <origin>`        | `http://localhost:<port>`       | Exact browser origin for passkeys, required for non-loopback hosts |
| `--preview-origin <origin>`       | Disabled                        | Separate HTTPS hostname for passkey-protected web previews         |
| `--preview-gateway-port <number>` | `8080`                          | Loopback listener for the preview site's reverse proxy             |
| `--preview-target-port <number>`  | `5173`                          | Port of the loopback app server used by web previews               |
| `--disable-passkey-auth`          | Off                             | Disable passkey access control and serve every client directly     |
| `--data-dir <path>`               | XDG state directory             | Directory containing `relay.sqlite`                                |
| `--icon <path>`                   | Gestalt icons                   | SVG or PNG used when installing the PWA                            |
| `--skills <profile>`              |                                 | Apply a saved global profile to every session                      |
| `--skills list`                   |                                 | List global profiles without starting the server                   |
| `--help`                          |                                 | Print usage without starting the application                       |
| `--version`                       |                                 | Print the installed package version                                |

After the first successful startup, Mobile creates
`~/.codex-gestalt/gestalt-mobile/origin.json` with its public origin, listen host
and port, workspace root, and custom icon path when configured. The JSON keys
are `origin`, `host`, `port`, `cwd`, `icon`, and `httpProxy` when a proxy is
saved. Mobile saves workspace and icon paths as absolute paths.

Later starts use the file as defaults. Explicit command-line options take
precedence for that launch. Use **Configuration** to save the workspace root
or HTTP proxy for future starts. The other keys can be edited directly in the
file. Keep the file readable and writable only by the Mobile account.

Under **Configuration → Settings → HTTP proxy**, enter an absolute `http://`
or `https://` proxy URL with a host and optional port and credentials. Use
**Save proxy** to add or replace the address, or **Clear saved proxy** to
restore the launch environment's ordinary proxy behavior. The panel hides
saved credentials. Changes take effect on the next relay start. Saving or
clearing the value keeps the running relay and its sessions active.

The saved URL takes precedence over the launch environment's HTTP and HTTPS
proxy variables for managed Codex processes and relay-initiated Git HTTP(S)
operations, including Self DEBUG clones. Git's own proxy settings retain their
normal precedence. The relay preserves both `NO_PROXY` and `no_proxy` bypass
lists, including the all-host bypass, and adds loopback addresses and the local
relay control hostname. Inbound requests, local preview forwarding, and the
manager's upgrade and restart use their existing paths.

`--cwd` may be relative to the directory where the command is invoked. The
resolved directory is the selectable root of the workspace tree. The Sessions
and Git pickers scan its children and grandchildren. They skip dot directories,
`node_modules`, `__pycache__`, `cache`, `tmp`, and `temp`. Traversal stops at each directory containing a
`.git` marker, so repositories are terminal nodes. Directory symlinks are
included only when their real target stays under the resolved root; repeated
real targets and cycles are omitted. Browser requests select nodes by opaque ID,
while real filesystem paths remain server-side.

## Passkey deployment and operating limits

Gestalt Mobile has built-in passkey authentication, but does **not** terminate
TLS. For local use, open the printed `http://localhost:<port>` URL in a browser
with passkey support. The loopback listener may use `127.0.0.1` or `::1`.
Opening either numeric address on that port takes you to the matching
`localhost` page to enroll or sign in.

Set `--public-origin` to the exact browser origin, including its scheme and port.
Browser origins other than `http://localhost` require HTTPS. A deployed relay
may listen on `127.0.0.1:3000` behind `https://relay.example.org` with
`--public-origin https://relay.example.org`.

For mobile or network use, put a trusted HTTPS reverse proxy or tunnel in front
of the relay. It must preserve the external host and origin, cookies, and
WebSocket upgrade; do not mount the relay below a rewritten path prefix. Same
hostname processes may use different ports and share authorization (for example,
two local relay processes behind `https://relay.example.org`), but an RP-ID/
hostname change is refused once credentials exist because it would strand those
credentials. Do not expose `--host 0.0.0.0` before that boundary is in place.

### Web previews and Impeccable Live

Use **Start Preview** in an active chat to open a local development server from
your phone or desktop browser over HTTPS. If Impeccable is enabled for the chat,
`/impeccable` lists its design actions and `/impeccable live` opens the visual
editor on the preview hostname. [Set up web previews and Impeccable Live](docs/web-previews.md).

### Move to a different hostname

Stop every Gestalt Mobile relay using the same account. Run the reset on the
machine hosting Mobile with the new public origin.

```sh
gestalt-mobile reset-passkeys --public-origin https://new-relay.example.org --confirm
```

With the Gestalt manager, use `gestalt mobile reset-passkeys` with the same
arguments. The reset revokes all passkeys and browser sessions for the old
hostname across the account's relays. Saved Codex sessions and workspaces
remain available. Start Mobile with the same workspace and state options and
the new `--public-origin`. Enroll the first device before making the relay
reachable over the network.

An empty authorization store is deliberately bootstrap-open: the first verified passkey becomes the owner. Register a device before exposing the service. The
final authorized device cannot be deleted; synced passkeys can represent more
than one physical device, and an enrollment QR/link is neither recovery nor
proof of physical proximity.

`--disable-passkey-auth` restores the unprotected serving behavior from before
passkey authentication was added. It does not create or consult passkey state,
and `--public-origin` is not required even for a non-loopback listener. This is
an explicit unsafe mode: anyone who can reach the HTTP or WebSocket listener has
full access to workspaces, Codex sessions, and Git operations. Use it only on a
trusted, access-controlled local environment; never expose that mode directly
to a shared or public network. Startup prints a warning whenever it is active.

## Persistent state

With `--data-dir <path>`, state is stored in `<path>/relay.sqlite`; a relative
path is resolved from the command's working directory. Without it, state is
stored below `$XDG_STATE_HOME/gestalt-mobile/<workspace-hash>/relay.sqlite`, or
`~/.local/state/gestalt-mobile/<workspace-hash>/relay.sqlite` when
`XDG_STATE_HOME` is unset. A matching legacy `codex-relay` database is reused
when present. Each workspace reuses its database across restarts.

**Clean TMP** compacts unused SQLite pages after cleaning temporary directories.
Closing or forgetting a session schedules compaction when at least 64 MiB and
25% of the relay database can be reclaimed. Mobile defers compaction during
active turns. The command-line equivalent is
`gestalt-mobile state compact --cwd <path>` to preview and
`gestalt-mobile state compact --cwd <path> --apply` to compact. Use `--data-dir`
for a custom state directory.

Authorization is separate shared state at
`~/.codex-gestalt/gestalt-mobile/auth.sqlite` (under the selected home). Its
directory is created owner-only (`0700`); treat the database as sensitive and
keep it accessible only to the local relay user. Back up `auth.sqlite`
with `auth.sqlite-wal` and `auth.sqlite-shm` only after **all** instances are
stopped, or use SQLite backup tooling.

Recovery after losing every passkey is deliberately local and manual: stop every
instance, make a backup, remove only `auth.sqlite` and its `-wal`/`-shm`
sidecars, restart into visibly open bootstrap mode, and immediately enroll a new
device before exposing the service. This discards authorization, device, and
session state only—not workspace relay databases or history—and is dangerous
while the service is exposed. There is intentionally no hosted service,
federation, remote administrator, recovery code, credential export,
authentication audit analytics, attestation trust policy, or automatic reset.

For the protocol requirements behind these limits, see the official
[SimpleWebAuthn server guide](https://simplewebauthn.dev/docs/packages/server),
[SimpleWebAuthn passkey guidance](https://simplewebauthn.dev/docs/advanced/passkeys/),
[MDN passkey guide](https://developer.mozilla.org/en-US/docs/Web/Security/Authentication/Passkeys),
and [W3C WebAuthn RP ID, origin, and challenge requirements](https://www.w3.org/TR/webauthn-3/).

## Sessions

The Sessions tab uses the workspace tree to choose the base directory
for a new session. Expand or collapse folders with the disclosure buttons, or
use Left/Right while a tree item is focused. Up/Down, Home, and End move through
visible items; Enter or Space selects the focused directory. The selected path
remains highlighted when branches are folded or the catalog is refreshed.

At startup, Gestalt Mobile asks the installed Codex app-server for its available
models. If that request
fails, Mobile tries the installed CLI's `codex debug models` command. Use
**Refresh models** beside the model picker to reload the selected provider's
catalog. New Codex sessions prefer the latest available `sol` release when no supervisor model has been saved. The selected model is
stored with the relay session and shown in managed session entries; in chat,
`/model` lists only models of the session's own provider.

New Codex sessions select the `workspace-git` permission profile by default.
The Gestalt manager installs that named profile in `~/.codex-gestalt/config.toml`;
Mobile passes the selection to app-server as `permissions: "workspace-git"`,
which keeps Git metadata writable without selecting full host access. Other
legacy sandbox choices remain available in the session form. The approval
policy defaults to **Approve everything** (`never`) for new sessions. On the
first startup after upgrading, saved sessions that still use the former
default pair (`workspace-write` with `on-request`) are migrated to the new
defaults. Other explicit policy combinations are preserved.

Use **Open** to read a saved conversation, even while another session is
running in the same workspace. Opening the conversation leaves its writer
inactive. On touch devices, tap the prompt to bring up the keyboard.

Use **Menu → Maintenance → Clean TMP** to remove unused temporary folders
across all known workspaces, including files from closed sessions whose runtimes
have been released. **Save any needed files and uncommitted changes from temporary
checkouts before confirming.** Saved chats remain available. Reopening a session
allocates new temporary storage as needed. Other sessions stay usable during cleanup.
The notification reports removed folders, protected or skipped folders, and any
partial failures. An unavailable workspace or discovery failure means cleanup is
incomplete; the notification does not claim those locations were checked.

Running and open sessions keep their temporary files.
Only one session may run in each canonical selected workspace folder. The
relay checks ownership when you start a session or send a prompt from a saved
conversation. If another session owns the workspace, the conversation stays
open with your draft intact. Stop the running session and choose **Retry send**
to continue. Different selected folders and Git worktrees remain independent.
Agent children belong to their parent session.

**Stop** retains temporary data. **Forget** waits for owned work to stop and
retires its saved entry. When the last known session for that workspace is
forgotten, it deletes the **entire `<workspace>/tmp` directory**, including legacy
output and old lease metadata. Reserve that directory for disposable data.
While other saved sessions remain, workspace scratch is retained until final
Forget. If the only remaining blockers are active borrowers of previously
forgotten sessions, Forget retires the last session and keeps the shared
`tmp` directory. Clean Tmp can remove the borrowed folders after release.
If another known session's
workspace is inside `tmp`, forget that contained session first. New sessions are
blocked throughout cleanup. Unconfirmed shutdown, unsafe paths and deletion
failures retain a retryable entry. Reloading recovers the backend operation's state.

Mobile allocates temporary storage in each selected workspace. The Launcher
validates and forwards that ownership context to managed tools, and Agents uses
it for generated execution files. Standalone CLI and shared service owners use
explicit leases. Cleanup preserves active or uncertain ownership, ambiguous old
folders, and persistent source, Git state, history, authentication, installations,
caches, browser profiles and indexes. It never sweeps the operating system's
temporary directory. See the [shared session scratch contract](docs/session-scratch-contract.md)
and [legacy provenance limits](docs/legacy-scratch-provenance.md) for the complete
allocation, ownership and cleanup rules across all three components.

If an upgrade has removed the Codex rollout for a saved session, the earlier
history may be unavailable. When reconnecting to send a prompt, the relay can
bind a replacement Codex thread while keeping the session and its settings.
Other restore failures leave the saved thread unchanged for a later retry.

The relay keeps SQLite state under the supplied data directory, or
under the root-hashed XDG state directory when `--data-dir` is
omitted. Active durable threads are resumed after a relay restart. A
failed child process is retried with bounded backoff before the
session is marked as requiring attention.

## Mobile recovery

The browser stores the selected session, its replay cursor, and per-session
composer drafts. On a dropped connection it replays retained events; if the
server has pruned the gap, it reloads canonical Codex thread history.

Org-plan attachments are saved with the session in the relay's SQLite database,
including their canonical path and attached state. Explicit plan attachment also
publishes a session-private status file, so helper updates and manual attachments
share the same live tracking. On restart, the relay reloads the current plan and
its progress without starting a Codex writer. Open and saved sessions show **Org
plan attached** and provide **Copy CLI** directly in their action column. Closing
a completed plan clears its attached state while retaining its last-used name.

## File previews

Plan descriptions preserve line breaks and open file or directory references enclosed
in `=equal signs=` in a shared read-only viewer only after a batched metadata check
confirms the path exists. Missing or unchecked references remain inline code. Relative catalog references resolve
from the project directory containing `.gestalt`; session plan references resolve
from the session workspace. Absolute references must remain inside that workspace.
The Git file browser uses the same viewer through its **View** action.

The viewer formats JSON and Markdown, offers the original source, and browses folders
with the existing lazy-loading tree. JSON starts with the first level visible and nested
branches folded; the Folded/Unfolded control toggles all branches, and +/− controls
expand or collapse individual branches. Other UTF-8 text files remain readable as text.
PNG and JPEG links open in the same viewer. Audio and video links in chat or Markdown
open a player with the browser's native controls. Playback depends on the browser's
codec and autoplay support. The original media can be downloaded from the viewer.
Archive and other binary links download directly, as do files beyond the image
preview limit of 10 MiB or the text preview limit of 1 MiB. The viewer does not follow
symbolic links. Markdown previews sanitize markup and do not load embedded images.

## Git

Selecting a workspace in Sessions does not load Git history. Select a repository
in the Git tab to see its branch
divergence, dirty counts, recent commits, and repository actions even when no
relay session exists. Selecting an ordinary directory makes it the destination
for Clone; repositories cannot be clone destinations. After a successful clone,
the catalog refreshes and selects the new repository if it is within the two
visible levels. The folder selected in Git also becomes the base for a new session.

Pull uses `git pull --rebase`. Push is available only for a branch that has an
upstream, is ahead, and is not behind; it never creates an upstream or
force-pushes.

Operation results appear as non-modal notifications. Errors are announced
assertively, successful operations politely, and each notification can be
dismissed with its keyboard-accessible close button.

## Versions and upgrades

When started with `gestalt mobile`, choose **Upgrade** in the header configuration
menu and confirm **Upgrade and restart**. Mobile schedules the manager's detached
`gestalt update-restart mobile` worker, which updates the Mobile package and
restarts Mobile with its saved launch options after a successful update. Running
session processes are interrupted during the restart; saved sessions remain.
The page waits for the new server instance and reloads automatically.

An update failure leaves the existing server running and appears through the
notification system. Inspect `$GESTALT_HOME/update-restart.log` (normally
`~/.gestalt/update-restart.log`) for details. Standalone `gestalt-mobile` launches
have no managed restart descriptor; use the installation commands below instead.

Inspect the executable and registry versions with:

```sh
gestalt-mobile --version
npm view gestalt-mobile version
```

`npx --yes gestalt-mobile@latest` fetches the current release according to npm's
cache rules. Upgrade a global installation with:

```sh
npm install --global gestalt-mobile@latest
```

If startup reports an incompatible Codex protocol, upgrade Gestalt Mobile or
install the Codex CLI version supported by that release. If session startup
fails, first confirm `codex --version` works in the same shell and that Codex is
authenticated. Use `gestalt-mobile --help` to diagnose rejected options without
starting the server.

From a source checkout, maintainers can exercise the installed isolated
`gestalt` profile without touching their normal relay data:

```sh
npm run test:open-profile-smoke
```

The opt-in smoke derives the selected profile's CLI version, creates a
temporary workspace and relay database, then checks normal Open and
missing-rollout replacement. It creates one bounded harmless turn to establish
durable history, deletes only the exact smoke-created Codex threads through the
app-server afterwards, and always removes its temporary state. It reports
`SKIP` when the isolated profile is unavailable.

## Transient model capacity failures

When a Codex root turn ends with `serverOverloaded` or `rateLimitExceeded`,
Mobile waits one minute before attempting to continue the same task with
`Continue.`. Recovery is bounded to two attempts per failure episode and requires
a settled turn, a live writer, reconciled idle agents and no pending interaction.

Autopilot retains its plan and authority checks. Ordinary sessions can recover
with Autopilot off; recovery never enables it. A new user message, interruption,
session stop/release, explicit Autopilot toggle or changed session cancels the
pending continuation. Relay shutdown discards pending ordinary-session retries.
Account usage limits, session budgets, context exhaustion and authorization or
policy failures require intervention and are not automatically retried.

Traces include `session.provider-retry-*` events for ordinary-session recovery,
and `autopilot.provider-*` events for supervised recovery. These retain structured
codes and turn identifiers without provider error prose or task text.

## Control-plane traces

When an existing Chat is selected, the header menu offers **DEBUG**. Its confirmation shows the source session's live identifiers and installed component versions. Confirming captures a redacted JSON trace immediately. Debug creation does not start, steer, resume, or replace the source runtime.

Self DEBUG starts an independent root thread in `~/.gestalt/self-debug`, inheriting the source root's model, reasoning setting, launcher profile, and exact saved skill selection, including disabled skills. It requires the source settings to be available rather than substituting executor defaults. The workspace reuses existing clones of `dyne/gestalt`, `dyne/gestalt-mobile`, and `dyne/gestalt-agents`, or clones missing repositories. Existing clones are never reset or updated automatically.

The Sessions tab retains a **Self DEBUG** section with source identifiers, versions, and a JSON preview link. The diagnostic agent is instructed to ask for missing reproduction details, investigate and test a fix, then request confirmation before opening a pull request or issue through authorized GitHub access. The relay journal retains a rolling 48 hours by default, pruning older session events as new events arrive. Event bursts do not shorten that window. Trace exports include at most the latest 5,000 structural control-plane events and omit free-form conversation and sensitive payload fields; older events within the retention window remain available in the journal.

Export the durable Org Plan, Autopilot, and agent-projection timeline for one relay session without starting the server:

```sh
gestalt-mobile trace <session-id>
gestalt-mobile trace <session-id> --json
```

Use `--cwd <workspace>` to select another workspace state database, or `--data-dir <directory>` when the server uses an explicit data directory. The export excludes chat messages, prompts, model output, and environment values. New checkpoint handoffs share a stable `traceId` across checkpoint persistence, continuation scheduling, control dispatch, turn outcome, and agent projection events. The human format includes bounded diagnoses for missing transitions; JSON is suitable for issue attachments and automated analysis.

Browser receipt is intentionally not inferred from server persistence. A trace that contains `agent.activity.updated` proves the backend projection was journaled, while its diagnostic notes that the browser event cursor is still needed to prove delivery.

## Run from source

```sh
npm ci
npm run build
npm start -- --cwd <relay-root>
```

## Development

Run `npm run check`, `npm test`, `npm run lint`, and `npm run build`.

### Test lanes

Pull requests and pushes to `main` run Quality, the full Vitest suite, and Package
smoke. Package smoke includes a production build, so CI does not build it again
in a separate job. New commits cancel superseded PR runs; main release runs are
not cancelled.

Playwright functional shards, real authentication, visual evidence, and
authorization stress are manual only. They do not run on PRs, pushes, schedules,
or a default manual CI invocation. To opt in, use **Actions → CI → Run workflow**
and select **run_slow_tests**, or run:

```sh
gh workflow run ci.yml --ref YOUR_BRANCH -f run_slow_tests=true
```

Browser tests always use an existing system Chrome installation:

```sh
npm ci
npm run build:client
npm run test:e2e
```

Use the lane commands below for functional, visual-evidence or real-auth tests.
Set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/absolute/path/to/chrome` for a custom
installed executable. All browser lanes use the Chrome channel by default and
fail if Chrome is missing; they never fall back to Playwright's bundled Chromium.
GitHub browser jobs verify the runner's installed Chrome. Run the relevant browser suite
manually when changing browser behavior. The actual CLI/Mobile managed-browser
integration has separate installed-runtime prerequisites and remains opt-in;
see [Managed browser access](docs/managed-playwright.md#manual-integration-tests).

These choices follow successful CI run `37347775035`: browser jobs consumed
483 of 652 total pre-release runner seconds. Removing them from ordinary runs
and removing the redundant 18-second Build job leaves a 153-second baseline
across three jobs instead of nine. These are measured runner durations, not a
guarantee about elapsed time or GitHub's runner allocation queue. The full Vitest
job took 77 seconds and remains in the default gate.

The Vitest CI job also checks out the compatible Agents helper at the immutable
revision recorded in `scripts/test-org-plan-integration.mjs` and runs
`npm run test:org-plan-integration -- <agents-checkout>`. To repeat locally, use a
separate `dyne/gestalt-agents` checkout at that exact revision and pass its path.
The command rejects a missing helper or mismatched revision and proves the
accepted dependency → one root continuation → same-owner resume using the real
helper on a disposable plan. Ordinary unit tests require no network or Agents
checkout; their coordinator case supplies equivalent projection data.

Local aggregate commands remain unchanged: `npm test` runs every Vitest test and
`npm run test:e2e` runs every browser test except the isolated real-auth journey.

- `npm run test:vitest` — all Vitest tests.
- `npm run test:coverage` — all Vitest tests with a V8 JSON summary at
  `coverage/vitest/coverage-summary.json` (the generated directory is ignored).
- `npm run test:e2e:functional` — browser-functional specs, including checks in
  visual-evidence files, excluding the real-auth journey.
- `npm run test:e2e:evidence` — the exhaustive visual/responsive evidence files.
- `npm run test:auth:stress` — the existing multi-process authorization contention
  repetitions.
- `npm run test:e2e:real-auth` — the serial real SimpleWebAuthn browser journey.

Run `npm run test:lanes` to list every lane and fail if a current Vitest or
Playwright spec is unassigned. The evidence files can overlap the aggregate
browser command while lane separation is introduced; no assertions are removed.

Maintainers should follow the [npm release operations guide](docs/releasing.md)
when configuring GitHub, rotating credentials, or recovering a partial release.

## Host-owned test suites

The host test runner is enabled by default. Root supervisors configure suites at
runtime in the session workspace's `.gestalt/host-tests.json` and run them as the
host user, outside the agent shell sandbox, without fingerprint approval or a
restart. See [host test runner](docs/host-tests.md) for configuration, calls,
evidence and the execution boundary. Use `--disable-test-runner` to turn it off.
Serena's own sandbox checks remain in place.

## Copyright and license

Copyright (C) 2026 Dyne.org foundation
Designed by Denis Roio <jaromil@dyne.org>

SPDX-License-Identifier: AGPL-3.0-or-later

Gestalt Mobile is distributed under the GNU Affero General Public License
version 3 or, at your option, any later version. See [LICENSE](LICENSE).
