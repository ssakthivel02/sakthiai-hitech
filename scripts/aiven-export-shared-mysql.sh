#!/usr/bin/env bash
# SakthiAI/KirthiVerse/RamaVerse shared Aiven MySQL encrypted export helper.
# Operator-controlled only. No live execution without approval, read-only identity,
# verified TLS, source-network restrictions, quiet DDL and private encryption key.
set -Eeuo pipefail
set -o noclobber # Never redirect a dump into an existing partial file.
umask 077

fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || fail "Required operator tool missing: $1"; }

# Do not connect until all independent operator approvals are explicitly set.
[[ "${APPROVED_EXPORT_WINDOW:-}" == 'YES' ]] || fail 'Source service export window not approved.'
[[ "${SECURE_SOURCE_NETWORK_VERIFIED:-}" == 'YES' ]] || fail 'Restricted source network and TLS posture not verified.'
[[ "${READ_ONLY_USER_VERIFIED:-}" == 'YES' ]] || fail 'Dedicated least-privilege export user not verified.'
[[ "${SOURCE_WRITES_QUIESCED:-}" == 'YES' ]] || fail 'DDL/writes not confirmed quiesced for shared snapshot.'
[[ "${CONFIRM_SOURCE_PROJECT:-}" == 'ssakthivel02-7661' ]] || fail 'Unexpected Aiven source project.'
[[ "${CONFIRM_SOURCE_SERVICE:-}" == 'hitech-preview-mysql' ]] || fail 'Unexpected Aiven source service.'
[[ "${CONFIRM_DATABASE_SET:-}" == 'sakthiai_preview,kirthiverse_preview,ramaverse_preview,defaultdb' ]] || fail 'Database inventory/scope not explicitly confirmed.'

: "${MYSQL_CLIENT_CNF:?Set MYSQL_CLIENT_CNF to a verified private MySQL client option file}"
: "${AGE_RECIPIENTS_FILE:?Set AGE_RECIPIENTS_FILE to an independently verified age recipients file}"
: "${CIPHERTEXT_OUTPUT_DIR:?Set CIPHERTEXT_OUTPUT_DIR to an authorized private off-service output directory}"

[[ -f "$MYSQL_CLIENT_CNF" && ! -L "$MYSQL_CLIENT_CNF" ]] || fail 'MySQL client option file must be a regular non-symlink file.'
[[ -f "$AGE_RECIPIENTS_FILE" && ! -L "$AGE_RECIPIENTS_FILE" ]] || fail 'age recipients file must be a regular non-symlink file.'
[[ -r "$MYSQL_CLIENT_CNF" && -r "$AGE_RECIPIENTS_FILE" ]] || fail 'Required input file not readable.'
[[ "$(stat -c %a "$MYSQL_CLIENT_CNF")" == 600 ]] || fail 'MySQL client file must have mode 0600.'
[[ "$(stat -c %u "$MYSQL_CLIENT_CNF")" == "$(id -u)" ]] || fail 'MySQL client file must belong to the current user.'
# Reject alternate option-file groups, includes, duplicate keys and weak TLS
# without logging secrets. Only one explicit [client] profile is authorized.
if ! awk '
  BEGIN { section = 0; valid = 1 }
  {
    line = $0
    sub(/\r$/, "", line)
    sub(/^[ \t]+/, "", line)
    sub(/[ \t]+$/, "", line)
    if (line == "" || line ~ /^[#;]/) next
    if (line == "[client]") { section++; next }
    if (line ~ /^\[/ || line ~ /^!/) { valid = 0; next }
    equal = index(line, "=")
    if (section != 1 || equal < 2) { valid = 0; next }
    key = tolower(substr(line, 1, equal - 1))
    gsub(/[ \t]/, "", key)
    value = substr(line, equal + 1)
    sub(/^[ \t]+/, "", value)
    sub(/[ \t]+$/, "", value)
    if (key !~ /^(host|port|user|password|ssl-ca|ssl-mode)$/ || seen[key]++) valid = 0
    if (key == "ssl-mode" && value != "VERIFY_IDENTITY") valid = 0
    # MySQL parses quoted and escaped option-file values; require an exact literal username.
    if (key == "user" && value !~ /^[A-Za-z_][A-Za-z0-9_-]*$/) valid = 0
    if ((key == "host" || key == "user" || key == "password" || key == "ssl-ca") && value == "") valid = 0
  }
  END {
    if (!valid || section != 1 || !seen["host"] || !seen["user"] ||
        !seen["password"] || !seen["ssl-ca"] || !seen["ssl-mode"]) exit 1
  }
' "$MYSQL_CLIENT_CNF"; then
  fail 'Unsafe client options: require one [client] group, unique required settings, TLS VERIFY_IDENTITY and no includes.'
fi

# Refuse an administrator identity or non-Aiven host even when approvals are set.
# Option-file values are read silently and never echoed to logs.
client_user="$(awk -F= 'tolower($1) ~ /^[[:space:]]*user[[:space:]]*$/ { v=$2; gsub(/^[[:space:]]+|[[:space:]]+$/, "", v); print v; exit }' "$MYSQL_CLIENT_CNF")"
client_host="$(awk -F= 'tolower($1) ~ /^[[:space:]]*host[[:space:]]*$/ { v=$2; gsub(/^[[:space:]]+|[[:space:]]+$/, "", v); print v; exit }' "$MYSQL_CLIENT_CNF")"
[[ -n "$client_user" && "$client_user" != "avnadmin" && "$client_user" != "root" ]] || fail 'Dedicated non-admin export identity required.'
[[ "$client_host" =~ \.aivencloud\.com$ ]] || fail 'Source must be an approved Aiven DNS host; verify exact service endpoint separately.'

for bin in mysqldump age gzip sha256sum stat date; do need "$bin"; done
# Make absolutely no plaintext dumps; encrypted bytes only go into the output file.
mkdir -p -m 700 -- "$CIPHERTEXT_OUTPUT_DIR"
[[ ! -L "$CIPHERTEXT_OUTPUT_DIR" ]] || fail 'Ciphertext output directory may not be a symlink.'
[[ "$(stat -c %u "$CIPHERTEXT_OUTPUT_DIR")" == "$(id -u)" ]] || fail 'Output directory must belong to the operator.'
[[ "$(stat -c %a "$CIPHERTEXT_OUTPUT_DIR")" == 700 ]] || fail 'Output directory must have mode 0700.'

stamp="$(date -u +%Y%m%dT%H%M%SZ)"
file="$CIPHERTEXT_OUTPUT_DIR/aiven-shared-mysql-4db-$stamp.sql.gz.age"
partial="$file.partial.$$" # Process-scoped, never delete a different run's partial.
[[ ! -e "$file" && ! -e "$partial" ]] || fail 'Encrypted output file already exists. Refusing overwrite.'
cleanup() { rm -f -- "$partial"; }
trap cleanup EXIT

# One logical InnoDB consistent snapshot spans the four explicitly enumerated
# databases. Concurrent DDL/non-transactional engines require separate evidence.
# --defaults-file MUST be first. Login-path isolation must work on every client version:
# MySQL 8.0.46 rejects --no-login-paths ("unknown option") yet still lets ~/.mylogin.cnf
# override host/user from --defaults-file, so neutralise the login file via
# MYSQL_TEST_LOGIN_FILE=/dev/null and add --no-login-paths only where the client supports it.
login_iso=()
if mysqldump --help 2>/dev/null | grep -q -- '--no-login-paths'; then login_iso=(--no-login-paths); fi
if ! MYSQL_TEST_LOGIN_FILE=/dev/null mysqldump --defaults-file="$MYSQL_CLIENT_CNF" ${login_iso[@]+"${login_iso[@]}"} \
    --single-transaction --quick --skip-lock-tables --no-tablespaces \
    --set-gtid-purged=OFF --default-character-set=utf8mb4 --hex-blob \
    --triggers --routines --events \
    --databases sakthiai_preview kirthiverse_preview ramaverse_preview defaultdb \
    | gzip -c | age -R "$AGE_RECIPIENTS_FILE" > "$partial"; then
  fail 'Encrypted export failed; partial ciphertext removed. No backup accepted.'
fi
[[ -s "$partial" ]] || fail 'Encrypted export empty. No backup accepted.'
chmod 600 -- "$partial"
ln -- "$partial" "$file" || fail 'Could not atomically publish ciphertext; destination already exists.'
rm -f -- "$partial"
trap - EXIT
sha256sum -- "$file" > "$file.sha256"
chmod 600 -- "$file.sha256"
printf 'Encrypted four-database export created: %s\n' "$file"
printf 'Encrypted-file SHA-256 manifest: %s\n' "$file.sha256"
printf 'NOT RESTORE-PROVEN: independently decrypt and restore to an isolated MySQL 8.4 service.\n'
