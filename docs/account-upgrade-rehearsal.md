# Account upgrade and rollback rehearsal

Run `npm run test:accounts:upgrade -- --evidence-dir ABS` from this checkout.
`ABS` must be a task directory below the session workspace's `tmp/`. The rehearsal
requires sibling `gestalt` and `gestalt-agents` checkouts with the historical
commits named in the script. It does not install plugins or modify live homes.
Each run retains exact historical source archives, disposable databases,
read-only synthetic legacy fixtures, source identities and a timestamped report.

The source compatibility matrix executes old and current manager environment
builders, relay SQLite and passkey adapters, and isolated Org Plan executor
profile generation. It repeats profile generation and checks missing and old
host refusal under both instruction versions. It does not
establish installed binary adoption or native credential isolation. Original
API-key, gh, SSH, passkey, signing identity and model settings remain unchanged.
Only a disposable copy of the old relay database is migrated.

Before a real upgrade, stop every old relay and consumer of its database. A
cached session in an already running old process cannot be revoked retroactively
by a schema migration. Back up the private database and settings using the
operator's existing secure backup procedure. Keep legacy authentication and
managed enrollment separate; a registry entry or directory never imports a
legacy login or proves isolation.

Managed session rows use the private `codex-managed-v1` provider discriminator.
The current relay validates their durable account binding before returning a
Codex session. The historical relay rejects that provider, retaining access to
legacy sessions without offering managed histories for resume. Migration fences
existing managed and uncertain rows atomically with the writer fence. Database
triggers reject old inserts and upserts before they can change the thread,
workspace or settings. The rehearsal injects a real SQLite failure during this
migration and checks rollback and restart. Keep consumers stopped after a failed
migration until the failure is repaired or the secure legacy backup is restored.
This is a compatibility fence for cooperative
relay readers, not a boundary against arbitrary SQL or same-user filesystem
access. It does not authorize running old and new consumers concurrently.

Failed Forget operations and invalidation tombstones already suppress normal
session updates with `RAISE(IGNORE)`. Their managed rows still need the old-reader
discriminator. Under the same immediate write transaction, migration temporarily
removes only those two update fences, tags eligible rows, restores their canonical
predicates and checks that no eligible `codex` row was silently skipped before
committing. An exception restores both rows and trigger definitions. Existing
insert, deletion and unrelated guards remain active; another silent-ignore
trigger makes migration fail instead of publishing an incomplete fence.

On rollback, use the original legacy settings and login. Managed histories stay
reserved for a compatible relay and host; never relabel them as legacy, copy
their authentication or transplant their threads. A missing registry file,
configured marker, host or vault must fail closed. Metadata recovery must retain
the same installation and account authority; restoring metadata alone cannot
restore or authorize a credential. The rehearsal tests interrupted SQLite and
registry initialization, repeated migration/reopen, deny-only host rollback and
the stock vault's unavailable state. Ordinary Vitest regressions cover the
production persistence fence, legacy rollback, managed workspace admission and
migration interruption without requiring sibling source checkouts.

A separate synthetic admission exercises the manager's actual account lifecycle
and protected authority modules with persisted synthetic vault primitives. It
enrolls a synthetic principal, loses its credential slot, restarts, denies the
old relay binding and restored slot bytes, then explicitly reauthenticates the
same principal with advanced credential generation and epoch. Complete loss of
protected authority retires the old account reference; explicit fresh enrollment
gets a new reference and cannot rebind the old thread. This verifies the source
contract and does not prove a protected native service exists.

Native protected vault loss and recovery, managed credential enrollment, native
macOS and Windows isolation, installed upgrade paths and live provider outcomes
remain open verification gates. The stock host has no admitted native vault or
isolation backend, so this rehearsal does not enable managed mode. Synthetic
fixtures and source-level success cannot close those gates.
