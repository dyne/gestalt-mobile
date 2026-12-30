# GitHub connection entry

## Choose a method on a standard relay

Open **Configuration → GitHub accounts → GitHub method**. The saved choice applies across this host's workspaces. Start a new session after saving so the shell uses the current settings.

- **Codex GitHub app** uses the app connected to the active Codex login. It cannot sign commits with your GPG key. If a fingerprint is saved, confirm unsigned app commits before saving. The fingerprint remains available for local host commits. Saving a different nonempty fingerprint restores host signing for publication.
- **GitHub CLI (gh auth)** uses the host login. Choose this to publish existing commits or keep host GPG signatures. Save the choice to reveal **Use an existing token** and **Generate token**.
- **Host defaults** keeps the existing host commit path.

Mobile exposes the saved preference through `gestalt_github_route` for agents. The selection grants no repository access. Use a connected app and compatible Gestalt Agents for app publication. The Git panel's native push still requires a Git transport. If exact transport is unavailable, an agent must ask before recreating specific commits. Approving unsigned app commits never authorizes rewriting existing commits.

## Sign in with an existing token

Use the same OS account that runs Mobile. Install GitHub CLI on the host first. To use the host terminal, run `gh auth login --hostname github.com` and choose to paste a token. For authorized Git over HTTPS, `gh auth setup-git --hostname github.com` configures the Git credential helper for that host. SSH remotes use separate credentials.

For browser entry, verify that your HTTPS proxy and monitoring tools do not record request bodies. Only then prefix your normal launch command with `GESTALT_GH_TOKEN_ENTRY=1`. Open the **worker-free setup link** in a clean browser profile and authenticate with your passkey. In **GitHub accounts**, confirm the host login change, choose **Verify passkey to enter token**, paste the token in the hidden field and press **Submit token once**. To disable new browser submissions, restart without that environment variable.

The host runs `gh auth login --hostname github.com --git-protocol https --with-token` with the token on stdin. This may change the active account and Git protocol for other commands under the same OS user. GitHub CLI may fall back to plaintext storage if a keyring is unavailable. Check `gh auth status --hostname github.com` on the host. An environment token such as `GH_TOKEN` or `GITHUB_TOKEN` takes precedence and blocks this login. Fine-grained tokens can have limited compatibility with GitHub CLI. See [GitHub CLI login](https://cli.github.com/manual/gh_auth_login).

## Managed connections

Relays with a private GitHub manager retain its own access rules and existing enrollment flow. Configuration exposes status, verified actor/owner/repository IDs, defaults, repository overrides, read-only diagnostics and expiry reminders. Removing a local connection does not revoke the token on GitHub.

Browser entry requires passkey authentication, the exact configured HTTPS public origin, recent user verification and explicit host admission that the TLS terminator and all request-body instrumentation do not capture bodies. Keep recording, analytics, session replay and browser sharing disabled during entry. Browser extensions and clipboard managers remain a risk. If these conditions cannot be established, use the host prompt.

Normal Mobile sessions retain their installability service worker. For a worker-free session, open the relay URL with `/?private-token-entry=1` in a new isolated browser profile with no existing service-worker registrations, or an isolated profile where service workers are disabled. The opt-in suppresses automatic registration for that page only. It never unregisters an existing worker and does not grant authorization. A normal installed/PWA profile with an existing worker will continue to refuse browser entry. Configuration shows the fallback and setup link.

The form checks the actual controller and registrations before preparing entry and again before transmission. A controller change closes and clears an open entry. Each submission needs a short-lived, single-use, session-bound ticket issued after passkey verification. Token bytes are submitted only as a bounded raw request body, never a URL, management-tool argument, shared client state or browser storage. The password input is cleared before asynchronous submission and destroyed on Configuration tab change, browser tab hiding, page navigation, expiry, close, cancel, success or failure. Hiding the document also cancels pending entry preparation; returning to it never restores a token or ticket. A connection's verified actor and repository scope remain visible after replacement; the host refuses changed principals or broader scope.

Trusted host composition supplies `GitHubHostConnection.management` using the existing manager and repository resolver. For browser entry, compose `createGitHubSecretInput` from `src/server/platform/accounts/github-secret-input.ts`: supply the manager provider's existing non-echoing prompt as its fallback, connect `readSecret` to `createHostGitHubProvider`, and connect `withSecret` through the private `browserInput` capability with `bodyCaptureDisabled: true` only after verifying the deployment. The async-local channel isolates concurrent host requests and clears its byte buffer. No ambient credentials, default native adapter, model-facing management tool or deployment is enabled by these interfaces.

Automated browser tests containing synthetic token input disable traces, videos and automatic screenshots for the entire test, including failures. Matrix screenshots use public metadata and empty forms only. Never enable recording around live token entry.
