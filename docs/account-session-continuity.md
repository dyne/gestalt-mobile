# Account choice and session continuity

New managed sessions require an explicit account choice in Mobile. The selected
opaque account reference goes to the trusted host; a later default change cannot
retarget it. Existing bindings remain pinned. Sign-in, quota readings, default
selection and a model catalog do not independently authorize execution.

At a usage limit, Mobile offers waiting on the original account. It offers an
independent session only when the private host reports eligible accounts for the
current source episode. Creation requires another policy check and explicit user
confirmation. The optional `IndependentSessionHost.create` port must atomically
revalidate the source association, allowed purpose, target account, provider and
workspace policy while reserving a fresh binding. Missing or unknown capability
means denied. The current stock M manager does not supply this capability; this
change enables no native adapter or installed managed mode.

An independent request cannot request replacement/handoff. It starts a fresh
thread without copying a transcript, Org Plan, queued turn or automatic
continuation. The original account, history and execution state are unchanged.
Shared workspace files can still disclose information to a newly authorized
session; this is not a filesystem isolation promise. Busy workspace admission
continues to reject creation instead of closing the original session.

## Provider constraints checked 2026-12-26

- [Authentication](https://developers.openai.com/codex/auth/): ChatGPT and API-key
  sign-in have different billing and workspace/data-policy controls. Managed
  ChatGPT accounts do not replace legacy API-key sign-in.
- [App-server protocol](https://developers.openai.com/codex/app-server): starting,
  resuming and forking threads are distinct operations. Provider mismatch can
  prevent resume. This is not a guarantee of thread portability between accounts;
  Mobile does not transplant a thread or substitute an account on resume.
  The authentication section limits legacy app-server authentication to local or
  open-source applications, excludes commercial or hosted services, and recommends
  migration to Sign in with ChatGPT. This change introduces no authentication mode.
- [Shared usage limits](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits):
  current plans can share allowance across ChatGPT and Codex. Provider-supported
  options include waiting and eligible credits; limits and spending controls
  remain applicable.
- [European Terms of Use](https://openai.com/policies/terms-of-use/): credentials
  must not be shared and rate limits/restrictions must not be circumvented.
  An independent session is for separately permitted work, never quota rotation.

The provider documents do not establish native installation readiness. Positive
independent-session tests use a synthetic trusted host; they do not prove live
account portability, sign-in or permission to bypass usage limits.
