import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, loadConfig, parseEnvFile, readDotEnv } from "../src/config.ts";

const REQUIRED_ENV: Record<string, string> = {
  GITHUB_TOKEN: "gh-token",
  GITHUB_REPO: "team/calc-kit",
  SONAR_TOKEN: "sonar-token",
  SONAR_PROJECT_KEY: "team_slop-desk",
};

test("parseEnvFile reads comments, blank lines, export and quoted values", () => {
  const parsed = parseEnvFile(
    [
      "# a comment",
      "",
      "PLAIN=value",
      "export EXPORTED=yes",
      'DOUBLE="hello world"',
      "SINGLE='keep \\n as is'",
      'ESCAPED="line1\\nline2"',
      "WITH_EQUALS=https://example.com/?a=1",
      "no equals sign",
      "1INVALID=skipped",
      "EMPTY=",
    ].join("\r\n"),
  );

  assert.deepEqual(parsed, {
    PLAIN: "value",
    EXPORTED: "yes",
    DOUBLE: "hello world",
    SINGLE: "keep \\n as is",
    ESCAPED: "line1\nline2",
    WITH_EQUALS: "https://example.com/?a=1",
    EMPTY: "",
  });
});

test("readDotEnv loads values, does not override existing ones, and tolerates a missing file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "slop-config-"));
  try {
    const path = join(dir, ".env");
    await writeFile(path, "GITHUB_REPO=from-file/calc-kit\nVERDICTS_DIR=from-file\nNEW_KEY=fresh\n", "utf8");

    const env: Record<string, string | undefined> = { GITHUB_REPO: "from-env/calc-kit" };
    const loaded = readDotEnv(path, env);

    assert.equal(env.GITHUB_REPO, "from-env/calc-kit");
    assert.equal(env.VERDICTS_DIR, "from-file");
    assert.equal(env.NEW_KEY, "fresh");
    assert.deepEqual(loaded.sort(), ["NEW_KEY", "VERDICTS_DIR"]);

    assert.deepEqual(readDotEnv(join(dir, "missing.env"), env), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("loadConfig uses defaults when only the required values are set", () => {
  const config = loadConfig({ ...REQUIRED_ENV });

  assert.equal(config.githubToken, "gh-token");
  assert.equal(config.githubRepo, "team/calc-kit");
  assert.equal(config.githubBaseBranch, "main");
  assert.equal(config.sonarToken, "sonar-token");
  assert.equal(config.sonarHostUrl, "https://sonarcloud.io");
  assert.equal(config.sonarProjectKey, "team_slop-desk");
  assert.equal(config.sonarTargetProjectKey, "team_slop-desk");
  assert.equal(config.discordWebhookUrl, undefined);
  assert.equal(config.reportTimezone, "Asia/Kolkata");
  assert.equal(config.verdictsDir, "verdicts");
  assert.equal(config.morningReportPath, "runs/morning-report.md");
  assert.equal(config.replayLogPath, "runs/replay.log");
  assert.equal(config.prRepoDir, "state/repo");
  assert.equal(config.workDir, "state/work");
  assert.equal(config.installCommand, "npm install --no-audit --no-fund");
  assert.equal(config.testCommand, "npm test");
  assert.equal(config.commandTimeoutMs, 600_000);
  assert.equal(config.sonarTimeoutMs, 900_000);
  assert.equal(config.sonarPollMs, 20_000);
  assert.equal(config.replayEveryMinutes, 10);
  assert.equal(config.replayCount, 40);
});

test("loadConfig reads custom values and cleans the host URL", () => {
  const config = loadConfig({
    ...REQUIRED_ENV,
    GITHUB_BASE_BRANCH: "develop",
    SONAR_HOST_URL: "https://sonar.example.com/",
    SONAR_TARGET_PROJECT_KEY: "team_calc-kit",
    DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc",
    REPORT_TIMEZONE: "UTC",
    VERDICTS_DIR: "out/verdicts",
    MORNING_REPORT_PATH: "out/report.md",
    PR_REPO_DIR: "work/fork",
    WORK_DIR: "work/trees",
    INSTALL_COMMAND: "npm ci",
    TEST_COMMAND: "npm run test:coverage",
    COMMAND_TIMEOUT_MS: "1000",
    SONAR_TIMEOUT_MS: "2000",
    SONAR_POLL_MS: "500",
    REPLAY_EVERY_MINUTES: "0",
    REPLAY_COUNT: "5",
  });

  assert.equal(config.githubBaseBranch, "develop");
  assert.equal(config.sonarHostUrl, "https://sonar.example.com");
  assert.equal(config.sonarTargetProjectKey, "team_calc-kit");
  assert.equal(config.discordWebhookUrl, "https://discord.com/api/webhooks/1/abc");
  assert.equal(config.reportTimezone, "UTC");
  assert.equal(config.verdictsDir, "out/verdicts");
  assert.equal(config.morningReportPath, "out/report.md");
  assert.equal(config.prRepoDir, "work/fork");
  assert.equal(config.workDir, "work/trees");
  assert.equal(config.installCommand, "npm ci");
  assert.equal(config.testCommand, "npm run test:coverage");
  assert.equal(config.commandTimeoutMs, 1000);
  assert.equal(config.sonarTimeoutMs, 2000);
  assert.equal(config.sonarPollMs, 500);
  assert.equal(config.replayEveryMinutes, 0);
  assert.equal(config.replayCount, 5);
});

test("loadConfig treats an empty webhook or target key as unset", () => {
  const config = loadConfig({
    ...REQUIRED_ENV,
    DISCORD_WEBHOOK_URL: "   ",
    SONAR_TARGET_PROJECT_KEY: "",
  });
  assert.equal(config.discordWebhookUrl, undefined);
  assert.equal(config.sonarTargetProjectKey, "team_slop-desk");
});

test("loadConfig lists every missing required value", () => {
  assert.throws(
    () => loadConfig({}),
    (error: unknown) => {
      assert.ok(error instanceof ConfigError);
      assert.deepEqual(error.missing, ["GITHUB_TOKEN", "GITHUB_REPO", "SONAR_TOKEN", "SONAR_PROJECT_KEY"]);
      assert.match(error.message, /GITHUB_TOKEN/);
      assert.match(error.message, /\.env\.example/);
      return true;
    },
  );

  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, GITHUB_TOKEN: "  " }),
    (error: unknown) => error instanceof ConfigError && error.missing.join(",") === "GITHUB_TOKEN",
  );
});

test("loadConfig rejects a malformed GITHUB_REPO", () => {
  for (const repo of ["calc-kit", "team/", "/calc-kit", "team/calc-kit/extra", "team calc/kit"]) {
    assert.throws(
      () => loadConfig({ ...REQUIRED_ENV, GITHUB_REPO: repo }),
      (error: unknown) => error instanceof ConfigError && /owner\/name/.test(error.message),
      `repo "${repo}" should be rejected`,
    );
  }
});

test("loadConfig rejects invalid numbers", () => {
  for (const value of ["abc", "0", "-5", "1.5", "10px"]) {
    assert.throws(
      () => loadConfig({ ...REQUIRED_ENV, COMMAND_TIMEOUT_MS: value }),
      (error: unknown) => error instanceof ConfigError && /COMMAND_TIMEOUT_MS/.test(error.message),
      `COMMAND_TIMEOUT_MS="${value}" should be rejected`,
    );
  }
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, REPLAY_COUNT: "0" }),
    (error: unknown) => error instanceof ConfigError && /REPLAY_COUNT/.test(error.message),
  );
  assert.throws(
    () => loadConfig({ ...REQUIRED_ENV, SONAR_POLL_MS: "-1" }),
    (error: unknown) => error instanceof ConfigError && /SONAR_POLL_MS/.test(error.message),
  );
});
