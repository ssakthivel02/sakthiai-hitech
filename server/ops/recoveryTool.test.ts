import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// Real (non-mock) tests of scripts/recovery/recovery_tool.py that need NO database server:
//   - the static SQL scanner used before any restore import
//   - detached-signature verification, run with the real ssh-keygen (Ed25519), proving that forged,
//     tampered, substituted or wrongly-signed bundles are rejected BEFORE any decryption or SQL.
// MySQL-version behaviour is NOT covered here; see recoveryQualification.test.ts.
const tool = fileURLToPath(new URL("../../scripts/recovery/recovery_tool.py", import.meta.url));
const DBS = "sakthiai_preview,kirthiverse_preview,ramaverse_preview,defaultdb";
const roots: string[] = [];
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }); });
const tmp = () => { const d = mkdtempSync(join(tmpdir(), "recovery-tool-")); roots.push(d); return d; };
const has = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: "utf8" }).error === undefined;
const py = (args: string[]) => spawnSync("python3", ["-I", tool, ...args], { encoding: "utf8", timeout: 30_000 });

const header = DBS.split(",").map((d) => `CREATE DATABASE /*!32312 IF NOT EXISTS*/ \`${d}\`;\nUSE \`${d}\`;`).join("\n");
const goodDump = `-- MySQL dump\n${header}\nCREATE TABLE \`t\` (\`a\` int) ENGINE=InnoDB;\nINSERT INTO \`t\` VALUES (1),(2);\n-- Dump completed on 2026-12-13 10:00:00\n`;

function scan(sql: string) {
  const dir = tmp(); const f = join(dir, "dump.sql"); writeFileSync(f, sql);
  return py(["scan-sql", "--sql", f, "--databases", DBS]);
}

describe("restore SQL scanner (pure, no database)", () => {
  it("accepts a complete dump of exactly the four approved databases", () => {
    const r = scan(goodDump);
    expect(r.status, r.stderr).toBe(0);
  });
  it("rejects a dump with no completion trailer (mid-stream termination)", () => {
    const r = scan(goodDump.replace(/-- Dump completed.*\n/, ""));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("dump trailer missing");
  });
  it.each([
    ["mysql shell command", "\\! touch X"],
    ["mysql source command", "\\. f"],
    ["mysql short command", "\\q"],
    ["SELECT OUTFILE", "SELECT 1 INTO OUTFILE '/tmp/x';"],
    ["SELECT DUMPFILE", "SELECT 1 INTO DUMPFILE '/tmp/x';"],
    ["global assignment", "SET @@global.event_scheduler=ON;"],
    ["GRANT", "GRANT ALL ON *.* TO 'x'@'%';"],
    ["DROP DATABASE", "DROP DATABASE mysql;"],
    ["CREATE USER", "CREATE USER 'x'@'%' IDENTIFIED BY 'y';"],
    ["SET GLOBAL", "SET GLOBAL event_scheduler=ON;"],
    ["LOAD DATA", "LOAD DATA INFILE '/etc/passwd' INTO TABLE t;"],
    ["versioned-comment GRANT", "/*!50000 GRANT ALL ON *.* TO 'x'@'%' */;"],
    ["multi-statement on one line", "SELECT 1; DROP DATABASE mysql;"],
    ["USE of a system schema", "USE `mysql`;"],
    ["non-InnoDB engine", "CREATE TABLE `m` (`a` int) ENGINE=MyISAM;"],
    ["federated connection", "CREATE TABLE `f` (`a` int) ENGINE=FEDERATED CONNECTION='mysql://u@h/d/t';"],
  ])("rejects %s inside an otherwise valid dump", (_n, stmt) => {
    const r = scan(goodDump.replace("INSERT INTO", stmt + "\nINSERT INTO"));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("RECOVERY_FAIL");
  });
  it("rejects statements smuggled after an INSERT on the same line", () => {
    const r = scan(goodDump.replace("(2);", "(2);DROP DATABASE mysql;"));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("data statement");
  });
  it("does NOT reject a semicolon or keyword inside a quoted string value", () => {
    const r = scan(goodDump.replace("(1),(2);", "('a; DROP DATABASE x; -- b'),(2);"));
    expect(r.status, r.stderr).toBe(0);
  });
  it("rejects a dump that creates an unapproved database", () => {
    const r = scan(goodDump.replace("-- Dump completed", "CREATE DATABASE `evil`;\n-- Dump completed"));
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("approved four databases");
  });
});

const haveSsh = has("ssh-keygen", ["-?"]);
describe.skipIf(!haveSsh)("signed envelope verification with real Ed25519 (ssh-keygen); rejects before any decrypt/SQL", () => {
  function fixture() {
    const dir = tmp(); chmodSync(dir, 0o700);
    const sh = (cmd: string, args: string[], input?: string) => {
      const r = spawnSync(cmd, args, { encoding: "utf8", input });
      if (r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.stderr}`);
    };
    const mkKey = (name: string) => { sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", join(dir, name)]); };
    mkKey("trusted"); mkKey("attacker");
    const pub = (n: string) => readFileSync(join(dir, n + ".pub"), "utf8").split(" ").slice(0, 2).join(" ");
    const allowed = join(dir, "allowed_signers");
    writeFileSync(allowed, `recovery-signer@sakthiai namespaces="sakthiai-recovery" ${pub("trusted")}\n`);
    const trust = join(dir, "trust.json");
    writeFileSync(trust, JSON.stringify({
      format: "sakthiai.recovery-trust/v1", aiven_project: "ssakthivel02-7661", aiven_service: "hitech-preview-mysql",
      source_endpoint: { host: "x.aivencloud.com", port: 3306 }, ssl_ca_sha256: "0".repeat(64),
      expected_databases: DBS.split(","), min_recipients: 2,
      signer: { principal: "recovery-signer@sakthiai", allowed_signers_file: allowed },
    }), { mode: 0o600 });
    const archive = join(dir, "bundle.sql.gz.age");
    const archiveBytes = Buffer.from("ciphertext-bytes-for-test");
    writeFileSync(archive, archiveBytes);
    const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
    const envelope = {
      format: "sakthiai.recovery-envelope/v1", recovery_format_version: 1, signer: "recovery-signer@sakthiai",
      archive: { filename: "bundle.sql.gz.age", size: archiveBytes.length, sha256: sha(archiveBytes) },
      manifest: { filename: "bundle.sql.gz.age.manifest.json.age", size: 3, sha256: sha(Buffer.from("abc")) },
      recipients_sha256: "0".repeat(64), created_utc: "2026-12-13T00:00:00Z",
    };
    writeFileSync(archive + ".manifest.json.age", "abc");
    const env = archive + ".envelope.json";
    const sign = (key: string, ns = "sakthiai-recovery") => {
      rmSync(env + ".sig", { force: true });
      sh("ssh-keygen", ["-q", "-Y", "sign", "-f", join(dir, key), "-n", ns, env]);
    };
    writeFileSync(env, JSON.stringify(envelope));
    sign("trusted");
    const verify = () => py(["verify-bundle", "--trust-file", trust, "--bundle-prefix", archive, "--archive", archive,
      "--age-identity", join(dir, "no-such-identity"), "--workdir", dir]);
    return { dir, archive, env, trust, verify, sign, envelope, sha };
  }
  // The valid-signature case proceeds to manifest DECRYPTION (which fails here: no real age manifest), so a
  // rejection at the SIGNATURE or BINDING stage is distinguishable from one at the decrypt stage.
  it("positive control: a correctly signed, consistent envelope passes signature + ciphertext binding", () => {
    const f = fixture();
    const r = f.verify();
    expect(r.status).toBe(2);
    expect(r.stderr).toContain("age decrypt failed"); // got past signature and hash checks
  });
  it("rejects a re-signed envelope from an attacker key (wrong signer)", () => {
    const f = fixture(); f.sign("attacker");
    expect(f.verify().stderr).toContain("signature verification FAILED");
  });
  it("rejects a signature made in a different namespace", () => {
    const f = fixture(); f.sign("trusted", "other-namespace");
    expect(f.verify().stderr).toContain("signature verification FAILED");
  });
  it("rejects an envelope modified after signing", () => {
    const f = fixture();
    writeFileSync(f.env, readFileSync(f.env, "utf8").replace('"recovery_format_version":1', '"recovery_format_version":2'));
    expect(f.verify().stderr).toContain("signature verification FAILED");
  });
  it("rejects archive substitution / forged archive with a matching .sha256 (hash is bound by the signature)", () => {
    const f = fixture();
    writeFileSync(f.archive, "attacker-built-archive");
    writeFileSync(f.archive + ".sha256", `${f.sha(Buffer.from("attacker-built-archive"))}  bundle.sql.gz.age\n`);
    expect(f.verify().stderr).toContain("does not match signed envelope");
  });
  it("rejects manifest substitution", () => {
    const f = fixture(); writeFileSync(f.archive + ".manifest.json.age", "xyz");
    expect(f.verify().stderr).toContain("encrypted manifest does not match signed envelope");
  });
  it("does not trust a public key supplied inside the bundle directory", () => {
    const f = fixture();
    copyFileSync(join(f.dir, "attacker.pub"), join(f.dir, "bundle.allowed_signers"));
    f.sign("attacker");
    expect(f.verify().stderr).toContain("signature verification FAILED");
  });
  it("rejects a missing signature file", () => {
    const f = fixture(); rmSync(f.env + ".sig");
    expect(f.verify().status).toBe(2);
  });
});

// Genuine cross-version qualification. Needs a prepared rig (real mysqld pair, real age, real TLS); it is
// SKIPPED in ordinary CI and must never be reported as passing when skipped.
const qual = process.env.RECOVERY_QUAL_Q;
describe.skipIf(!qual)("GENUINE qualification matrix (real mysqld + TLS + age + Ed25519)", () => {
  it("failure-injection matrix reports zero failures", () => {
    const harness = fileURLToPath(new URL("../../scripts/recovery/failure-injection.sh", import.meta.url));
    mkdirSync(join(qual!, "out"), { recursive: true });
    const r = spawnSync("bash", [harness], { encoding: "utf8", timeout: 600_000, env: { ...process.env, RESULTS: join(qual!, "out", "matrix.txt"), Q: qual! } });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    expect(r.stdout).toMatch(/SUMMARY pass=\d+ fail=0/);
  });
});
