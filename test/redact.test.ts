import { test } from "node:test";
import assert from "node:assert/strict";
import { redactSecrets } from "../src/redact";

// Fake values with the real formats; none of these are live credentials
const GITHUB = "ghp_" + "a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";
const AWS = "AKIA" + "IOSFODNN7EXAMPLE";
const SLACK = "xoxb-" + "1234567890-abcdefghij";
const JWT =
  "eyJhbGciOiJIUzI1NiJ9" +
  ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" +
  ".dozjgNryP4J3jVmNHl0w5N";

test("masks token formats and keeps the rest of the line", () => {
  const log = [
    `git clone https://x-access-token:${GITHUB}@github.com/acme/app.git`,
    `export AWS_ACCESS_KEY_ID=${AWS}`,
    `curl -H "Authorization: Bearer ${JWT}" https://api.example.com`,
    `SLACK_TOKEN=${SLACK}`,
    "npm ERR! code ERESOLVE"
  ].join("\n");
  const { text, count } = redactSecrets(log);
  for (const secret of [GITHUB, AWS, SLACK, JWT]) {
    assert.ok(!text.includes(secret), `${secret.slice(0, 6)} was not masked`);
  }
  assert.ok(count >= 4);
  assert.match(text, /github\.com\/acme\/app\.git/);
  assert.match(text, /npm ERR! code ERESOLVE/);
});

test("masks passwords in URLs and secret assignments, keeping the key name", () => {
  const { text } = redactSecrets(
    [
      "DATABASE_URL=postgres://app:s3cretPassw0rd@db.internal:5432/app",
      'DB_PASSWORD="hunter2hunter2"',
      "api_key: 9f8e7d6c5b4a3210"
    ].join("\n")
  );
  assert.ok(!text.includes("s3cretPassw0rd"));
  assert.ok(!text.includes("hunter2hunter2"));
  assert.ok(!text.includes("9f8e7d6c5b4a3210"));
  assert.match(text, /postgres:\/\/app:\[REDACTED\]@db\.internal/);
  assert.match(text, /DB_PASSWORD="\[REDACTED\]/);
  assert.match(text, /api_key: \[REDACTED\]/);
});

test("masks a private key block", () => {
  const { text } = redactSecrets(
    "-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\n-----END RSA PRIVATE KEY-----"
  );
  assert.equal(text, "[REDACTED]");
});

test("leaves ordinary CI error lines alone", () => {
  const log = [
    "Error: Input required and not supplied: token",
    "Error: secret API_KEY not found",
    "FAILED tests/test_api.py::test_login - AssertionError: 500 != 200",
    "##[error]Process completed with exit code 1."
  ].join("\n");
  assert.deepEqual(redactSecrets(log), { text: log, count: 0 });
});
