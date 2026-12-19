#!/usr/bin/env bash
# Guarded restore of a signed SakthiAI shared-MySQL bundle into an INDEPENDENTLY VERIFIED, EMPTY,
# DISPOSABLE MySQL server. Never restores into the source or any production service.
#
# Order of operations (every step fails closed; nothing is imported unless ALL earlier steps pass):
#   1 authorisation + static gates      2 detached-signature verification against the trust file
#   3 ciphertext size/SHA-256 binding   4 manifest decrypt + binding to trust anchors
#   5 target identity/emptiness/events  6 FULL authenticated decrypt to protected temp file
#   7 gzip -t (complete integrity)      8 gunzip to protected temp file + static SQL scan
#   9 import from the verified FILE (never a live decrypt pipe)   10 fingerprint comparison
# `recoverable:true` is written ONLY after step 10 passes. Anything else leaves recoverable:false.
set -Eeuo pipefail
set -o noclobber
umask 077

fail() { printf 'RESTORE_FAIL: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "Required tool missing: $1"; }

[[ "${RESTORE_AUTHORIZED:-}" == 'YES-RESTORE-INTO-DISPOSABLE-TARGET' ]] || fail 'Explicit restore authorisation not given.'
: "${RECOVERY_TRUST_FILE:?}" "${BUNDLE_ARCHIVE:?path of the downloaded <name>.sql.gz.age (sidecars .envelope.json/.envelope.json.sig/.manifest.json.age beside it)}" \
  "${AGE_IDENTITY_FILE:?}" "${RESTORE_TARGET_CNF:?}" "${EXPECTED_TARGET_SERVER_UUID:?independently obtained target @@server_uuid}" \
  "${RESTORE_RESULT_DIR:?}"
[[ "${TARGET_EGRESS_BLOCKED:-}" == 'YES' ]] || fail 'Operator must attest the disposable target has no outbound network (attestation only; static scan also applies).'
dbs='sakthiai_preview,kirthiverse_preview,ramaverse_preview,defaultdb'

for f in "$RECOVERY_TRUST_FILE" "$AGE_IDENTITY_FILE" "$RESTORE_TARGET_CNF"; do
  [[ -f "$f" && ! -L "$f" ]] || fail "Not a regular non-symlink file: $(basename -- "$f")"
done
for f in "$AGE_IDENTITY_FILE" "$RESTORE_TARGET_CNF"; do
  [[ "$(stat -c %a "$f")" == 600 && "$(stat -c %u "$f")" == "$(id -u)" ]] || fail "Secret file must be 0600 and owned by the operator: $(basename -- "$f")"
done
archive="$BUNDLE_ARCHIVE"
[[ -f "$archive" && ! -L "$archive" ]] || fail 'Archive missing or not a regular file.'
for bin in mysql age gzip gunzip sha256sum stat python3 ssh-keygen mktemp; do need "$bin"; done

script_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
tool="$script_dir/recovery/recovery_tool.py"
py() { python3 -I "$tool" "$@"; }

mkdir -p -m 700 -- "$RESTORE_RESULT_DIR"
[[ ! -L "$RESTORE_RESULT_DIR" && "$(stat -c %a "$RESTORE_RESULT_DIR")" == 700 ]] || fail 'Result dir must be a private 0700 directory.'
# Serialize result publication and restoration for this result directory.
# The descriptor remains open until process exit, including failure cleanup.
# Never unlink the lock file: another process could otherwise lock a new inode.
[[ "$(stat -c %u "$RESTORE_RESULT_DIR")" == "$(id -u)" ]] || fail 'Result directory must belong to the operator.'
need flock
lock="$RESTORE_RESULT_DIR/.restore.lock"
[[ ! -L "$lock" && ( ! -e "$lock" || -f "$lock" ) ]] || fail 'Unsafe restore lock file.'
exec 9>> "$lock"
flock -n 9 || fail 'Another restore attempt holds this result directory lock.'
result="$RESTORE_RESULT_DIR/restore-result.json"
write_result() { # state recoverable detail
  local tmp; tmp="$(mktemp -p "$RESTORE_RESULT_DIR" .result.XXXXXX)"
  python3 -I -c 'import json,sys; print(json.dumps(dict(state=sys.argv[1], recoverable=sys.argv[2]=="true", detail=sys.argv[3], utc=sys.argv[4], attempt_id=sys.argv[5], expected_target_uuid=sys.argv[6], archive_sha256=sys.argv[7] or None)))' \
    "$1" "$2" "$3" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$attempt_id" "$EXPECTED_TARGET_SERVER_UUID" "${archive_sha256:-}" >| "$tmp"
  mv -f -- "$tmp" "$result"
}
# A previous run that died mid-way leaves IN_PROGRESS/FAILED: it can never be read as recoverable.
attempt_id="$(python3 -I -c 'import uuid; print(uuid.uuid4())')"
archive_sha256=''
write_result IN_PROGRESS false 'restore started'

# Protected temp storage: private dir, never world-readable, always removed.
tmp_root="${RESTORE_TMPDIR:-${TMPDIR:-/tmp}}"
work="$(mktemp -d -p "$tmp_root" recovery-restore.XXXXXX)"
chmod 700 "$work"
[[ "$(stat -c %u "$work")" == "$(id -u)" && "$(stat -c %a "$work")" == 700 ]] || fail 'Could not create protected temp dir.'
import_started=0; created_dbs=0
cleanup() {
  local rc=$?
  if [[ $rc -ne 0 ]]; then
    if [[ $import_started -eq 1 ]]; then
      # Remove ONLY the four databases this run created on the verified-empty target.
      for d in sakthiai_preview kirthiverse_preview ramaverse_preview defaultdb; do
        HOME="$work" MYSQL_TEST_LOGIN_FILE=/dev/null mysql --defaults-file="$RESTORE_TARGET_CNF" ${nlp[@]+"${nlp[@]}"} -e "DROP DATABASE IF EXISTS \`$d\`" >/dev/null 2>&1 || true
      done
    fi
    write_result FAILED false "restore aborted (exit $rc); target cleaned best-effort; NOT recoverable"
  fi
  rm -rf -- "${work:?}"
  exit $rc
}
trap cleanup EXIT
trap 'exit 130' INT TERM HUP

nlp=()
help_text="$(mysql --help 2>/dev/null)" || fail 'mysql --help failed.'
[[ "$help_text" == *'--no-login-paths'* ]] && nlp=(--no-login-paths)

# Snapshot the encrypted archive and sidecars into operator-private storage.
# Verification and decryption must consume the same private archive.
bundle_dir="$work/bundle"
mkdir -m 700 -- "$bundle_dir"
private_archive="$bundle_dir/$(basename -- "$archive")"
for suffix in '' .envelope.json .envelope.json.sig .manifest.json.age; do
  [[ -f "$archive$suffix" && ! -L "$archive$suffix" ]] || fail 'Bundle member missing or unsafe.'
  cp -- "$archive$suffix" "$private_archive$suffix" || fail 'Could not stage private bundle.'
  chmod 400 -- "$private_archive$suffix"
done
archive="$private_archive"

# 2-4: signature FIRST (before any decrypt/SQL), then ciphertext binding, then manifest bindings.
py verify-bundle --trust-file "$RECOVERY_TRUST_FILE" --bundle-prefix "$archive" --archive "$archive" \
   --age-identity "$AGE_IDENTITY_FILE" --workdir "$work" || fail 'Bundle verification failed (signature/binding). No SQL executed.'

archive_sha256="$(sha256sum -- "$archive")"
archive_sha256="${archive_sha256%% *}"
[[ "$archive_sha256" =~ ^[0-9a-f]{64}$ ]] || fail 'Invalid verified archive digest.'

src_uuid="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["source_server_uuid"])' "$work/source-facts.json")"
src_series="$(python3 -I -c 'import json,sys;print(json.dumps(json.load(open(sys.argv[1]))["source_series"]))' "$work/source-facts.json")"
src_lctn="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["lower_case_table_names"])' "$work/source-facts.json")"
src_host="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["source_host"])' "$work/source-facts.json")"

# 5: independent target verification BEFORE decrypting the archive.
py target-check --defaults-file "$RESTORE_TARGET_CNF" --expected-uuid "$EXPECTED_TARGET_SERVER_UUID" \
   --source-uuid "$src_uuid" --source-series "$src_series" --source-lctn "$src_lctn" --source-host "$src_host" \
   || fail 'Restore target rejected (identity/occupied/events/source endpoint). No SQL executed.'

# 6: fully authenticate + decrypt to a protected FILE. age only exits 0 after every STREAM chunk
# (including the final one) authenticated, so a truncated/corrupt archive can never reach step 9.
age -d -i "$AGE_IDENTITY_FILE" -o "$work/dump.sql.gz" "$archive" || fail 'Decryption/authentication failed (corrupt, truncated or wrong identity). No SQL executed.'
# 7: complete gzip integrity BEFORE any decompressed byte is used.
gzip -t -- "$work/dump.sql.gz" || fail 'gzip integrity check failed. No SQL executed.'
# 8: decompress to file and statically scan.
gunzip -c -- "$work/dump.sql.gz" > "$work/dump.sql" || fail 'Decompression failed. No SQL executed.'
rm -f -- "$work/dump.sql.gz"
py scan-sql --sql "$work/dump.sql" --databases "$dbs" || fail 'Static SQL scan rejected the dump. No SQL executed.'

# 9: import from the verified file. mysql aborts on the first error (no --force).
import_started=1
HOME="$work" MYSQL_TEST_LOGIN_FILE=/dev/null mysql --defaults-file="$RESTORE_TARGET_CNF" ${nlp[@]+"${nlp[@]}"} \
  --binary-mode --local-infile=0 --default-character-set=utf8mb4 --init-command='SET SESSION foreign_key_checks=1, SESSION sql_mode=DEFAULT' \
  < "$work/dump.sql" || fail 'SQL import failed; aborted at first error.'
rm -f -- "$work/dump.sql"

# 10: fingerprint the restored target in one consistent snapshot and compare to the SIGNED expectation.
ev_state="$(HOME="$work" MYSQL_TEST_LOGIN_FILE=/dev/null mysql --defaults-file="$RESTORE_TARGET_CNF" ${nlp[@]+"${nlp[@]}"} -N -B -e 'SELECT @@global.event_scheduler')" || fail 'Could not re-read event scheduler state.'
[[ "$ev_state" == 'OFF' ]] || fail 'Event scheduler changed during restore.'
py snapshot --defaults-file "$RESTORE_TARGET_CNF" --databases "$dbs" --out "$work/fp-restored.json" || fail 'Post-restore fingerprint failed.'
py compare --expected "$work/expected-fingerprint.json" --actual "$work/fp-restored.json" --report "$RESTORE_RESULT_DIR/compare-report.json" \
  || fail 'Restored data does NOT match the signed source fingerprint.'

import_started=0
write_result VERIFIED true "all four databases match the signed fingerprint (snapshot $(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["snapshot_id"][:16])' "$work/source-facts.json"))"
printf 'Restore VERIFIED into disposable target. recoverable=true recorded in %s\n' "$result"
