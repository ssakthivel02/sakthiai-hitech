#!/usr/bin/env python3
"""SakthiAI shared-MySQL recovery tool (stdlib only, drives the `mysql` CLI).

Sub-commands (every failure exits 2 with `RECOVERY_FAIL: <reason>`; nothing fails open):
  preflight      verify TLS session, least-privilege grants, exact DB inventory, InnoDB-only tables
  snapshot       generic schema + content fingerprint inside ONE consistent snapshot
  compare        compare two fingerprints (strict vs version-sensitive categories)
  build-bundle   encrypt + sign the manifest envelope for an encrypted archive
  verify-bundle  verify signature against an INDEPENDENT trust file, then decrypt+check the manifest
  scan-sql       conservative static scan of decrypted dump SQL before it may be imported

Design rules: all identifiers/values cross the client boundary hex-encoded (no quoting or parsing
ambiguity for arbitrary identifiers); no raw row data is ever printed; tool output is digests,
counts and object names only.
"""
import argparse, hashlib, json, os, re, shutil, stat, subprocess, sys, tempfile, datetime

FORMAT_FP = "sakthiai.recovery-fingerprint/v1"
FORMAT_MANIFEST = "sakthiai.recovery-manifest/v1"
FORMAT_ENVELOPE = "sakthiai.recovery-envelope/v1"
FORMAT_TRUST = "sakthiai.recovery-trust/v1"
SIG_NAMESPACE = "sakthiai-recovery"
SYSTEM_DBS = {"mysql", "sys", "information_schema", "performance_schema"}
JOURNAL_NAMES = {"__drizzle_migrations", "drizzle_migrations", "schema_migrations",
                 "flyway_schema_history", "knex_migrations", "alembic_version"}
UNSUPPORTED_TYPES = {"geometry", "point", "linestring", "polygon", "multipoint", "multilinestring",
                     "multipolygon", "geometrycollection", "vector"}
# Privileges an export identity may hold. Anything else is rejected.
EXPORT_DB_PRIVS = {"SELECT", "SHOW VIEW", "TRIGGER", "EVENT"}
EXPORT_GLOBAL_PRIVS = {"USAGE", "SHOW_ROUTINE"}
WRITE_COUNTERS = ("Com_insert", "Com_update", "Com_delete", "Com_replace", "Com_insert_select",
                  "Com_update_multi", "Com_delete_multi", "Com_truncate", "Com_alter_table",
                  "Com_create_table", "Com_drop_table", "Com_rename_table", "Com_create_db",
                  "Com_drop_db", "Com_create_view", "Com_drop_view", "Com_create_trigger",
                  "Com_drop_trigger", "Com_create_event", "Com_drop_event", "Com_alter_event",
                  "Com_create_procedure", "Com_drop_procedure", "Com_create_function",
                  "Com_drop_function")


class Fail(Exception):
    pass


def fail(msg):
    raise Fail(msg)


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def sha256_file(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def canon(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=True).encode()


def hx(s):
    return s.encode("utf-8").hex()


def unhex(f):
    return None if f == "NULL" else bytes.fromhex(f).decode("utf-8", "backslashreplace")


def qi(name):
    return "`" + name.replace("`", "``") + "`"


def lit(s):
    return "_utf8mb4 X'" + hx(s) + "'"


def F(e):
    """Uniform hex field: text of expression, hex encoded, NULL preserved."""
    return "IFNULL(HEX(CAST(%s AS CHAR)),'NULL')" % e


_HOME = None


def clean_env():
    global _HOME
    if _HOME is None:
        _HOME = tempfile.mkdtemp(prefix="recovery-home-")
        os.chmod(_HOME, 0o700)
    env = {k: v for k, v in os.environ.items() if not k.upper().startswith("MYSQL")}
    env["HOME"] = _HOME                       # no inherited ~/.my.cnf or ~/.mylogin.cnf
    env["MYSQL_TEST_LOGIN_FILE"] = "/dev/null"  # login-path isolation that works on 8.0 and 8.4
    return env


class Mysql:
    def __init__(self, defaults_file, mysql_bin="mysql"):
        self.bin, self.cnf = mysql_bin, defaults_file
        # Capture help FIRST (no pipe => no SIGPIPE/pipefail ambiguity), then feature-detect.
        r = subprocess.run([self.bin, "--help"], capture_output=True, text=True, env=clean_env())
        if r.returncode != 0:
            fail("mysql client not runnable: %s" % r.stderr.strip()[:200])
        self.no_login_paths = "--no-login-paths" in r.stdout
        v = subprocess.run([self.bin, "--version"], capture_output=True, text=True, env=clean_env()).stdout
        self.client_version = v.strip()

    def run(self, sql, extra=()):
        cmd = [self.bin, "--defaults-file=" + self.cnf] + (["--no-login-paths"] if self.no_login_paths else []) + \
              ["--batch", "--raw", "--skip-column-names", "--default-character-set=utf8mb4"] + list(extra)
        r = subprocess.run(cmd, input=sql, capture_output=True, text=True, env=clean_env())
        if r.returncode != 0:
            fail("SQL execution failed (client exit %d): %s" % (r.returncode, r.stderr.strip()[:300]))
        return [ln for ln in r.stdout.split("\n")]

    def rows(self, sql, nfields):
        out = []
        for ln in self.run(sql):
            if ln == "":
                continue
            parts = ln.split("\t")
            if len(parts) != nfields:
                fail("unexpected result shape (%d fields, expected %d)" % (len(parts), nfields))
            out.append(parts)
        return out


def server_info(m):
    r = m.rows("SELECT %s,%s,%s,%s,%s,%s" % (
        F("@@version"), F("@@version_comment"), F("@@server_uuid"), F("@@lower_case_table_names"),
        F("@@event_scheduler"), F("@@read_only")), 6)
    if len(r) != 1:
        fail("could not read server identity")
    v, vc, uuid, lctn, ev, ro = [unhex(x) for x in r[0]]
    mm = re.match(r"(\d+)\.(\d+)\.(\d+)", v)
    if not mm:
        fail("unparseable server version")
    return {"version": v, "version_comment": vc, "server_uuid": uuid, "lower_case_table_names": lctn,
            "event_scheduler": ev, "read_only": ro, "series": [int(mm.group(1)), int(mm.group(2))],
            "patch": int(mm.group(3)), "client": m.client_version, "client_no_login_paths_flag": m.no_login_paths}


def in_list(dbs):
    return ",".join(lit(d) for d in dbs)


# ---------------------------------------------------------------- metadata categories
def categories(S):
    t = lambda c: "table_schema,table_name,%s" % c
    return [
        # name, version_sensitive, key_len, sql
        ("schemata", False, 1, "SELECT %s,%s,%s FROM information_schema.schemata WHERE schema_name IN (%s)" % (
            F("schema_name"), F("default_character_set_name"), F("default_collation_name"), S)),
        ("tables", False, 2, "SELECT %s,%s,%s,%s,%s FROM information_schema.tables WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("table_type"), F("engine"), F("table_collation"), S)),
        ("columns", False, 3, "SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s FROM information_schema.columns WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("column_name"), F("ordinal_position"), F("column_type"),
            F("is_nullable"), F("column_default"), F("extra"), F("character_set_name"), F("collation_name"),
            F("srs_id"), F("column_comment"), S)),
        ("generated_expressions", True, 3, "SELECT %s,%s,%s,%s FROM information_schema.columns WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("column_name"), F("generation_expression"), S)),
        ("indexes", False, 4, "SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s FROM information_schema.statistics WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("index_name"), F("seq_in_index"), F("non_unique"),
            F("column_name"), F("collation"), F("sub_part"), F("index_type"), F("is_visible"),
            F("expression"), S)),
        ("constraints", False, 3, "SELECT %s,%s,%s,%s,%s FROM information_schema.table_constraints WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("constraint_name"), F("constraint_type"), F("enforced"), S)),
        ("check_clauses", True, 3, "SELECT %s,%s,%s,%s FROM information_schema.table_constraints tc JOIN information_schema.check_constraints cc "
            "USING (constraint_schema, constraint_name) WHERE tc.table_schema IN (%s)" % (
            F("tc.table_schema"), F("tc.table_name"), F("cc.constraint_name"), F("cc.check_clause"), S)),
        ("foreign_keys", False, 4, "SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s,%s FROM information_schema.key_column_usage k LEFT JOIN information_schema.referential_constraints r "
            "ON r.constraint_schema=k.constraint_schema AND r.constraint_name=k.constraint_name AND r.table_name=k.table_name "
            "WHERE k.table_schema IN (%s) AND k.referenced_table_name IS NOT NULL" % (
            F("k.table_schema"), F("k.table_name"), F("k.constraint_name"), F("k.ordinal_position"),
            F("k.column_name"), F("k.referenced_table_schema"), F("k.referenced_table_name"),
            F("k.referenced_column_name"), F("r.update_rule"), F("r.delete_rule"), S)),
        ("views", False, 2, "SELECT %s,%s,%s,%s,%s,%s FROM information_schema.views WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("check_option"), F("is_updatable"), F("definer"), F("security_type"), S)),
        ("view_definitions", True, 2, "SELECT %s,%s,%s FROM information_schema.views WHERE table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("view_definition"), S)),
        ("routines", False, 3, "SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s FROM information_schema.routines WHERE routine_schema IN (%s)" % (
            F("routine_schema"), F("routine_name"), F("routine_type"), F("routine_body"), F("routine_definition"),
            F("is_deterministic"), F("sql_data_access"), F("security_type"), F("sql_mode"), F("definer"),
            F("character_set_client"), F("collation_connection"), S)),
        ("routine_params", False, 3, "SELECT %s,%s,%s,%s,%s,%s FROM information_schema.parameters WHERE specific_schema IN (%s)" % (
            F("specific_schema"), F("specific_name"), F("ordinal_position"), F("parameter_mode"),
            F("parameter_name"), F("dtd_identifier"), S)),
        ("triggers", False, 2, "SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s FROM information_schema.triggers WHERE trigger_schema IN (%s)" % (
            F("trigger_schema"), F("trigger_name"), F("event_manipulation"), F("event_object_table"),
            F("action_order"), F("action_timing"), F("action_statement"), F("sql_mode"), F("definer"), S)),
        ("events", False, 2, "SELECT %s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s FROM information_schema.events WHERE event_schema IN (%s)" % (
            F("event_schema"), F("event_name"), F("definer"), F("event_body"), F("event_definition"),
            F("event_type"), F("execute_at"), F("interval_value"), F("interval_field"), F("starts"),
            F("ends"), F("status"), F("on_completion"), S)),
    ]


def decode_key(fields, keylen):
    return "/".join("" if unhex(f) is None else unhex(f) for f in fields[:keylen])


def fetch_metadata(m, dbs):
    S = in_list(dbs)
    cats = categories(S)
    sql = []
    for name, _, _, q in cats:
        sql.append("SELECT '@@CAT','%s';" % name)
        sql.append(q + ";")
    lines = m.run("\n".join(sql))
    cur, data = None, {c[0]: [] for c in cats}
    for ln in lines:
        if ln == "":
            continue
        if ln.startswith("@@CAT\t"):
            cur = ln.split("\t")[1]
            continue
        if cur is None:
            fail("unexpected output before category marker")
        data[cur].append(ln.split("\t"))
    return cats, data


def summarize_category(rows, keylen):
    objs = {}
    for r in rows:
        k = decode_key(r, keylen)
        d = sha256_bytes("\x1f".join(r).encode())
        # several rows can share a key (e.g. index columns); combine order-independently
        objs.setdefault(k, []).append(d)
    return {k: sha256_bytes("|".join(sorted(v)).encode()) for k, v in objs.items()}


def content_expr(cols):
    parts = []
    for c in cols:
        q = qi(c)
        parts.append("IF(%s IS NULL,'~',CONCAT('=',HEX(%s)))" % (q, q))
    return "CONCAT_WS(0x1F,%s)" % ",".join(parts)


def do_snapshot(m, dbs, expect_dbs=None, require_journal=()):
    info = server_info(m)
    if info["series"] < [8, 0]:
        fail("unsupported MySQL series %s (need 8.x)" % ".".join(map(str, info["series"])))
    dbs = sorted(dbs)
    if expect_dbs is not None and sorted(expect_dbs) != dbs:
        fail("database list mismatch")
    cats, data = fetch_metadata(m, dbs)
    if not data["schemata"]:
        fail("metadata inventory empty (insufficient privileges or wrong server)")
    present = sorted(unhex(r[0]) for r in data["schemata"])
    if present != dbs:
        fail("approved databases not all visible: missing %s" % sorted(set(dbs) - set(present)))
    tables = [(unhex(r[0]), unhex(r[1]), unhex(r[2]), unhex(r[3])) for r in data["tables"]]
    base = [(d, t, e) for d, t, ty, e in tables if ty == "BASE TABLE"]
    for d in dbs:
        if not [1 for dd, _, _ in base if dd == d] and not [1 for x in tables if x[0] == d]:
            fail("database %s has no tables (unexpectedly empty inventory)" % d)
    # columns per table
    cols = {}
    for r in sorted(data["columns"], key=lambda r: (unhex(r[0]), unhex(r[1]), int(unhex(r[3])))):
        key = (unhex(r[0]), unhex(r[1]))
        ctype = unhex(r[4]).split("(")[0].split(" ")[0].lower()
        cols.setdefault(key, []).append((unhex(r[2]), ctype))
    # privilege sanity: routine/trigger bodies must be readable (NULL means insufficient privileges)
    for r in data["routines"]:
        if unhex(r[3]) == "SQL" and unhex(r[4]) is None:
            fail("routine body not visible (missing SHOW_ROUTINE): %s" % decode_key(r, 2))
    for r in data["triggers"]:
        if unhex(r[6]) is None:
            fail("trigger body not visible (missing TRIGGER privilege): %s" % decode_key(r, 2))
    # one consistent snapshot for all content digests
    stmts = ["SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ;", "START TRANSACTION WITH CONSISTENT SNAPSHOT;"]
    order = []
    for d, t, e in sorted(base):
        cl = cols.get((d, t))
        if not cl:
            fail("table %s.%s has no visible columns" % (d, t))
        for cn, ct in cl:
            if ct in UNSUPPORTED_TYPES:
                fail("unsupported column type %s for content fingerprint in %s.%s" % (ct, d, t))
        h = "SHA2(%s,256)" % content_expr([c for c, _ in cl])
        order.append((d, t))
        stmts.append("SELECT '@@T';")
        stmts.append("SELECT COUNT(*),IFNULL(BIT_XOR(CAST(CONV(LEFT(%s,16),16,10) AS UNSIGNED)),0),"
                     "IFNULL(SUM(CAST(CONV(SUBSTRING(%s,17,8),16,10) AS UNSIGNED)),0) FROM %s.%s;" % (h, h, qi(d), qi(t)))
    stmts.append("COMMIT;")
    out = [ln for ln in m.run("\n".join(stmts)) if ln != ""]
    results = []
    i = 0
    while i < len(out):
        if out[i] != "@@T" or i + 1 >= len(out):
            fail("malformed content-digest stream")
        results.append(out[i + 1].split("\t"))
        i += 2
    if len(results) != len(order):
        fail("content digest count mismatch (%d != %d)" % (len(results), len(order)))
    # metadata must be unchanged between inventory and content phases (DDL guard)
    cats2, data2 = fetch_metadata(m, dbs)
    for name, _, keylen, _ in cats2:
        if summarize_category(data[name], keylen) != summarize_category(data2[name], keylen):
            fail("schema changed during fingerprinting (category %s): source not quiesced" % name)
    fp = {"format": FORMAT_FP, "server": {k: info[k] for k in ("version", "version_comment", "server_uuid",
          "lower_case_table_names", "series", "client")}, "databases": dbs, "categories": {}, "tables": {}}
    for name, vs, keylen, _ in cats:
        objs = summarize_category(data[name], keylen)
        fp["categories"][name] = {"version_sensitive": vs, "count": len(objs),
                                  "digest": sha256_bytes(canon(objs)), "objects": objs}
    for (d, t), r in zip(order, results):
        fp["tables"]["%s.%s" % (d, t)] = {"engine": dict(((a, b), e) for a, b, e in base)[(d, t)],
                                           "rows": int(r[0]), "digest": "%016x-%s" % (int(r[1]), r[2])}
    journals = {}
    for d, t, e in base:
        if t.lower() in JOURNAL_NAMES:
            journals.setdefault(d, []).append(t)
    for d in require_journal:
        if d not in journals:
            fail("required migration journal missing in %s" % d)
    fp["journals"] = {k: sorted(v) for k, v in sorted(journals.items())}
    fp["non_innodb_tables"] = sorted("%s.%s(%s)" % (d, t, e) for d, t, e in base if (e or "").upper() != "INNODB")
    fp["content_digest"] = sha256_bytes(canon(fp["tables"]))
    fp["schema_digest"] = sha256_bytes(canon({k: v["digest"] for k, v in fp["categories"].items()}))
    fp["snapshot_id"] = sha256_bytes(canon([fp["server"]["server_uuid"], dbs, fp["content_digest"], fp["schema_digest"]]))
    return fp


def diff_objs(a, b):
    out = []
    for k in sorted(set(a) | set(b)):
        if k not in b:
            out.append("missing-in-actual:" + k)
        elif k not in a:
            out.append("unexpected-in-actual:" + k)
        elif a[k] != b[k]:
            out.append("changed:" + k)
    return out


def do_compare(exp, act):
    if exp.get("format") != FORMAT_FP or act.get("format") != FORMAT_FP:
        fail("unsupported fingerprint format")
    failures, notes = [], []
    if exp["databases"] != act["databases"]:
        failures.append("database list differs")
    same_series = exp["server"]["series"] == act["server"]["series"]
    for name, ec in exp["categories"].items():
        ac = act["categories"].get(name)
        if ac is None:
            failures.append("category missing: " + name)
            continue
        if ec["digest"] != ac["digest"]:
            d = diff_objs(ec["objects"], ac["objects"])[:25]
            if ec["version_sensitive"] and not same_series:
                notes.append("version-sensitive category %s differs across server series %s->%s: %s" % (
                    name, exp["server"]["series"], act["server"]["series"], ", ".join(d)))
            else:
                failures.append("category %s differs: %s" % (name, ", ".join(d)))
    for key in sorted(set(exp["tables"]) | set(act["tables"])):
        e, a = exp["tables"].get(key), act["tables"].get(key)
        if e is None or a is None:
            failures.append("table presence differs: " + key)
        elif e["rows"] != a["rows"]:
            failures.append("row count differs: %s expected %d actual %d" % (key, e["rows"], a["rows"]))
        elif e["digest"] != a["digest"]:
            failures.append("content digest differs: " + key)
    if exp["journals"] != act["journals"]:
        failures.append("migration journal set differs")
    res = "FAIL" if failures else ("PASS_WITH_VERSION_NOTES" if notes else "PASS")
    return {"result": res, "failures": failures, "notes": notes}


def parse_grants(m):
    grants = []
    for ln in m.run("SHOW GRANTS;"):
        if not ln:
            continue
        mo = re.match(r"^GRANT (.+?) ON (\S+) TO ", ln)
        if not mo:
            fail("unrecognised grant (roles are not allowed): %s" % ln[:60])
        privs = [p.strip().upper() for p in mo.group(1).split(",")]
        go = ln.rstrip().endswith("WITH GRANT OPTION")
        grants.append((privs, mo.group(2), go))
    return grants


def do_preflight(m, expect_dbs, role):
    info = server_info(m)
    if info["series"] < [8, 0]:
        fail("unsupported MySQL series")
    ssl = m.rows("SHOW SESSION STATUS WHERE Variable_name IN ('Ssl_cipher','Ssl_version')", 2)
    ssl = {r[0]: r[1] for r in ssl}
    out = {"server": {k: info[k] for k in ("version", "version_comment", "server_uuid", "lower_case_table_names", "series", "client")},
           "tls": {"cipher": ssl.get("Ssl_cipher", ""), "version": ssl.get("Ssl_version", "")}}
    if not out["tls"]["cipher"]:
        fail("session is not using TLS (Ssl_cipher empty)")
    visible = sorted(unhex(r[0]) for r in m.rows("SELECT %s FROM information_schema.schemata" % F("schema_name"), 1))
    appdbs = [d for d in visible if d.lower() not in SYSTEM_DBS]
    if sorted(expect_dbs) != appdbs:
        fail("visible application databases %s != approved inventory %s" % (appdbs, sorted(expect_dbs)))
    out["visible_databases"] = appdbs
    if role == "export":
        grants = parse_grants(m)
        have_db = {d: set() for d in expect_dbs}
        glob = set()
        for privs, obj, go in grants:
            if go:
                fail("grant option present (not least-privilege)")
            if obj == "*.*":
                extra = set(privs) - EXPORT_GLOBAL_PRIVS
                if extra:
                    fail("excess global privileges: %s" % sorted(extra))
                glob |= set(privs)
                continue
            mo = re.match(r"^`((?:[^`]|``)+)`\.\*$", obj)
            if not mo:
                fail("table/column/pattern-level grant not allowed: %s" % obj[:60])
            db = mo.group(1).replace("``", "`")
            if db not in have_db:
                fail("grant on unapproved database %s" % db)
            extra = set(privs) - EXPORT_DB_PRIVS
            if extra:
                fail("excess privileges on %s: %s" % (db, sorted(extra)))
            have_db[db] |= set(privs)
        if "SHOW_ROUTINE" not in glob:
            fail("missing global SHOW_ROUTINE (routines would be silently omitted)")
        for db, p in have_db.items():
            if p != EXPORT_DB_PRIVS:
                fail("incomplete privileges on %s: missing %s" % (db, sorted(EXPORT_DB_PRIVS - p)))
        out["grants_digest"] = sha256_bytes(canon(sorted([sorted(p), o, g] for p, o, g in grants)))
        # engine inventory: only InnoDB application tables can be exported consistently
        eng = m.rows("SELECT %s,%s,%s,%s FROM information_schema.tables WHERE table_type='BASE TABLE' AND table_schema IN (%s)" % (
            F("table_schema"), F("table_name"), F("engine"), F("row_format"), in_list(expect_dbs)), 4)
        bad = sorted("%s.%s(%s)" % (unhex(r[0]), unhex(r[1]), unhex(r[2])) for r in eng if (unhex(r[2]) or "").upper() != "INNODB")
        if bad:
            fail("non-InnoDB application tables cannot be snapshot-consistent: %s" % ", ".join(bad))
        out["table_count"] = len(eng)
    cnt = {r[0]: int(r[1]) for r in m.rows("SHOW GLOBAL STATUS WHERE Variable_name IN (%s)" % ",".join("'%s'" % c for c in WRITE_COUNTERS), 2)}
    out["write_counters"] = cnt
    return out


# ---------------------------------------------------------------- bundles
def read_json(path):
    with open(path, "rb") as f:
        return json.loads(f.read().decode())


def check_private_file(path, what):
    st = os.lstat(path)
    if not stat.S_ISREG(st.st_mode):
        fail("%s must be a regular file" % what)
    if st.st_mode & 0o077:
        fail("%s must not be group/world accessible" % what)


def recipients_from(path):
    rec = []
    with open(path) as f:
        for ln in f:
            ln = ln.strip()
            if not ln or ln.startswith("#"):
                continue
            if not re.match(r"^age1[0-9a-z]{50,}$", ln):
                fail("recipients file may contain only public age1... recipients")
            rec.append(ln)
    if len(set(rec)) != len(rec):
        fail("duplicate age recipients")
    return rec


def load_trust(path):
    t = read_json(path)
    if t.get("format") != FORMAT_TRUST:
        fail("unsupported trust file format")
    return t


def ssh_verify(allowed, principal, sigfile, data_path):
    with open(data_path, "rb") as f:
        r = subprocess.run(["ssh-keygen", "-Y", "verify", "-f", allowed, "-I", principal, "-n", SIG_NAMESPACE, "-s", sigfile],
                           stdin=f, capture_output=True, text=True, env=clean_env())
    if r.returncode != 0:
        fail("signature verification FAILED (wrong signer, tampered envelope or wrong namespace)")


def atomic_publish(src, dst):
    if os.path.lexists(dst):
        fail("refusing to overwrite existing %s" % os.path.basename(dst))
    os.link(src, dst)  # fails if dst exists
    os.unlink(src)


def do_build_bundle(a):
    trust = load_trust(a.trust_file)
    check_private_file(a.signing_key, "signing key")
    pre, post, pf = read_json(a.pre_fp), read_json(a.post_fp), read_json(a.preflight)
    if pre["content_digest"] != post["content_digest"] or pre["schema_digest"] != post["schema_digest"]:
        fail("source changed during export window (pre/post fingerprints differ): not quiesced")
    if pre["server"]["server_uuid"] != post["server"]["server_uuid"]:
        fail("source server identity changed during export")
    deltas = {k: post_c - pf["write_counters"].get(k, 0) for k, post_c in read_json(a.post_counters).items()}
    rec = recipients_from(a.recipients)
    if len(rec) < trust.get("min_recipients", 2):
        fail("at least %d independent age recipients required" % trust.get("min_recipients", 2))
    if sorted(post["databases"]) != sorted(trust["expected_databases"]):
        fail("fingerprinted databases differ from trusted inventory")
    archive = a.archive
    base = os.path.basename(archive)
    work = tempfile.mkdtemp(prefix="bundle-", dir=a.out_dir)
    os.chmod(work, 0o700)
    try:
        files = [os.path.join(a.script_dir, n) for n in a.script_files]
        manifest = {
            "format": FORMAT_MANIFEST, "recovery_format_version": 1,
            "aiven_project": trust["aiven_project"], "aiven_service": trust["aiven_service"],
            "source_endpoint": trust["source_endpoint"], "databases": sorted(post["databases"]),
            "source_server": post["server"], "script_commit_sha": a.script_commit,
            "script_file_sha256": {os.path.basename(p): sha256_file(p) for p in files},
            "export_timestamp_utc": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "snapshot_id": post["snapshot_id"], "ciphertext": {"filename": base, "size": os.path.getsize(archive),
                                                                    "sha256": sha256_file(archive)},
            "fingerprint": post, "preflight": {k: pf[k] for k in ("tls", "grants_digest", "table_count") if k in pf},
            "write_counter_deltas": deltas,
            "object_storage_inventory": ({"status": "PROVIDED", "sha256": sha256_file(a.object_inventory)}
                                         if a.object_inventory else {"status": "NOT_PROVIDED"}),
            "age_recipients": rec,
            "attestations": {"network_restriction": "OPERATOR_ATTESTATION_ONLY"},
        }
        mpath = os.path.join(work, "manifest.json")
        with open(mpath, "wb") as f:
            f.write(canon(manifest))
        mage = os.path.join(work, base + ".manifest.json.age")
        r = subprocess.run(["age", "-R", a.recipients, "-o", mage, mpath], capture_output=True, text=True)
        if r.returncode != 0:
            fail("manifest encryption failed: " + r.stderr.strip()[:200])
        envelope = {"format": FORMAT_ENVELOPE, "recovery_format_version": 1,
                    "archive": manifest["ciphertext"],
                    "manifest": {"filename": os.path.basename(mage), "size": os.path.getsize(mage), "sha256": sha256_file(mage)},
                    "recipients_sha256": sha256_bytes(canon(rec)), "signer": trust["signer"]["principal"],
                    "created_utc": manifest["export_timestamp_utc"]}
        epath = os.path.join(work, base + ".envelope.json")
        with open(epath, "wb") as f:
            f.write(canon(envelope))
        r = subprocess.run(["ssh-keygen", "-Y", "sign", "-q", "-f", a.signing_key, "-n", SIG_NAMESPACE, epath],
                           capture_output=True, text=True, env=clean_env())
        if r.returncode != 0:
            fail("signing failed: " + r.stderr.strip()[:200])
        sig = epath + ".sig"
        ssh_verify(trust["signer"]["allowed_signers_file"], trust["signer"]["principal"], sig, epath)  # self-check against INDEPENDENT trust
        for p in (mage, epath, sig):
            os.chmod(p, 0o600)
            atomic_publish(p, os.path.join(a.out_dir, os.path.basename(p)))
    finally:
        shutil.rmtree(work, ignore_errors=True)
    print("bundle signed: %s.envelope.json (+ .sig, .manifest.json.age); snapshot_id=%s" % (base, post["snapshot_id"][:16]))


def age_decrypt_to(identity, src, dst):
    r = subprocess.run(["age", "-d", "-i", identity, "-o", dst, src], capture_output=True, text=True)
    if r.returncode != 0:
        fail("age decrypt failed (wrong identity, corrupt or truncated ciphertext)")
    os.chmod(dst, 0o600)


def do_verify_bundle(a):
    trust = load_trust(a.trust_file)
    prefix = a.bundle_prefix
    env_p, sig_p = prefix + ".envelope.json", prefix + ".envelope.json.sig"
    for p in (env_p, sig_p, a.archive):
        if not os.path.isfile(p) or os.path.islink(p):
            fail("missing or non-regular bundle file: " + os.path.basename(p))
    # 1) signature against INDEPENDENT trust anchor, before touching any ciphertext
    ssh_verify(trust["signer"]["allowed_signers_file"], trust["signer"]["principal"], sig_p, env_p)
    env = read_json(env_p)
    if env.get("format") != FORMAT_ENVELOPE or env.get("recovery_format_version") != 1:
        fail("unsupported envelope format/version")
    if env.get("signer") != trust["signer"]["principal"]:
        fail("envelope signer principal mismatch")
    # 2) ciphertext identity bound by the signature
    arch = env["archive"]
    if os.path.basename(a.archive) != arch["filename"] or os.path.getsize(a.archive) != arch["size"] or sha256_file(a.archive) != arch["sha256"]:
        fail("archive does not match signed envelope (substituted, truncated or corrupted)")
    mage = prefix + ".manifest.json.age"
    if not os.path.isfile(mage) or sha256_file(mage) != env["manifest"]["sha256"] or os.path.getsize(mage) != env["manifest"]["size"]:
        fail("encrypted manifest does not match signed envelope (substituted)")
    # 3) decrypt manifest, check every binding against trust anchors
    mpath = os.path.join(a.workdir, "manifest.json")
    age_decrypt_to(a.age_identity, mage, mpath)
    man = read_json(mpath)
    checks = [
        (man.get("format") == FORMAT_MANIFEST and man.get("recovery_format_version") == 1, "manifest format"),
        (man["aiven_project"] == trust["aiven_project"], "Aiven project"),
        (man["aiven_service"] == trust["aiven_service"], "Aiven service"),
        (man["source_endpoint"] == trust["source_endpoint"], "source endpoint identity"),
        (sorted(man["databases"]) == sorted(trust["expected_databases"]) and len(man["databases"]) == 4, "four-database inventory"),
        (man["ciphertext"] == arch, "ciphertext binding"),
        (sha256_bytes(canon(man["age_recipients"])) == env["recipients_sha256"], "recipient binding"),
        (man["fingerprint"]["snapshot_id"] == man["snapshot_id"], "snapshot id"),
    ]
    for ok, what in checks:
        if not ok:
            fail("manifest binding mismatch: " + what)
    with open(os.path.join(a.workdir, "expected-fingerprint.json"), "w") as f:
        json.dump(man["fingerprint"], f)
    os.chmod(os.path.join(a.workdir, "expected-fingerprint.json"), 0o600)
    with open(os.path.join(a.workdir, "source-facts.json"), "w") as f:
        json.dump({"source_server_uuid": man["source_server"]["server_uuid"], "source_series": man["source_server"]["series"],
                   "lower_case_table_names": man["source_server"]["lower_case_table_names"],
                   "source_host": man["source_endpoint"]["host"], "databases": man["databases"],
                   "snapshot_id": man["snapshot_id"], "journals": man["fingerprint"]["journals"],
                   "object_storage_inventory": man["object_storage_inventory"]}, f)
    os.chmod(os.path.join(a.workdir, "source-facts.json"), 0o600)
    print("bundle verified: signer=%s snapshot=%s databases=%d" % (env["signer"], man["snapshot_id"][:16], len(man["databases"])))


DANGEROUS = re.compile(
    r"^\s*(GRANT\b|REVOKE\b|CREATE\s+USER\b|ALTER\s+USER\b|DROP\s+USER\b|SET\s+PASSWORD\b|INSTALL\b|UNINSTALL\b|"
    r"CREATE\s+SERVER\b|ALTER\s+SERVER\b|DROP\s+SERVER\b|CREATE\s+(OR\s+REPLACE\s+)?(AGGREGATE\s+)?FUNCTION\b.*\bSONAME\b|"
    r"LOAD\s+(DATA|XML)\b|SYSTEM\b|SOURCE\b|DROP\s+(DATABASE|SCHEMA)\b|SET\s+(GLOBAL|PERSIST|PERSIST_ONLY)\b|"
    r"SHUTDOWN\b|KILL\b|CHANGE\s+(REPLICATION|MASTER)\b|START\s+(REPLICA|SLAVE|GROUP_REPLICATION)\b|CREATE\s+TABLESPACE\b|"
    r"CREATE\s+RESOURCE\s+GROUP\b|ALTER\s+INSTANCE\b|RESET\b|PURGE\b|FLUSH\b|CALL\b|DO\b|HANDLER\b|PREPARE\b|EXECUTE\b|"
    r"USE\s+`?(mysql|sys|information_schema|performance_schema)\b|INTO\s+(OUTFILE|DUMPFILE)\b)", re.I)
UNSAFE_SQL = re.compile(r"\\[a-zA-Z!.]|\bINTO\s+(OUTFILE|DUMPFILE)\b|@@\s*global\b", re.I)
QUOTED_SQL = re.compile(r"""'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"|\x60(?:[^\x60]|\x60\x60)*\x60""")

FEDERATED = re.compile(r"ENGINE\s*=\s*(FEDERATED|MYISAM|MEMORY|BLACKHOLE|CSV|ARCHIVE|NDB\w*)\b|\bCONNECTION\s*=", re.I)
CREATE_DB = re.compile(r"^\s*(?:/\*!\d+\s+)?CREATE\s+DATABASE\b(?:\s+/\*!\d+\s+IF\s+NOT\s+EXISTS\*/|\s+IF\s+NOT\s+EXISTS)?\s*`((?:[^`]|``)+)`", re.I)
USE_DB = re.compile(r"^\s*USE\s+`((?:[^`]|``)+)`\s*;", re.I)


def split_outside_quotes(line):
    """Return (segments, ok). Splits on ';' outside '..' ".." `..` strings (backslash escapes and doubling)
    and refuses comment openers outside strings in data lines. ok=False when a quote is unterminated."""
    segs, cur, i, n, q = [], [], 0, len(line), None
    while i < n:
        c = line[i]
        if q:
            cur.append(c)
            if c == "\\" and q != "`" and i + 1 < n:
                cur.append(line[i + 1]); i += 2; continue
            if c == q:
                if i + 1 < n and line[i + 1] == q:
                    cur.append(line[i + 1]); i += 2; continue
                q = None
        else:
            if c in "'\"`":
                q = c; cur.append(c)
            elif c == ";":
                segs.append("".join(cur)); cur = []
            else:
                cur.append(c)
        i += 1
    segs.append("".join(cur))
    return segs, q is None


def do_scan_sql(path, expected):
    """Defence-in-depth static scan of DECRYPTED, authenticated dump SQL. The trust boundary is the
    detached signature + authenticated decryption + disposable-target guard; this scan stops a signed
    but wrong/hostile script from reaching grants, users, other databases, files or outbound paths."""
    seen_create, seen_use, last = set(), set(), ""
    with open(path, "rb") as f:
        for n, raw in enumerate(f, 1):
            ln = raw.decode("utf-8", "replace")
            if ln.strip():
                last = ln.strip()
            segs, closed = split_outside_quotes(ln.rstrip("\n"))
            if not closed and ln.startswith("INSERT INTO "):
                fail("unterminated string in data statement at line %d" % n)
            if not ln.lstrip().startswith("-- ") and UNSAFE_SQL.search(QUOTED_SQL.sub("''", ln)):
                fail("unsafe client command or file/global SQL at line %d" % n)
            is_insert = ln.startswith("INSERT INTO ") or ln.startswith("REPLACE INTO ")
            if is_insert:
                body = segs[0]
                if len(segs) > 2 or (len(segs) == 2 and segs[1].strip() != "") or not ln.rstrip().endswith(";"):
                    fail("data statement at line %d contains extra statements" % n)
                if re.search(r"/\*|--\s|#", re.sub(r"'(?:[^'\\]|\\.|'')*'", "''", body)):
                    fail("comment marker outside string in data statement at line %d" % n)
                continue
            for seg in segs:
                s_ = re.sub(r"^\s*/\*!\d*\s*", "", seg)
                if DANGEROUS.match(s_):
                    fail("dangerous statement at line %d (%s...)" % (n, s_.strip()[:24]))
                if FEDERATED.search(re.sub(r"'(?:[^'\\]|\\.|'')*'", "''", s_)):
                    fail("non-InnoDB/federated engine or CONNECTION clause at line %d" % n)
                mo = CREATE_DB.match(seg)
                if mo:
                    seen_create.add(mo.group(1).replace("``", "`"))
                mu = USE_DB.match(seg + ";")
                if mu:
                    seen_use.add(mu.group(1).replace("``", "`"))
    if not last.startswith("-- Dump completed on"):
        fail("dump trailer missing: export was truncated or terminated mid-stream")
    if seen_create != set(expected):
        fail("CREATE DATABASE set %s != approved four databases" % sorted(seen_create))
    if not seen_use <= set(expected) or not seen_use:
        fail("USE of unapproved database: %s" % sorted(seen_use - set(expected)))
    print("sql scan ok: creates=%d uses=%d trailer=present" % (len(seen_create), len(seen_use)))


def parse_cnf(path):
    out = {}
    with open(path) as f:
        for ln in f:
            ln = ln.strip()
            if not ln or ln.startswith(("#", ";")) or ln == "[client]":
                continue
            if ln.startswith("[") or ln.startswith("!") or "=" not in ln:
                fail("unsafe option file structure")
            k, v = ln.split("=", 1)
            k, v = k.strip().lower(), v.strip()
            if k in out:
                fail("duplicate option " + k)
            out[k] = v
    return out


def do_check_client_config(cnf_path, trust_path):
    """Bind the exact endpoint (host:port) and CA bytes to the operator-held trust file."""
    check_private_file(cnf_path, "client option file")
    trust = load_trust(trust_path)
    c = parse_cnf(cnf_path)
    ep = trust["source_endpoint"]
    if c.get("host", "").lower() != ep["host"].lower() or int(c.get("port", "3306")) != int(ep["port"]):
        fail("client endpoint %s:%s is not the trusted Aiven endpoint" % (c.get("host"), c.get("port", "3306")))
    if c.get("ssl-mode") != "VERIFY_IDENTITY":
        fail("ssl-mode must be VERIFY_IDENTITY")
    ca = c.get("ssl-ca", "")
    if not ca or not os.path.isfile(ca) or sha256_file(ca) != trust["ssl_ca_sha256"]:
        fail("ssl-ca is missing or does not match the trusted CA digest")
    if c.get("user", "").lower() in ("avnadmin", "root", ""):
        fail("administrator identity refused")
    print("client config bound to trusted endpoint %s:%s (CA digest matches)" % (ep["host"], ep["port"]))


def do_target_check(m, cnf_path, a):
    c = parse_cnf(cnf_path)
    host = c.get("host", "localhost").lower()
    allowed = {"localhost", "127.0.0.1", "::1"} | set(h.lower() for h in a.allowed_hosts)
    if host.endswith(".aivencloud.com") or host == a.source_host.lower():
        fail("restore target resolves to the Aiven/source endpoint: refused")
    if "socket" not in c and host not in allowed:
        fail("restore target host %s is not an approved disposable host" % host)
    info = server_info(m)
    if info["server_uuid"] != a.expected_uuid:
        fail("target server identity mismatch (not the independently expected disposable server)")
    if info["server_uuid"] == a.source_uuid:
        fail("target server identity equals the source: refused")
    if info["event_scheduler"].upper() != "OFF":
        fail("event scheduler is not OFF on the target (events could execute during restore)")
    if info["read_only"] not in ("0", "OFF"):
        fail("target is read-only")
    if info["series"] < json.loads(a.source_series):
        fail("target server series older than the source series")
    if info["lower_case_table_names"] != a.source_lctn:
        fail("lower_case_table_names differs from source")
    sdb = [unhex(r[0]) for r in m.rows("SELECT %s FROM information_schema.schemata" % F("schema_name"), 1)]
    occupied = sorted(d for d in sdb if d.lower() not in SYSTEM_DBS)
    if occupied:
        fail("target is occupied by existing application databases: %s" % ", ".join(occupied))
    rep = m.run("SHOW REPLICA STATUS;") if info["series"] >= [8, 0] else []
    if any(x for x in rep):
        fail("target is a replica: refused")
    nusers = int(m.rows("SELECT COUNT(*) FROM mysql.user WHERE user NOT IN ('root','mysql.sys','mysql.session','mysql.infoschema','debian-sys-maint')", 1)[0][0])
    print("target ok: server=%s series=%s empty=yes events=OFF extra_accounts=%d" % (info["version"], ".".join(map(str, info["series"])), nusers))


def main():
    ap = argparse.ArgumentParser()
    sp = ap.add_subparsers(dest="cmd", required=True)
    def common(p):
        p.add_argument("--defaults-file", required=True)
        p.add_argument("--mysql-bin", default="mysql")
    p = sp.add_parser("preflight"); common(p)
    p.add_argument("--databases", required=True); p.add_argument("--role", choices=["export", "target"], default="export")
    p.add_argument("--out", required=True)
    p = sp.add_parser("snapshot"); common(p)
    p.add_argument("--databases", required=True); p.add_argument("--require-journal", default="")
    p.add_argument("--out", required=True)
    p = sp.add_parser("counters"); common(p); p.add_argument("--out", required=True)
    p = sp.add_parser("compare"); p.add_argument("--expected", required=True); p.add_argument("--actual", required=True)
    p.add_argument("--report", required=True)
    p = sp.add_parser("build-bundle")
    for n in ("trust-file", "signing-key", "pre-fp", "post-fp", "preflight", "post-counters", "recipients", "archive",
              "out-dir", "script-dir", "script-commit"):
        p.add_argument("--" + n, required=True)
    p.add_argument("--script-files", nargs="+", required=True); p.add_argument("--object-inventory", default="")
    p = sp.add_parser("verify-bundle")
    for n in ("trust-file", "bundle-prefix", "archive", "age-identity", "workdir"):
        p.add_argument("--" + n, required=True)
    p = sp.add_parser("scan-sql"); p.add_argument("--sql", required=True); p.add_argument("--databases", required=True)
    p = sp.add_parser("check-client-config"); p.add_argument("--defaults-file", required=True); p.add_argument("--trust-file", required=True)
    p = sp.add_parser("target-check"); common(p)
    for n in ("expected-uuid", "source-uuid", "source-series", "source-lctn", "source-host"):
        p.add_argument("--" + n, required=True)
    p.add_argument("--allowed-hosts", nargs="*", default=[])
    a = ap.parse_args()
    try:
        if a.cmd == "preflight":
            m = Mysql(a.defaults_file, a.mysql_bin)
            res = do_preflight(m, a.databases.split(","), a.role)
            json.dump(res, open(a.out, "w")); os.chmod(a.out, 0o600)
            print("preflight ok: server %s tls=%s %s" % (res["server"]["version"], res["tls"]["version"], res["tls"]["cipher"]))
        elif a.cmd == "snapshot":
            m = Mysql(a.defaults_file, a.mysql_bin)
            fp = do_snapshot(m, a.databases.split(","), a.databases.split(","), [x for x in a.require_journal.split(",") if x])
            json.dump(fp, open(a.out, "w")); os.chmod(a.out, 0o600)
            print("snapshot ok: %d tables, content=%s schema=%s non_innodb=%d" % (
                len(fp["tables"]), fp["content_digest"][:16], fp["schema_digest"][:16], len(fp["non_innodb_tables"])))
        elif a.cmd == "counters":
            m = Mysql(a.defaults_file, a.mysql_bin)
            cnt = {r[0]: int(r[1]) for r in m.rows("SHOW GLOBAL STATUS WHERE Variable_name IN (%s)" % ",".join("'%s'" % c for c in WRITE_COUNTERS), 2)}
            json.dump(cnt, open(a.out, "w")); os.chmod(a.out, 0o600)
        elif a.cmd == "compare":
            res = do_compare(read_json(a.expected), read_json(a.actual))
            json.dump(res, open(a.report, "w"), indent=1); os.chmod(a.report, 0o600)
            for n in res["notes"]:
                print("NOTE: " + n)
            if res["result"] == "FAIL":
                for f_ in res["failures"]:
                    print("MISMATCH: " + f_, file=sys.stderr)
                fail("fingerprint comparison FAILED (%d mismatches)" % len(res["failures"]))
            print("compare %s" % res["result"])
        elif a.cmd == "build-bundle":
            do_build_bundle(a)
        elif a.cmd == "verify-bundle":
            do_verify_bundle(a)
        elif a.cmd == "scan-sql":
            do_scan_sql(a.sql, a.databases.split(","))
        elif a.cmd == "check-client-config":
            do_check_client_config(a.defaults_file, a.trust_file)
        elif a.cmd == "target-check":
            do_target_check(Mysql(a.defaults_file, a.mysql_bin), a.defaults_file, a)
    except Fail as e:
        print("RECOVERY_FAIL: %s" % e, file=sys.stderr)
        sys.exit(2)
    except Exception as e:  # fail closed on ANY unexpected error; never a bare traceback with rc=1
        print("RECOVERY_FAIL: unexpected error (%s: %s)" % (type(e).__name__, str(e)[:120]), file=sys.stderr)
        sys.exit(2)
    finally:
        if _HOME:
            shutil.rmtree(_HOME, ignore_errors=True)


if __name__ == "__main__":
    main()
