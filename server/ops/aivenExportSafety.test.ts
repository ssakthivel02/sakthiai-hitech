import { afterEach, describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../../scripts/aiven-export-shared-mysql.sh", import.meta.url));
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "sakthiai-export-offline-"));
  roots.push(root);
  const bin = join(root, "mock-bin");
  const output = join(root, "encrypted-output");
  mkdirSync(bin, { mode: 0o700 });
  mkdirSync(output, { mode: 0o700 });
  const cnf = join(root, "mysql-client.cnf");
  const recipients = join(root, "recipients.txt");
  const argsFile = join(root, "dump-args.txt");
  writeFileSync(cnf, [
    "[client]", "host=preview.test.aivencloud.com", "user=backup_reader",
    "password=offline-test-only", "ssl-mode=VERIFY_IDENTITY", "ssl-ca=/mock/trusted-ca.pem", "",
  ].join("\n"), { mode: 0o600 });
  chmodSync(cnf, 0o600);
  writeFileSync(recipients, "age1offline-mock-public-recipient\n", { mode: 0o600 });
  const trust = join(root, "trust.json");
  const signKey = join(root, "signing-key");
  writeFileSync(trust, "{}\n", { mode: 0o600 }); // deliberately NOT a valid trust file
  writeFileSync(signKey, "placeholder\n", { mode: 0o600 });
  const executable = (name: string, lines: string[]) => {
    const path = join(bin, name);
    writeFileSync(path, ["#!/usr/bin/env bash", "set -euo pipefail", ...lines, ""].join("\n"), { mode: 0o700 });
    chmodSync(path, 0o700);
  };
  // Mirrors REAL clients: MySQL 8.0.46 mysqldump does not advertise --no-login-paths and exits
  // "unknown option" if given it, so the mock must reject it unless MOCK_HELP_HAS_NLP=YES.
  executable("mysqldump", [
    'if [[ "${1:-}" == "--help" ]]; then',
    '  echo "  --defaults-file=#   Only read default options from the given file #."',
    '  [[ "${MOCK_HELP_HAS_NLP:-NO}" == "YES" ]] && echo "  --no-login-paths    Skip login path file."',
    "  exit 0",
    "fi",
    '[[ "$1" == "--defaults-file=$MYSQL_CLIENT_CNF" ]] || exit 86',
    '[[ "${MYSQL_TEST_LOGIN_FILE:-}" == "/dev/null" ]] || exit 89',
    'for a in "$@"; do if [[ "$a" == "--no-login-paths" && "${MOCK_HELP_HAS_NLP:-NO}" != "YES" ]]; then echo "mysqldump: [ERROR] unknown option \'--no-login-paths\'." >&2; exit 2; fi; done',
    'printf "%s\\n" "$*" > "$MOCK_ARGS_FILE"',
    "printf 'OFFLINE_SQL_FIXTURE_ONLY\\n'",
  ]);
  // This age shim does NOT encrypt; it exists only to verify shell control flow.
  executable("age", [
    '[[ "$1" == "-R" && "$2" == "$AGE_RECIPIENTS_FILE" ]] || exit 87',
    'if [[ "$MOCK_AGE_FAIL" == "YES" ]]; then exit 88; fi',
    "printf 'MOCK_ONLY_NOT_ENCRYPTION:'",
    "cat",
  ]);
  executable("date", ["printf '20261129T140000Z\\n'"]);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: bin + ":" + (process.env.PATH ?? "/usr/bin:/bin"),
    MYSQL_CLIENT_CNF: cnf,
    AGE_RECIPIENTS_FILE: recipients,
    CIPHERTEXT_OUTPUT_DIR: output,
    RECOVERY_TRUST_FILE: trust,
    SIGNING_KEY_FILE: signKey,
    MOCK_ARGS_FILE: argsFile,
    MOCK_AGE_FAIL: "NO",
    APPROVED_EXPORT_WINDOW: "YES",
    SECURE_SOURCE_NETWORK_VERIFIED: "YES",
    READ_ONLY_USER_VERIFIED: "YES",
    SOURCE_WRITES_QUIESCED: "YES",
    CONFIRM_SOURCE_PROJECT: "ssakthivel02-7661",
    CONFIRM_SOURCE_SERVICE: "hitech-preview-mysql",
    CONFIRM_DATABASE_SET: "sakthiai_preview,kirthiverse_preview,ramaverse_preview,defaultdb",
  };
  const run = (override: NodeJS.ProcessEnv = {}) =>
    spawnSync("bash", [script], { env: { ...env, ...override }, encoding: "utf8", timeout: 15_000 });
  return { output, cnf, argsFile, run };
}

// SCOPE NOTE: these tests use mock mysqldump/age binaries. They verify ONLY pre-connection refusals and
// shell control flow. They give NO MySQL-version-compatibility, encryption or signature credit; genuine
// qualification lives in scripts/recovery/failure-injection.sh (see recoveryQualification.test.ts).
describe("shared Aiven export helper — offline pre-connection refusals (mocks, control flow only)", () => {
  it("refuses a run without an explicit approval window before reaching mysqldump", () => {
    const f = setup();
    const result = f.run({ APPROVED_EXPORT_WINDOW: "NO" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not approved");
    expect(readdirSync(f.output)).toEqual([]);
  });

  it("refuses each missing or incorrect recovery authorization before dumping", () => {
    const cases = [
      ["SECURE_SOURCE_NETWORK_VERIFIED", "NO", "Restricted source network"],
      ["READ_ONLY_USER_VERIFIED", "NO", "least-privilege export user"],
      ["SOURCE_WRITES_QUIESCED", "NO", "not confirmed quiesced"],
      ["CONFIRM_SOURCE_PROJECT", "wrong-project", "Unexpected Aiven source project"],
      ["CONFIRM_SOURCE_SERVICE", "wrong-service", "Unexpected Aiven source service"],
      ["CONFIRM_DATABASE_SET", "defaultdb", "Database inventory/scope"],
    ] as const;
    for (const [key, value, message] of cases) {
      const f = setup();
      for (const invalid of ["", value]) {
        const result = f.run({ [key]: invalid });
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(message);
        expect(existsSync(f.argsFile)).toBe(false);
        expect(readdirSync(f.output)).toEqual([]);
      }
    }
  });

  it("refuses Aiven's administrator account even when all manual flags are set", () => {
    const f = setup();
    const data = readFileSync(f.cnf, "utf8").replace("user=backup_reader", "user=avnadmin");
    writeFileSync(f.cnf, data, { mode: 0o600 });
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("non-admin");
    expect(readdirSync(f.output)).toEqual([]);
  });

  it("rejects an overriding mysqldump account group", () => {
    const f = setup();
    writeFileSync(f.cnf, readFileSync(f.cnf, "utf8") + "\n[mysqldump]\nuser=avnadmin\n", { mode: 0o600 });
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Unsafe client options");
    expect(readdirSync(f.output)).toEqual([]);
  });

  it("rejects !include, duplicate TLS settings and extra client groups", () => {
    for (const injection of ["!include /tmp/another.cnf", "ssl-mode=DISABLED", "[client]\nuser=avnadmin"]) {
      const f = setup();
      writeFileSync(f.cnf, readFileSync(f.cnf, "utf8") + "\n" + injection + "\n", { mode: 0o600 });
      const result = f.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsafe client options");
      expect(readdirSync(f.output)).toEqual([]);
    }
  });

  it("rejects quoted and escaped usernames before invoking the dump", () => {
    for (const candidate of ['"avnadmin"', "'avnadmin'", '"root"', "avn\\sadmin"]) {
      const f = setup();
      const contents = readFileSync(f.cnf, "utf8").replace("user=backup_reader", "user=" + candidate);
      writeFileSync(f.cnf, contents, { mode: 0o600 });
      const result = f.run();
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain("Unsafe client options");
      expect(readdirSync(f.output)).toEqual([]);
    }
  });

  it("fails closed BEFORE dumping when the source cannot be independently proven (no trust-file match, no connection)", () => {
    const f = setup();
    const result = f.run();
    expect(result.status).not.toBe(0);
    expect(existsSync(f.argsFile)).toBe(false); // mock mysqldump was never reached
    expect(readdirSync(f.output).filter((n) => !n.startsWith(".export-work"))).toEqual([]);
  });

  it("keeps login-path isolation, safe feature detection and signed-bundle gates in the export script", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('MYSQL_TEST_LOGIN_FILE=/dev/null mysqldump --defaults-file="$MYSQL_CLIENT_CNF"');
    expect(source).not.toContain("--defaults-extra-file");
    // feature detection must not be a pipeline (pipefail + grep -q SIGPIPE could silently pick the wrong option)
    expect(source).toContain('help_text="$(mysqldump --help');
    expect(source).not.toMatch(/mysqldump --help[^\n]*\|\s*grep/);
    for (const gate of ["check-client-config", "preflight", "build-bundle", "RECOVERY_TRUST_FILE", "SIGNING_KEY_FILE"]) {
      expect(source).toContain(gate);
    }
  });

  it("uses PID-scoped temporary files and atomic publication to prevent cross-run clobber", () => {
    const source = readFileSync(script, "utf8");
    expect(source).toContain('set -o noclobber');
    expect(source).toContain('partial="$file.partial.$$"');
    expect(source).toContain('ln -- "$partial" "$file"');
  });
});
