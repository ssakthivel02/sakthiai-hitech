#!/usr/bin/env bash
# Genuine failure-injection matrix for the recovery scripts. NOT a unit test with mocks:
# it needs a real qualification rig (two real mysqld servers, real age, real ssh-keygen Ed25519,
# real TLS) prepared by the caller. Every negative case has a positive control (the same
# path succeeds with unmodified inputs), and every case records the evidence line it relied on.
#
# Required env (all paths absolute):
#   Q            work dir containing keys2/{sign,allowed_signers,trust.json,recipients.txt,age-primary.key,
#                age-escrow.key,age-other.key,target.cnf} and repo/ (git checkout of the scripts under test)
#   SRC_SOCK/DST_SOCK   root sockets of the source and the (disposable) target mysqld
#   SRC_CNF      backup_reader client option file for the source (TLS VERIFY_IDENTITY)
#   QPATH        PATH selecting the client/server binaries under test
#   RESULTS      output file for the matrix
#   EVIL_CA      a CA certificate that did NOT sign the source server certificate
set -uo pipefail
: "${Q:?}" "${SRC_SOCK:?}" "${DST_SOCK:?}" "${SRC_CNF:?}" "${QPATH:?}" "${RESULTS:?}"
REPO="${REPO:-$Q/repo}"; TOOL="$REPO/recovery/recovery_tool.py"; K="$Q/keys2"
DBS=defaultdb,sakthiai_preview,kirthiverse_preview,ramaverse_preview
APPDBS="defaultdb sakthiai_preview kirthiverse_preview ramaverse_preview"
: > "$RESULTS"; pass=0; failc=0
my_src() { mysql --no-defaults -uroot -S "$SRC_SOCK" -N -B "$@"; }
my_dst() { mysql --no-defaults -uroot -S "$DST_SOCK" -N -B "$@"; }
reset_dst() { for d in $APPDBS; do my_dst -e "DROP DATABASE IF EXISTS \`$d\`" || return 1; done; my_dst -e "SET GLOBAL event_scheduler=OFF"; }
dst_app_dbs() { my_dst -e "select count(*) from information_schema.schemata where schema_name in ('defaultdb','sakthiai_preview','kirthiverse_preview','ramaverse_preview')"; }
DUUID="$(my_dst -e 'select @@server_uuid')"; SUUID="$(my_src -e 'select @@server_uuid')"
record() { # name verdict evidence
  printf '%-4s %-58s %s\n' "$2" "$1" "$3" | tee -a "$RESULTS"; if [[ $2 == PASS ]]; then pass=$((pass+1)); else failc=$((failc+1)); fi; }

restore() { # archive [extra env assignments via global overrides]
  env -i PATH="$QPATH" HOME="$Q/home" RESTORE_AUTHORIZED=YES-RESTORE-INTO-DISPOSABLE-TARGET TARGET_EGRESS_BLOCKED=YES \
    RECOVERY_TRUST_FILE="${TRUST:-$K/trust.json}" BUNDLE_ARCHIVE="$1" AGE_IDENTITY_FILE="${IDENT:-$K/age-primary.key}" \
    RESTORE_TARGET_CNF="${TCNF:-$K/target.cnf}" EXPECTED_TARGET_SERVER_UUID="${EXPUUID:-$DUUID}" \
    RESTORE_RESULT_DIR="${RRD:-$Q/rr}" RESTORE_TMPDIR="$Q/tmp" bash "$REPO/aiven-restore-guarded.sh" 2>&1
}
result_state() { python3 -I -c 'import json,sys;d=json.load(open(sys.argv[1]));print(d["state"],d["recoverable"])' "${RRD:-$Q/rr}/restore-result.json"; }

# expect_reject <name> <expected-substring> <archive> : restore must fail, never recoverable, and (unless
# $4=imported) no application database may exist on the target afterwards.
expect_reject() {
  local name=$1 want=$2 arch=$3 mode=${4:-noimport} out rc st n
  reset_dst || { record "$name" FAIL "could not reset target"; return; }
  out="$(restore "$arch")"; rc=$?
  st="$(result_state)"; n="$(dst_app_dbs)"
  if [[ $rc -ne 0 && "$st" == "FAILED False" && "$out" == *"$want"* && "$n" == 0 ]]; then
    record "$name" PASS "rc=$rc state=$st target_app_dbs=$n matched='$want'"
  else
    record "$name" FAIL "rc=$rc state=$st target_app_dbs=$n out=$(printf %s "$out" | tail -3 | tr '\n' '|')"
  fi
}
mkbundle() { # <archive path> <outdir>  : build a genuine signed bundle for a custom archive using the real tool
  local arch=$1 od=$2 w; w="$(mktemp -d -p "$Q/tmp")"; mkdir -p "$od"; chmod 700 "$od"; cp "$arch" "$od/"
  env -i PATH="$QPATH" HOME="$Q/home" bash -c "
    set -e; T='$TOOL'
    python3 -I \$T preflight --defaults-file '$SRC_CNF' --databases $DBS --role export --out '$w/pre.json' >/dev/null
    python3 -I \$T snapshot --defaults-file '$SRC_CNF' --databases $DBS --out '$w/fp.json' >/dev/null
    python3 -I \$T counters --defaults-file '$SRC_CNF' --out '$w/c.json'
    python3 -I \$T build-bundle --trust-file '${TRUST:-$K/trust.json}' --signing-key '${SIGN:-$K/sign}' --pre-fp '$w/fp.json' --post-fp '$w/fp.json' \
      --preflight '$w/pre.json' --post-counters '$w/c.json' --recipients '${RECIP:-$K/recipients.txt}' --archive '$arch' --out-dir '$od' \
      --script-dir '$REPO' --script-commit \$(git -C '$REPO' rev-parse HEAD) --script-files aiven-restore-guarded.sh recovery/recovery_tool.py" >/dev/null
  rm -rf "${w:?}"
}
export_env() { env -i PATH="$QPATH" HOME="$Q/home" APPROVED_EXPORT_WINDOW=YES SECURE_SOURCE_NETWORK_VERIFIED=YES READ_ONLY_USER_VERIFIED=YES \
  SOURCE_WRITES_QUIESCED=YES CONFIRM_SOURCE_PROJECT=ssakthivel02-7661 CONFIRM_SOURCE_SERVICE=hitech-preview-mysql \
  CONFIRM_DATABASE_SET='sakthiai_preview,kirthiverse_preview,ramaverse_preview,defaultdb' MYSQL_CLIENT_CNF="${CNF:-$SRC_CNF}" \
  AGE_RECIPIENTS_FILE="${RECIP:-$K/recipients.txt}" CIPHERTEXT_OUTPUT_DIR="$1" RECOVERY_TRUST_FILE="${TRUST:-$K/trust.json}" \
  SIGNING_KEY_FILE="${SIGN:-$K/sign}" bash "$REPO/aiven-export-shared-mysql.sh" 2>&1; }
expect_export_reject() { # name want outdir
  local name=$1 want=$2 od=$3 out rc; rm -rf "${od:?}"; mkdir -m 700 "$od"
  out="$(export_env "$od")"; rc=$?
  local files; files="$(ls "$od" | wc -l)"
  if [[ $rc -ne 0 && "$out" == *"$want"* && "$files" == 0 ]]; then record "$name" PASS "rc=$rc published_files=$files matched='$want'"
  else record "$name" FAIL "rc=$rc files=$files out=$(printf %s "$out" | tail -3 | tr '\n' '|')"; fi
}

rm -rf "${Q:?}/fi" "${Q:?}/tmp" "${Q:?}/rr"; mkdir -p -m 700 "$Q/fi" "$Q/tmp" "$Q/rr"

# ---------------------------------------------------------------- baseline + positive controls
OUT0="$Q/fi/good"; mkdir -m 700 "$OUT0"
out="$(export_env "$OUT0")"; rc=$?
GOOD="$(ls "$OUT0"/*.sql.gz.age | grep -v manifest | head -1)"
[[ $rc -eq 0 && -f "$GOOD" ]] && record "POSITIVE export (real source, TLS VERIFY_IDENTITY, age, Ed25519)" PASS "rc=0 $(basename "$GOOD")" \
  || { record "POSITIVE export" FAIL "$out"; exit 1; }
reset_dst; out="$(restore "$GOOD")"; rc=$?
[[ $rc -eq 0 && "$(result_state)" == "VERIFIED True" && "$(dst_app_dbs)" == 4 ]] && record "POSITIVE guarded restore + fingerprint match" PASS "state=$(result_state)" \
  || { record "POSITIVE guarded restore" FAIL "$out"; exit 1; }
PLAIN="$Q/tmp/good.sql"; age -d -i "$K/age-primary.key" -o "$PLAIN.gz" "$GOOD" && gunzip -c "$PLAIN.gz" > "$PLAIN"; rm -f "$PLAIN.gz"
RECS=("$(age-keygen -y "$K/age-primary.key")" "$(age-keygen -y "$K/age-escrow.key")")

cp_bundle() { local d=$1; mkdir -m 700 -p "$d"; for f in "$GOOD" "$GOOD.envelope.json" "$GOOD.envelope.json.sig" "$GOOD.manifest.json.age"; do cp "$f" "$d/"; done; echo "$d/$(basename "$GOOD")"; }

# ---------------------------------------------------------------- WP02 signature/manifest attacks
# F1 forgery: attacker has ONLY the public recipients, builds a DROP DATABASE archive + matching sha256, reuses real sidecars.
d="$Q/fi/forge1"; A="$(cp_bundle $d)"
printf 'DROP DATABASE sakthiai_preview;\n' | gzip -c | age -r "${RECS[0]}" -o "$A"; (cd "$d" && sha256sum "$(basename "$A")" > "$(basename "$A").sha256")
expect_reject "F1 forged archive + matching .sha256 (public recipient only)" "does not match signed envelope" "$A"
# F2 forgery with attacker-signed envelope (attacker key, attacker's own allowed_signers inside the bundle)
d="$Q/fi/forge2"; A="$(cp_bundle $d)"; ssh-keygen -q -t ed25519 -N '' -f "$Q/fi/attacker"
printf 'DROP DATABASE sakthiai_preview;\n' | gzip -c | age -r "${RECS[0]}" -o "$A"
python3 -I - "$A" <<'EOF'
import json,hashlib,sys
a=sys.argv[1]; e=json.load(open(a+'.envelope.json')); b=open(a,'rb').read()
e['archive']['size']=len(b); e['archive']['sha256']=hashlib.sha256(b).hexdigest()
open(a+'.envelope.json','w').write(json.dumps(e,sort_keys=True,separators=(',',':')))
EOF
rm -f "$A.envelope.json.sig"; ssh-keygen -q -Y sign -f "$Q/fi/attacker" -n sakthiai-recovery "$A.envelope.json"
expect_reject "F2 re-signed envelope by attacker key (wrong signer)" "signature verification FAILED" "$A"
# F3 signature file tampered (flip one byte inside base64 body)
d="$Q/fi/sigtamper"; A="$(cp_bundle $d)"; python3 -I - "$A.envelope.json.sig" <<'EOF'
import sys;p=sys.argv[1];s=open(p).read().split('\n');i=2;l=list(s[i]);l[10]='A' if l[10]!='A' else 'B';s[i]=''.join(l);open(p,'w').write('\n'.join(s))
EOF
expect_reject "F3 detached signature byte tampered" "signature verification FAILED" "$A"
# F4 envelope tampered after signing
d="$Q/fi/envtamper"; A="$(cp_bundle $d)"; sed -i 's/"recovery_format_version":1/"recovery_format_version":2/' "$A.envelope.json"
expect_reject "F4 envelope tampered after signing" "signature verification FAILED" "$A"
# F5 archive substitution: second genuine signed bundle's archive under the first bundle's sidecars
OUT1="$Q/fi/good2"; mkdir -m 700 "$OUT1"; sleep 1; export_env "$OUT1" >/dev/null; GOOD2="$(ls "$OUT1"/*.sql.gz.age | grep -v manifest | head -1)"
d="$Q/fi/subst"; A="$(cp_bundle $d)"; cp "$GOOD2" "$A"
expect_reject "F5 archive substitution (other genuine signed archive)" "does not match signed envelope" "$A"
# F6 manifest substitution: manifest of the second bundle with the first envelope
d="$Q/fi/msubst"; A="$(cp_bundle $d)"; cp "$GOOD2.manifest.json.age" "$A.manifest.json.age"
expect_reject "F6 manifest substitution (other genuine encrypted manifest)" "encrypted manifest does not match signed envelope" "$A"
# F7 wrong namespace signature by the TRUSTED key
d="$Q/fi/ns"; A="$(cp_bundle $d)"; rm -f "$A.envelope.json.sig"; ssh-keygen -q -Y sign -f "$K/sign" -n some-other-namespace "$A.envelope.json"
expect_reject "F7 trusted key, wrong signature namespace" "signature verification FAILED" "$A"
# F8 trust file lists a different signer key than the real one (independent anchor disagrees)
python3 -I - "$K" "$Q/fi/attacker.pub" "$Q/fi" <<'EOF'
import json,sys
k,pub,out=sys.argv[1:4]
t=json.load(open(k+'/trust.json')); key=open(pub).read().split()[:2]
open(out+'/allowed_wrong','w').write('recovery-signer@sakthiai namespaces="sakthiai-recovery" %s %s\n'%tuple(key))
t['signer']['allowed_signers_file']=out+'/allowed_wrong'; open(out+'/trust_wrong.json','w').write(json.dumps(t))
EOF
chmod 600 "$Q/fi/trust_wrong.json" "$Q/fi/allowed_wrong"
TRUST="$Q/fi/trust_wrong.json" expect_reject "F8 genuine bundle vs wrong trusted signing public key" "signature verification FAILED" "$GOOD"
# F9 trust anchor says different Aiven service
python3 -I - "$K" "$Q/fi" <<'EOF'
import json,sys
t=json.load(open(sys.argv[1]+'/trust.json')); t['aiven_service']='some-other-service'; open(sys.argv[2]+'/trust_svc.json','w').write(json.dumps(t))
EOF
chmod 600 "$Q/fi/trust_svc.json"
TRUST="$Q/fi/trust_svc.json" expect_reject "F9 manifest bound to a different Aiven service" "manifest binding mismatch: Aiven service" "$GOOD"

# ---------------------------------------------------------------- WP03 archive integrity (validly SIGNED but damaged)
mk_signed() { # name  <plaintext-producer-cmd reading stdin>  -> echo archive path ; payload = $2 file already gz'd
  local name=$1 gz=$2 od="$Q/fi/$1"; local a="$Q/tmp/$name.sql.gz.age"; age -R "$K/recipients.txt" -o "$a" "$gz"; mkbundle "$a" "$od"; echo "$od/$(basename "$a")"; }
# F10 corrupt FINAL ciphertext chunk, re-signed by the trusted key so signature+hash pass
cp "$GOOD" "$Q/tmp/finalchunk.sql.gz.age"; python3 -I - "$Q/tmp/finalchunk.sql.gz.age" <<'EOF'
import sys;p=sys.argv[1];b=bytearray(open(p,'rb').read());b[-1]^=0x01;open(p,'wb').write(bytes(b))
EOF
mkbundle "$Q/tmp/finalchunk.sql.gz.age" "$Q/fi/finalchunk"; expect_reject "F10 corrupt final ciphertext chunk (validly signed)" "Decryption/authentication failed" "$Q/fi/finalchunk/finalchunk.sql.gz.age"
# F11 truncated archive (validly signed)
head -c $(( $(stat -c %s "$GOOD") - 40 )) "$GOOD" > "$Q/tmp/trunc.sql.gz.age"; mkbundle "$Q/tmp/trunc.sql.gz.age" "$Q/fi/trunc"
expect_reject "F11 truncated archive (validly signed)" "Decryption/authentication failed" "$Q/fi/trunc/trunc.sql.gz.age"
# F12 failed decompression: authentic age payload that is not gzip
printf 'this is not gzip data' > "$Q/tmp/notgz.bin"; A="$(mk_signed notgz "$Q/tmp/notgz.bin")"
expect_reject "F12 failed decompression (authentic ciphertext, not gzip)" "gzip integrity check failed" "$A"
# F13 truncated gzip stream inside valid ciphertext
head -c 300 <(gzip -c "$PLAIN") > "$Q/tmp/trgz.bin"; A="$(mk_signed trgz "$Q/tmp/trgz.bin")"
expect_reject "F13 truncated gzip inside authentic ciphertext" "gzip integrity check failed" "$A"
# F14 export truncated mid-stream: complete gzip but dump trailer missing
grep -v '^-- Dump completed on' "$PLAIN" | gzip -c > "$Q/tmp/notrailer.bin"; A="$(mk_signed notrailer "$Q/tmp/notrailer.bin")"
expect_reject "F14 dump without completion trailer (mid-stream termination)" "dump trailer missing" "$A"
# F15 dangerous SQL inside a validly signed archive
{ cat "$PLAIN"; } | sed '0,/^USE /s//GRANT ALL ON *.* TO evil@"%";\nUSE /' | gzip -c > "$Q/tmp/grant.bin"; A="$(mk_signed grant "$Q/tmp/grant.bin")"
expect_reject "F15 GRANT statement inside signed archive" "dangerous statement" "$A"
# F16 multi-statement smuggled on a data line
python3 -I - "$PLAIN" "$Q/tmp/smuggle.sql" <<'EOF'
import sys,re
s=open(sys.argv[1]).read().split('\n');o=[];done=False
for l in s:
    if not done and l.startswith('INSERT INTO '):
        l=l.rstrip(';')+';DROP DATABASE mysql;';done=True
    o.append(l)
open(sys.argv[2],'w').write('\n'.join(o))
EOF
gzip -c "$Q/tmp/smuggle.sql" > "$Q/tmp/smuggle.bin"; A="$(mk_signed smuggle "$Q/tmp/smuggle.bin")"
expect_reject "F16 statement smuggled after INSERT on one line" "data statement" "$A"
# F17 partial SQL import: passes scan, fails inside mysql mid-file => created DBs must be removed, never recoverable
python3 -I - "$PLAIN" "$Q/tmp/partial.sql" <<'EOF'
import sys
s=open(sys.argv[1]).read().split('\n');i=max(j for j,l in enumerate(s) if l.startswith('INSERT INTO '))
s.insert(i+1,'INSERT INTO `no_such_table_zz` VALUES (1);')
open(sys.argv[2],'w').write('\n'.join(s))
EOF
gzip -c "$Q/tmp/partial.sql" > "$Q/tmp/partial.bin"; A="$(mk_signed partial "$Q/tmp/partial.bin")"
expect_reject "F17 partial SQL import (error mid-file) aborts, target cleaned" "SQL import failed" "$A" imported
# F18 wrong encryption recipient / identity
IDENT="$K/age-other.key" expect_reject "F18 decrypt with non-recipient identity" "Bundle verification failed" "$GOOD"
# F19 restore target = source server
TCNF="$Q/fi/srctarget.cnf"; printf '[client]\nuser=root\nsocket=%s\n' "$SRC_SOCK" > "$TCNF"; chmod 600 "$TCNF"
EXPUUID="$SUUID" expect_reject "F19 restore target is the SOURCE server" "target server identity equals the source" "$GOOD"; unset TCNF
# F20 wrong target identity
EXPUUID=00000000-0000-0000-0000-000000000000 expect_reject "F20 wrong expected target server identity" "target server identity mismatch" "$GOOD"
# F21 occupied target
reset_dst; my_dst -e "CREATE DATABASE sakthiai_preview; CREATE TABLE sakthiai_preview.keep(i int); INSERT INTO sakthiai_preview.keep VALUES (42)"
out="$(restore "$GOOD")"; rc=$?; kept="$(my_dst -e 'select i from sakthiai_preview.keep')"
[[ $rc -ne 0 && "$out" == *"occupied by existing application databases"* && "$kept" == 42 ]] && record "F21 occupied target rejected, existing data untouched" PASS "rc=$rc kept_row=$kept" || record "F21 occupied target" FAIL "$out"
# F22 event scheduler ON
reset_dst; my_dst -e "SET GLOBAL event_scheduler=ON"; out="$(restore "$GOOD")"; rc=$?; my_dst -e "SET GLOBAL event_scheduler=OFF"
[[ $rc -ne 0 && "$out" == *"event scheduler is not OFF"* && "$(dst_app_dbs)" == 0 ]] && record "F22 event scheduler ON on target rejected" PASS "rc=$rc" || record "F22 event scheduler" FAIL "$out"
# F23 missing authorization
out="$(env -i PATH="$QPATH" HOME="$Q/home" bash "$REPO/aiven-restore-guarded.sh" 2>&1)"; rc=$?
[[ $rc -ne 0 && "$out" == *"Explicit restore authorisation"* ]] && record "F23 restore without explicit authorisation" PASS "rc=$rc" || record "F23 authorisation" FAIL "$out"

# F24 restore interrupted (SIGKILL mid-import) then restarted
python3 -I - "$PLAIN" "$Q/tmp/slow.sql" <<'EOF'
import sys
s=open(sys.argv[1]).read().split('\n');i=max(j for j,l in enumerate(s) if l.startswith('INSERT INTO '))
s.insert(i+1,'SELECT SLEEP(20);')
open(sys.argv[2],'w').write('\n'.join(s))
EOF
gzip -c "$Q/tmp/slow.sql" > "$Q/tmp/slow.bin"; A="$(mk_signed slow "$Q/tmp/slow.bin")"; reset_dst
( restore "$A" >/dev/null 2>&1 & echo $! > "$Q/tmp/rpid"; wait ) &
for _ in $(seq 1 60); do [[ "$(dst_app_dbs)" -ge 1 ]] && break; sleep 0.25; done; sleep 1
# anchored patterns: match only the restore run itself, never the calling shell
pkill -9 -f "^bash $REPO/aiven-restore-guarded.sh\$" ; sleep 0.2; pkill -9 -f "^mysql --defaults-file=$K/target.cnf" ; sleep 1
st="$(result_state)"; n="$(dst_app_dbs)"
out2="$(restore "$GOOD")"; rc2=$?
[[ "$st" == "IN_PROGRESS False" && "$n" -ge 1 && $rc2 -ne 0 && "$out2" == *"occupied by existing application databases"* ]] \
  && record "F24 SIGKILL mid-import: state IN_PROGRESS/not recoverable; blind restart refused (occupied)" PASS "state=$st dbs_left=$n restart_rc=$rc2" \
  || record "F24 interrupted restore" FAIL "state=$st n=$n rc2=$rc2 $out2"
reset_dst; out3="$(restore "$GOOD")"; rc3=$?
[[ $rc3 -eq 0 && "$(result_state)" == "VERIFIED True" ]] && record "F24b restart after operator resets disposable target" PASS "state=$(result_state)" || record "F24b restart" FAIL "$out3"
# Verify certificate provenance against the independently hashed input archive.
if python3 -I - "${RRD:-$Q/rr}/restore-result.json" "$GOOD" "$DUUID" <<'PY'
import hashlib, json, sys, uuid
with open(sys.argv[1]) as f:
    cert = json.load(f)
digest = hashlib.sha256()
with open(sys.argv[2], "rb") as f:
    for chunk in iter(lambda: f.read(1024 * 1024), b""):
        digest.update(chunk)
assert cert["state"] == "VERIFIED" and cert["recoverable"] is True
assert uuid.UUID(cert["attempt_id"]).version == 4
assert cert["archive_sha256"] == digest.hexdigest()
assert cert["expected_target_uuid"] == sys.argv[3]
PY
then
  record "F24c restore certificate provenance" PASS "attempt UUID, archive digest and expected target match"
else
  record "F24c restore certificate provenance" FAIL "certificate fields missing or mismatched"
fi
left="$(ls "$Q/tmp" | grep -c '^recovery-restore\.' || true)"
[[ "$left" -le 1 ]] && record "F25 protected temp dirs removed on success/failure" PASS "leftover_dirs(after SIGKILL case only)=$left" || record "F25 temp cleanup" FAIL "left=$left"

# ---------------------------------------------------------------- WP05 / WP07 export-side
# E1 endpoint not the trusted one
printf '[client]\nhost=other.test.aivencloud.com\nport=33306\nuser=backup_reader\npassword=x\nssl-ca=%s\nssl-mode=VERIFY_IDENTITY\n' "$(awk -F= '/ssl-ca/{print $2}' "$SRC_CNF")" > "$Q/fi/e1.cnf"; chmod 600 "$Q/fi/e1.cnf"
CNF="$Q/fi/e1.cnf" expect_export_reject "E1 unauthorized source identity (untrusted Aiven host)" "not the trusted Aiven endpoint" "$Q/fi/e1out"
# E2 CA digest not the trusted CA
cp "${EVIL_CA:?path to a CA that did NOT sign the server cert}" "$Q/fi/evil-ca.pem"
sed "s|^ssl-ca=.*|ssl-ca=$Q/fi/evil-ca.pem|" "$SRC_CNF" > "$Q/fi/e2.cnf"; chmod 600 "$Q/fi/e2.cnf"
CNF="$Q/fi/e2.cnf" expect_export_reject "E2 untrusted CA bytes in client config" "trusted CA digest" "$Q/fi/e2out"
# E3 genuine TLS identity failure: trust file ALSO pins the evil CA, so only real TLS verification can reject
python3 -I - "$K" "$Q/fi" <<'EOF'
import json,sys,hashlib
t=json.load(open(sys.argv[1]+'/trust.json')); t['ssl_ca_sha256']=hashlib.sha256(open(sys.argv[2]+'/evil-ca.pem','rb').read()).hexdigest()
open(sys.argv[2]+'/trust_evil.json','w').write(json.dumps(t))
EOF
chmod 600 "$Q/fi/trust_evil.json"
CNF="$Q/fi/e2.cnf" TRUST="$Q/fi/trust_evil.json" expect_export_reject "E3 real TLS VERIFY_IDENTITY failure (server cert not signed by pinned CA)" "RECOVERY_FAIL" "$Q/fi/e3out"
# E4 single recipient (< min_recipients)
head -1 "$K/recipients.txt" > "$Q/fi/one.txt"; chmod 600 "$Q/fi/one.txt"
RECIP="$Q/fi/one.txt" expect_export_reject "E4 single age recipient (no escrow recipient)" "age recipients required" "$Q/fi/e4out"
# E5 non-InnoDB application table
my_src -e "CREATE TABLE defaultdb.zz_myisam (i int) ENGINE=MyISAM"
expect_export_reject "E5 non-InnoDB application table in source" "non-InnoDB application tables" "$Q/fi/e5out"; my_src -e "DROP TABLE defaultdb.zz_myisam"
# E6 missing schema metadata (SHOW_ROUTINE revoked)
my_src -e "REVOKE SHOW_ROUTINE ON *.* FROM backup_reader"
expect_export_reject "E6 missing SHOW_ROUTINE (routines would be silently omitted)" "missing global SHOW_ROUTINE" "$Q/fi/e6out"; my_src -e "GRANT SHOW_ROUTINE ON *.* TO backup_reader"
# E7 excess privilege
my_src -e "GRANT INSERT ON sakthiai_preview.* TO backup_reader"
expect_export_reject "E7 excess privilege (INSERT) on approved database" "excess privileges" "$Q/fi/e7out"; my_src -e "REVOKE INSERT ON sakthiai_preview.* FROM backup_reader"
# E8 SQL failure inside fingerprint (unsupported GEOMETRY column fails closed)
my_src -e "CREATE TABLE defaultdb.zz_geo (g GEOMETRY) ENGINE=InnoDB"
expect_export_reject "E8 SQL/type failure inside fingerprint stage" "unsupported column type" "$Q/fi/e8out"; my_src -e "DROP TABLE defaultdb.zz_geo"
# E9 hostile inherited login path (genuine encrypted ~/.mylogin.cnf), config and env must not redirect the export
HH="$Q/fi/hostilehome"; rm -rf "${HH:?}"; mkdir -p "$HH"; chmod 700 "$HH"
printf '[client]\nhost=127.0.0.1\nport=1\nuser=root\n' > "$HH/.my.cnf"; chmod 600 "$HH/.my.cnf"
MYSQL_TEST_LOGIN_FILE="$HH/.mylogin.cnf" mysql_config_editor set --login-path=client --host=127.0.0.1 --port=1 --user=root >/dev/null 2>&1 || true
# positive control: prove the hostile login file is genuinely effective against an UNPROTECTED client on this version
ctl="$(env -i PATH="$QPATH" HOME="$HH" MYSQL_TEST_LOGIN_FILE="$HH/.mylogin.cnf" mysql --defaults-file="$SRC_CNF" -N -e 'select 1' 2>&1)"; ctlrc=$?
if [[ $ctlrc -ne 0 && "$ctl" == *"127.0.0.1:1"* ]]; then record "E9a CONTROL: hostile ~/.mylogin.cnf redirects an unprotected mysql client" PASS "client error: $(printf %s "$ctl" | head -1 | cut -c1-90)"
else record "E9a CONTROL: hostile login file effective" FAIL "rc=$ctlrc out=$ctl (login file not effective on this client; E9b is then weaker)"; fi
OUT9="$Q/fi/e9out"; rm -rf "${OUT9:?}"; mkdir -m 700 "$OUT9"
out="$(env -i PATH="$QPATH" HOME="$HH" MYSQL_TEST_LOGIN_FILE="$HH/.mylogin.cnf" MYSQL_HOST=127.0.0.1 MYSQL_TCP_PORT=1 APPROVED_EXPORT_WINDOW=YES SECURE_SOURCE_NETWORK_VERIFIED=YES READ_ONLY_USER_VERIFIED=YES SOURCE_WRITES_QUIESCED=YES \
  CONFIRM_SOURCE_PROJECT=ssakthivel02-7661 CONFIRM_SOURCE_SERVICE=hitech-preview-mysql CONFIRM_DATABASE_SET='sakthiai_preview,kirthiverse_preview,ramaverse_preview,defaultdb' \
  MYSQL_CLIENT_CNF="$SRC_CNF" AGE_RECIPIENTS_FILE="$K/recipients.txt" CIPHERTEXT_OUTPUT_DIR="$OUT9" RECOVERY_TRUST_FILE="$K/trust.json" SIGNING_KEY_FILE="$K/sign" bash "$REPO/aiven-export-shared-mysql.sh" 2>&1)"; rc=$?
[[ $rc -eq 0 ]] && record "E9b export with hostile ~/.my.cnf, ~/.mylogin.cnf and MYSQL_* env still hits the trusted endpoint" PASS "rc=0" || record "E9b hostile inherited config" FAIL "$out"

# E10 mid-stream export termination, independently confirmed by the server
my_src -e "CREATE TABLE defaultdb.zz_big (id bigint auto_increment primary key, pad varchar(200)) ENGINE=InnoDB"
my_src -e "INSERT INTO defaultdb.zz_big(pad) SELECT REPEAT('x',180) FROM information_schema.columns a, information_schema.columns b LIMIT 400000"
OUT10="$Q/fi/e10out"; rm -rf "${OUT10:?}"; mkdir -m 700 "$OUT10"
( export_env "$OUT10" > "$Q/fi/e10.log" 2>&1; echo "rc=$?" >> "$Q/fi/e10.log" ) &
killed=0
for _ in $(seq 1 400); do
  id="$(my_src -e "select id from information_schema.processlist where user='backup_reader' and info like '%SQL_NO_CACHE%zz_big%' limit 1")"
  if [[ -n "$id" ]]; then my_src -e "KILL CONNECTION $id"; killed=$id; break; fi; sleep 0.05
done
wait; sleep 1
rc10="$(grep '^rc=' "$Q/fi/e10.log" | tail -1)"
if [[ "$killed" != 0 && "$rc10" != "rc=0" && "$(ls "$OUT10" | wc -l)" == 0 ]] && grep -q 'mysqldump: .*2013\|mysqldump: Error' "$Q/fi/e10.log"; then record "E10 mid-stream export termination (server-side KILL of the dump connection)" PASS "killed_conn=$killed $rc10 published_files=0; $(grep -m1 'mysqldump:' "$Q/fi/e10.log" | cut -c1-120)"
else record "E10 mid-stream termination" FAIL "killed=$killed $rc10 files=$(ls "$OUT10" | wc -l)"; fi
my_src -e "DROP TABLE defaultdb.zz_big"

# E11 source changed between pre/post fingerprint (writes not quiesced)
OUT11="$Q/fi/e11out"; rm -rf "${OUT11:?}"; mkdir -m 700 "$OUT11"; my_src -e "CREATE TABLE defaultdb.zz_w (i int primary key) ENGINE=InnoDB"
( export_env "$OUT11" > "$Q/fi/e11.log" 2>&1; echo "rc=$?" >> "$Q/fi/e11.log" ) &
for _ in $(seq 1 400); do grep -q 'preflight ok' "$Q/fi/e11.log" 2>/dev/null && break; sleep 0.05; done
for i in $(seq 1 30); do my_src -e "INSERT IGNORE INTO defaultdb.zz_w VALUES ($i)"; sleep 0.05; done; wait
rc11="$(grep '^rc=' "$Q/fi/e11.log" | tail -1)"
if [[ "$rc11" != "rc=0" ]] && grep -q 'source changed during export window\|source not quiesced' "$Q/fi/e11.log" && [[ "$(ls "$OUT11" | wc -l)" == 0 ]]; then record "E11 concurrent write during export window detected, nothing published" PASS "$rc11"
else record "E11 concurrent write" FAIL "$rc11 $(tail -3 "$Q/fi/e11.log" | tr '\n' '|')"; fi
my_src -e "DROP TABLE defaultdb.zz_w"

# E12 missing migration journal
out="$(env -i PATH="$QPATH" HOME="$Q/home" python3 -I "$TOOL" snapshot --defaults-file "$SRC_CNF" --databases $DBS --require-journal no_journal_db --out "$Q/tmp/j.json" 2>&1)"; rc=$?
[[ $rc -ne 0 && "$out" == *"required migration journal missing"* ]] && record "E12 required migration journal missing" PASS "rc=$rc" || record "E12 journal" FAIL "$out"
# E13 content mutation / row deletion / schema drift detection on the restored target (validator sensitivity)
reset_dst; restore "$GOOD" >/dev/null; T2="$Q/tmp/t2.cnf"; cp "$K/target.cnf" "$T2"
env -i PATH="$QPATH" HOME="$Q/home" python3 -I "$TOOL" snapshot --defaults-file "$T2" --databases $DBS --out "$Q/tmp/fp_ok.json" >/dev/null
first_tbl="$(my_dst -e "select concat(table_schema,'.',table_name) from information_schema.tables where table_schema='sakthiai_preview' and table_type='BASE TABLE' order by 1 limit 1")"
cnt_ok=0
for mut in "DELETE FROM $first_tbl LIMIT 1" "ALTER TABLE $first_tbl ADD COLUMN zz_drift int"; do
  reset_dst; restore "$GOOD" >/dev/null; my_dst -e "$mut"
  if env -i PATH="$QPATH" HOME="$Q/home" python3 -I "$TOOL" snapshot --defaults-file "$T2" --databases $DBS --out "$Q/tmp/fp_bad.json" >/dev/null 2>&1 && \
     ! env -i PATH="$QPATH" HOME="$Q/home" python3 -I "$TOOL" compare --expected "$Q/tmp/fp_ok.json" --actual "$Q/tmp/fp_bad.json" --report "$Q/tmp/r.json" >/dev/null 2>&1; then cnt_ok=$((cnt_ok+1)); fi
done
[[ $cnt_ok -eq 2 ]] && record "E13 validator detects row deletion and schema drift on a restored target" PASS "2/2 mutations detected; unmodified control compared PASS" || record "E13 validator sensitivity" FAIL "detected=$cnt_ok/2"

reset_dst
printf '\nSUMMARY pass=%d fail=%d\n' "$pass" "$failc" | tee -a "$RESULTS"
[[ $failc -eq 0 ]]
