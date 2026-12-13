# SakthiAI preview MySQL — 2026 free-tier exit and verified recovery

**Status:** operator runbook / NOT EXECUTED / NO RESTORE PROOF. **Owner approval required for each live step.**

**Related:** [data-preservation issue #46](https://github.com/ssakthivel02/sakthiai-hitech/issues/46), [database-recovery policy](./DATABASE_RECOVERY_READINESS.md), [local recovery rehearsal](./RECOVERY_REHEARSAL.md), [integration gates](./INTEGRATION_RUNTIME_QUALIFICATION.md).

## Purpose and known facts

Aiven's public MySQL free-tier migration documentation and retirement changelog independently confirm that remaining free MySQL services are scheduled to be powered off on **21 December 2026**, with associated data/backups removed and no self-service recovery afterward. Vendor references: https://aiven.io/docs/products/mysql/howto/mysql-free-tier-migration-options and https://aiven.io/changelog/507f8b1b-dd8f-4841-ac4a-940ac492b688 . Treat this as a hard preservation deadline; do not depend on a post-retirement grace period.

Read-only service metadata observed on 8 November 2026:

| Field | Observation |
| --- | --- |
| Existing service | `hitech-preview-mysql` in Aiven project `ssakthivel02-7661` |
| Engine / region | MySQL **8.4.8** / `do-blr` |
| Plan / state | `free-1-1gb` / **POWEROFF** |
| Hosted backup metadata | Listed through 3 November 2026; **no independent export or restore verified** |
| Existing app preview | Render `sakthiai-hitech-preview` suspended, auto-deploy OFF |

The application uses MySQL via Drizzle. A PostgreSQL migration is a code/schema/driver project, not an administrative plan switch. MySQL-to-MySQL is the short-term compatibility-first route. Aiven provider backup metadata is **not** evidence that a usable off-platform copy exists.

**Deadline:** target a privately retained, test-restored export before **1 December 2026**, well ahead of reported retirement. This is a planning target, not an approval to modify the service.

## Shared-service preservation scope — verified 12 November 2026

**P0 correction:** the single Aiven MySQL service is shared by multiple projects. A read-only Aiven service inventory on 9 November listed four existing database names. On 12 November the live project service listing shows the MySQL service **POWEROFF**; this is a state observation, not permission to restart it. The 9 November provider backup metadata included a MySQL backup timestamp `2026-11-09T05:32:47.380313Z`, but there is **no evidence of an independent exported, encrypted and test-restored copy**.

| Database on `hitech-preview-mysql` | Preservation action | Restore acceptance |
| --- | --- | --- |
| `sakthiai_preview` | Required, approved read-only logical export | SakthiAI migration journal/schema, tenant and Creator integrity |
| `kirthiverse_preview` | Required unless its owner documents safe retirement | Independently confirm KirthiVerse schema/lesson/quiz counts and UTF-8/Tamil data |
| `ramaverse_preview` | Required unless its owner documents safe retirement | Independently confirm RamaVerse corpus, provenance and text integrity |
| `defaultdb` | **Unknown contents: inspect ownership and inventory first**; never presume empty/disposable | Document table count and disposition; include in export/restore if it contains project data |

The scope of a service-retirement backup is **every retained user/application database** plus relevant media/object storage, not only the database consumed by the SakthiAI release. Do not claim an entire-service recovery or delete/upgrade the service based solely on a successful `sakthiai_preview` export.

For the shared service, preserve **all retained databases** in a coherent encrypted snapshot and verify the resulting inventory and restore for each database individually; use a separately authorized least-privilege export identity, integrity manifest, independent storage and isolated restore proof. Avoid blanket global MySQL grants, uncontrolled `--all-databases` exports, and dumps to public GitHub runners or artifacts. Coordinate KirthiVerse and RamaVerse lanes with their existing owners/factories; **do not create duplicate issues, repos or migration jobs**. Cross-database consistency matters if services reference one another: a single-database `--single-transaction` snapshot is not proof of a shared atomic snapshot across multiple separate dump invocations. Quiesce writes or plan coordinated snapshot evidence when required.

**Operator go/no-go:** if any retained database lacks an independent export and successful isolated restore, the Aiven MySQL free-tier exit remains **OPEN**. A paid MySQL tier may be a temporary retention bridge but does not replace portable recovery proof.

## Immutable safety requirements

1. No new service, plan upgrade, source/production database write, service power-on, restore, credential change, or Render resume without a separate recorded owner approval. Keep provider generation and deployment OFF.
2. Treat `sakthiai_preview` as the SakthiAI release-inspection target, **not** as the full MySQL service preservation scope. Export each separately approved, verified application database from the shared service; never substitute `sakthiai_production`, connect to an unverified server, or use a guessed name. Do not combine unrelated databases into the SakthiAI migration/restore gate.
3. Never put a database dump, sample row, SQL data, connection string, access key, backup key, private bucket listing, account email, or service credential into this public repository, GitHub issues, CI logs or public artifacts.
4. Use a **read-only export account** with the minimum SELECT/SHOW VIEW/TRIGGER/EVENT/SHOW ROUTINE grants actually required by the dump. Do not grant DROP or schema-changing privileges. Preserve TLS certificate verification and check the endpoint host.
5. Record exact source/target service identities out of band. Refuse to run if identities, backup integrity, target isolation, owner permission or TLS checks are unknown.
6. Keep the existing Aiven service and hosted backups unchanged until a separately verified recovery copy exists. Do not automate deletion after export.

## A — Before connecting to the running service (historical power-on controls retained)

### Network-exposure gate before any recovery power-on

The 21 Nov 2026 read-only Aiven metadata shows the powered-off service's configured IP filter currently includes both `0.0.0.0/0` and `::/0`. This is a broad network allowlist. It is **not evidence of unauthenticated access**, and the service is currently POWEROFF, but it is not an acceptable default assumption for a controlled export window.

Before any separately authorized power-on:
- obtain explicit owner/security approval for the intended network path;
- restrict ingress to the minimum approved export-client source(s), private network, or another provider-supported controlled access path **before exposing the running database**;
- preserve TLS identity verification and least-privilege export credentials;
- record the temporary access-control change and rollback plan privately;
- restore the approved secure posture after the export window.

Do **not** power on first and rely on password authentication alone while the broad allowlist remains configured. Any IP-filter change is itself a live infrastructure mutation and requires separate `AUTHORIZE_AIVEN_ACTION` / owner approval; this runbook does not execute it.


- [ ] Owner authorizes a limited power-on/export window and cost/plan boundaries.
- [ ] Record the current Aiven plan, state, region, MySQL version, expected database and latest provider backup timestamp privately; confirm the provider-managed backup still exists.
- [ ] Privately inventory every database on the shared MySQL service, confirm each project owner and preservation/retirement decision, and explicitly include any retained `defaultdb` data.
- [ ] Confirm `sakthiai-hitech-preview` remains **suspended** and cannot write during the snapshot.
- [ ] Choose a private encrypted off-platform backup destination (and separate retained encryption key); establish access, retention period and available space.
- [ ] Select a current MySQL 8.4-compatible client installed on a controlled operator machine. Do not use a public GitHub runner.
- [ ] Prepare a dedicated read-only Aiven export principal, TLS root CA and a protected client option file. Host/port, account password and CA path must be captured outside Git.
- [ ] Record application schema journal identity, source snapshot instant and any objects that cannot be exported transactionally; account for concurrent DDL and non-InnoDB tables.

No backup is complete merely because an Aiven dashboard shows a timestamp.

## B — Encrypted, controlled shared-service export (operator-only; NOT EXECUTED)

**Authoritative procedure:** use the exact vetted `scripts/aiven-export-shared-mysql.sh` from PR #48 after all private security and owner approvals are recorded. The historical single-database plaintext-staging example has been retired: **never write an unencrypted SQL or gzip dump to disk** as a shortcut. A directory named `encrypted-workspace` does not prove encryption. The helper streams one four-database InnoDB snapshot through `mysqldump | gzip | age`, so only age ciphertext is written to its operator-controlled destination; it also writes a SHA-256 manifest. Do not run it on GitHub Actions, a shared/public runner, or a general-purpose cloud workspace.

### Preflight (all gates must be independently verified)

- Obtain approval for exactly one coordinated export window across SakthiAI, KirthiVerse, and RamaVerse, preserving `defaultdb` until its contents and ownership are established. Prevent concurrent DDL/writes during the snapshot; determine whether non-InnoDB tables need separate handling. `--single-transaction` cannot make nontransactional engines or concurrent DDL atomic.
- On Aiven, restrict source IP allowlists to the authorized operator route **without breaking existing required clients**. Verify the actual service host, port, server certificate and CA using TLS `VERIFY_IDENTITY`. The current `0.0.0.0/0` and `::/0` are not a secure default.
- Provision and verify a dedicated **custom-privilege** export identity; never use `avnadmin` or default administrator grants. Confirm effective `SHOW GRANTS` and necessary object privileges out of band. Do not put credentials, SQL data, sample rows or keys in this public repository.
- On an approved private Linux/WSL2 machine, install and version-check a compatible MySQL 8.4 `mysqldump`, `age`, `gzip` and `sha256sum`. Prepare an operator-owned mode-0600 `MYSQL_CLIENT_CNF` file, with one `[client]` group, verified `host`, `port` (if required), `user`, `password`, `ssl-ca`, and `ssl-mode=VERIFY_IDENTITY`. The helper rejects extra option groups, included files, duplicate keys and unsafe settings. It additionally requires an **unquoted, unescaped simple username**, rejecting even a quoted `avnadmin` or `root` value; MySQL interprets quotes/escapes before authentication. It calls MySQL with `--defaults-file` first and `--no-login-paths` to prevent inherited credential overrides (see [MySQL 8.4 option-file rules](https://dev.mysql.com/doc/refman/8.4/en/option-file-options.html)).
- Validate an `AGE_RECIPIENTS_FILE` containing an authorized **public** recipient. Store and back up the corresponding private decryption identity independently of the ciphertext. Select an operator-owned mode-0700 `CIPHERTEXT_OUTPUT_DIR` on appropriate private storage with enough free capacity; arrange secure transfer to independent off-Aiven storage.

Once a separately approved operator has verified the above **in their private environment**, set the documented manual approval attestations `APPROVED_EXPORT_WINDOW`, `SECURE_SOURCE_NETWORK_VERIFIED`, `READ_ONLY_USER_VERIFIED`, `SOURCE_WRITES_QUIESCED`, `CONFIRM_SOURCE_PROJECT`, `CONFIRM_SOURCE_SERVICE`, and `CONFIRM_DATABASE_SET`, plus the three private file/directory paths. Use the command in the vetted helper's private operator instructions. Attestation environment variables alone are **not** proof that the network, grants or approvals are actually correct.

### Required acceptance evidence (private, not GitHub)

1. Confirm a successfully completed encrypted four-database export with exit status 0, a nonempty `.sql.gz.age` file and its SHA-256 manifest. Inspect errors for omitted routines/events/triggers and fail closed instead of silently broadening privileges.
2. Move ciphertext to a separately controlled destination outside Aiven and the operator's machine. Verify stored SHA-256, private-key recoverability and approved custody/retention. A digest alone does not prove the dump can be read, decrypted or restored.
3. On a separately authorized **empty isolated MySQL 8.4 target**, restore ONLY with `scripts/aiven-restore-guarded.sh` (never `age -d | gunzip | mysql`: that streams unverified plaintext into the server; see *Signed bundle and guarded restore* below); validate restore status and compare all four source database inventories, migration journals, table/row counts, keys, routines, events, triggers and UTF-8/Tamil sample values. Do not restore into the shared Aiven source or any production service.
4. Validate referenced images, audio, video, and other object-store assets **separately** from SQL. Capture RPO/RTO, rollback path and operator signoff. If any retained database or required object fails, recovery remains **NO-GO**.

**Status:** No authenticated live Aiven export or actual recovery drill has occurred through this runbook. Offline CI verifies the script's control flow only. Until a privately verified off-platform copy and isolated restore exist, issue #46 remains OPEN/P0.

## C — Independently verify recovery in an isolated target

1. Obtain separate approval for a **disposable, isolated scratch MySQL service**. Never restore over the current Aiven preview or any production database. Require a clearly named, empty scratch instance with independent TLS and scoped importer access.
2. Verify the scratch endpoint's identity in a separate connection profile and confirm the target has no valuable existing data.
3. Restore the approved export into the scratch instance only; the `--databases` dump includes the source database name, so the scratch service must be isolated. Do not edit or replay SQL until this is approved.
4. Validate a full restore exit code and compare the migration journal (ordered IDs and hashes), table/view/routine/trigger/event inventory, per-table row counts, key constraints, and representative UTF-8/Tamil text values against source-side **private** evidence.
5. Run read-only application-domain smoke tests against the scratch target using temporary authorized identities; verify workspaces/projects, Creator entities and durable task/budget state are preserved.
6. Verify media artifacts **separately** from database contents: inventory S3-compatible objects referenced by storage keys and compare object size/digest where supported. SQL-only recovery does not reconstruct images, audio or video.
7. Record a tested restore time, observed RPO/RTO, failures and approved rollback path. An incomplete or diverging restore means **NO-GO**.
8. Keep the restored target isolated. Switching the Render application to it requires a separately authorized release plan.

Do not use the local MariaDB recovery rehearsal as proof that the managed MySQL 8.4 export is restorable.

## D — Hosting decision

**Preferred minimum-change path:** a MySQL 8.4-compatible managed instance, restoring the tested export and object storage. Compare actual capacity, TLS/CA, region, backups/PITR, access isolation and monthly cost before deciding.

**Temporary bridge:** a separately approved paid Aiven MySQL plan on the existing service, only after confirming provider policy, preservation terms and cost. An upgrade alone is not an independent backup.

**Deferred migration:** PostgreSQL, after assessing Drizzle schema dialect, SQL migrations, drivers, query semantics, full-text search, transactional and charset differences, and running application regression tests. Do not use it as an emergency one-click switch.

## E — Final evidence and stop/go

- [ ] Reported deadline and the affected service independently confirmed.
- [ ] Every retained database on `hitech-preview-mysql` (SakthiAI, KirthiVerse, RamaVerse, and `defaultdb` if it contains retained data), plus associated object-storage data, has an **approved encrypted independent export** or documented verified disposition.
- [ ] Shared-service encrypted export, independent ciphertext copy and SHA-256 manifest are verified, and actual decrypt/decompress and isolated restore checks pass.
- [ ] Scratch restore **actually succeeds** and schema/data/journal comparisons pass.
- [ ] Media/object recovery is separately tested or explicitly documented as a blocking gap.
- [ ] Recovery runbook and new database hosting plan approved.
- [ ] A later exact-head application rollout passes `/releasez`, `/healthz`, `/readyz` and authenticated Creator tests before release.
- [ ] Old service shutdown is separately approved only after the new path works.

**Current conclusion (12 November 2026):** documentation and read-only Aiven inventory only. Both project Aiven services are currently reported `POWEROFF`; no independent export or restore has been verified for any of the shared MySQL databases. The data-preservation task is **OPEN/P0**. This runbook change does not power on, export, restore, change a plan, or authorize paid operations.


## Read-only provider checkpoint — 21 November 2026

A fresh **read-only** Aiven inspection was performed without powering on the service, connecting to MySQL, reading SQL, changing credentials, creating a service, upgrading a plan, or incurring provider spend.

Observed provider metadata:
- service `hitech-preview-mysql` remains **POWEROFF**;
- plan remains `free-1-1gb` with reported plan price **USD 0**;
- engine metadata remains MySQL **8.4.8** in `do-blr`;
- the provider still lists `defaultdb`, `kirthiverse_preview`, `ramaverse_preview`, and `sakthiai_preview`;
- three non-incremental managed backup records are currently listed, at approximately **278 MB** each, with backup timestamps on **9 Nov 2026** and **13 Nov 2026** (two snapshots on 13 Nov);
- TLS mode in provider connection metadata remains required.

This supersedes the older statement that hosted backup metadata was only observed through 3 November. It **does not** upgrade the recovery status: provider backup listings are still not an independently exported copy, and no restore/readback has been attempted or proven. The service is powered off, so this checkpoint deliberately did not query table counts, dump content, backup internals, or application data.

**P0 status remains OPEN.** The safe next step still requires separate owner authorization for a controlled source-read/export window (or another provider-supported, independently restorable export path), encrypted off-platform custody, and an isolated scratch restore with schema/data checks. Do not power on or upgrade solely because newer managed backup metadata exists.

## Read-only provider checkpoint — 29 November 2026

**Live Aiven service metadata only:** both `hitech-preview-mysql` and the separate `sakthiai-preview` PostgreSQL service are **RUNNING**. MySQL remains on `free-1-1gb`, engine 8.4.8, cloud `do-blr`; all four named databases remain listed. The MySQL provider-managed backup record includes timestamp `2026-11-29T13:40:38.925176Z` (approximately 278 MB). This is **not an independent logical backup** or proof that all databases or media can be restored.

**Export security blockers:** current MySQL service lists only the primary `avnadmin` user and network filters `0.0.0.0/0` and `::/0`. A running service with broad network allowlists is not ready for a least-privilege, controlled export. Obtain authorization and create/verify a restricted operator network path, verified CA/TLS identity, and a dedicated read-only account before any MySQL connection. Neither the Aiven connector nor hosted-backup metadata can produce the required independent logical dump.

**New non-executed helper:** `scripts/aiven-export-shared-mysql.sh` is an operator-controlled Bash script for a single shared InnoDB snapshot of all four named databases using `mysqldump --single-transaction | gzip | age`; compressed SQL is encrypted **in the pipeline** before being written to the destination. It uses a protected, operator-owned MySQL options file, public age recipient file, strict source/approval preflight checks and a partial-file cleanup trap. It refuses `avnadmin`/root. Offline tests with mock commands passed approval refusal, simulated export, administrator rejection and encryption-failure cleanup. **The actual dump/encryption toolchain has not been exercised against Aiven.** Use the separate private operator notes to prepare paths/recipients; do not store credentials or the private decryption key in GitHub.

**Status remains OPEN / P0:** no off-Aiven export, off-provider encrypted custody, isolated MySQL restore, four-database schema/row comparison or referenced S3 media inventory has been verified. A service power-on is **not** approval for any of those operations. Obtain a coordinated, explicitly authorized preservation window across SakthiAI, KirthiVerse and RamaVerse. Do not upgrade a paid plan, migrate, delete, or treat CI success as portable-recovery evidence.

## Signed bundle and guarded restore (Phase XL-A, 13 December 2026)

**Why:** an age archive plus an unsigned `.sha256` is forgeable by anyone holding the public recipient (demonstrated: a forged `DROP DATABASE` archive with a matching checksum was accepted). Exports now produce a bundle: `<name>.sql.gz.age`, `.manifest.json.age` (sensitive manifest, age-encrypted), `.envelope.json` (archive/manifest filename, size, SHA-256, recipient digest) and `.envelope.json.sig` (detached Ed25519, namespace `sakthiai-recovery`).

**Trust anchors are operator-held, never inside the bundle** (`RECOVERY_TRUST_FILE`, `format: sakthiai.recovery-trust/v1`): Aiven project/service, exact endpoint host:port, SHA-256 of the pinned CA, the four approved databases, minimum age recipients (>=2, one escrow), and the signer principal with an `allowed_signers` file. The signing key (`SIGNING_KEY_FILE`) must be a different key from every age identity and must live on the export host only for the export window.

**Export gates (evidence, not env flags):** client config bound to the trusted endpoint and CA bytes; real TLS session cipher observed; `SHOW GRANTS` must be exactly `SELECT, SHOW VIEW, TRIGGER, EVENT` on each of the four databases plus global `SHOW_ROUTINE` (no grant option, no extras); every base table must be InnoDB; schema+content fingerprints before and after the dump must be identical (writes/DDL during the window abort the run); scripts must come from a clean git checkout whose commit SHA is bound into the manifest. Object-storage inventory is bound when `OBJECT_INVENTORY_FILE` is supplied; otherwise the manifest records `NOT_PROVIDED` and assets are NOT verified.

**Restore gates (`aiven-restore-guarded.sh`)**, in order: explicit authorisation; signature verified against the trust file; archive size/SHA-256 vs signed envelope; manifest decrypted and bound to project/service/endpoint/databases; target identity (`@@server_uuid` supplied independently by the operator, != source, not an Aiven host, event scheduler OFF, not read-only/replica, no existing application databases, series >= source); full age authentication; `gzip -t`; static SQL scan (dangerous statements, smuggled statements, trailer present, exactly the four `CREATE DATABASE`s); import from the verified file; fingerprint comparison with the signed fingerprint. `restore-result.json` says `recoverable:true` only after the last step; every other outcome, including SIGKILL, leaves `recoverable:false`.

**Limits (stated, not hidden):** target egress blocking is an operator attestation (`TARGET_EGRESS_BLOCKED=YES`) backed by the static scan, not a verified network control; a SIGKILLed restore leaves its 0700 temp directory (use a tmpfs/ephemeral `RESTORE_TMPDIR`); GEOMETRY/vector columns fail closed (unsupported by the content fingerprint); the quiesce check proves *no observed change*, not that writers were disabled; `lower_case_table_names`, collation and generated-expression text may legitimately differ across server versions and are reported as *version notes* only for the version-sensitive categories.

**Qualification:** `scripts/recovery/failure-injection.sh` is the genuine matrix (real mysqld pair, TLS `VERIFY_IDENTITY`, age, Ed25519). Mock-only unit tests give no compatibility credit.
