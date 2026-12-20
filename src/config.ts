// Reads configuration from .env and process.env.
// Person 3 owns this file. It has no dependencies.

import { existsSync, readFileSync } from "node:fs";

export class ConfigError extends Error {
  readonly missing: string[];

  constructor(message: string, missing: string[] = []) {
    super(message);
    this.name = "ConfigError";
    this.missing = missing;
  }
}

export type Config = {
  githubToken: string;
  githubRepo: string;
  githubBaseBranch: string;

  sonarToken: string;
  sonarHostUrl: string;
  sonarProjectKey: string;
  sonarTargetProjectKey: string;

  discordWebhookUrl?: string;
  reportTimezone: string;
  verdictsDir: string;
  morningReportPath: string;
  replayLogPath: string;

  prRepoDir: string;
  workDir: string;
  installCommand: string;
  testCommand: string;
  commandTimeoutMs: number;
  sonarTimeoutMs: number;
  sonarPollMs: number;

  replayEveryMinutes: number;
  replayCount: number;
};

const DEFAULTS = {
  SONAR_HOST_URL: "https://sonarcloud.io",
  REPORT_TIMEZONE: "Asia/Kolkata",
  VERDICTS_DIR: "verdicts",
  MORNING_REPORT_PATH: "runs/morning-report.md",
  REPLAY_LOG_PATH: "runs/replay.log",
  PR_REPO_DIR: "state/repo",
  WORK_DIR: "state/work",
  INSTALL_COMMAND: "npm install --no-audit --no-fund",
  TEST_COMMAND: "npm test",
  GITHUB_BASE_BRANCH: "main",
} as const;

const NUMERIC_DEFAULTS = {
  COMMAND_TIMEOUT_MS: 600_000,
  SONAR_TIMEOUT_MS: 900_000,
  SONAR_POLL_MS: 20_000,
  REPLAY_EVERY_MINUTES: 10,
  REPLAY_COUNT: 40,
} as const;

const REQUIRED = ["GITHUB_TOKEN", "GITHUB_REPO", "SONAR_TOKEN", "SONAR_PROJECT_KEY"] as const;

/**
 * Parse the text of a .env file into key/value pairs.
 * Supports comments (#), blank lines, an optional "export " prefix and quoted values.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    const withoutExport = line.startsWith("export ") ? line.slice("export ".length).trim() : line;
    const eq = withoutExport.indexOf("=");
    if (eq === -1) continue;
    const key = withoutExport.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = withoutExport.slice(eq + 1).trim();
    const quoted =
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")));
    if (quoted) {
      const quote = value[0];
      value = value.slice(1, -1);
      if (quote === '"') {
        value = value.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t");
      }
    }
    out[key] = value;
  }
  return out;
}

/**
 * Load a .env file into an env object (process.env by default).
 * Values that are already set (and not empty) win. Returns the keys that were loaded.
 */
export function readDotEnv(
  path = ".env",
  env: Record<string, string | undefined> = process.env,
): string[] {
  if (!existsSync(path)) return [];
  const parsed = parseEnvFile(readFileSync(path, "utf8"));
  const loaded: string[] = [];
  for (const [key, value] of Object.entries(parsed)) {
    if (env[key] === undefined || env[key] === "") {
      env[key] = value;
      loaded.push(key);
    }
  }
  return loaded;
}

function readInt(
  env: Record<string, string | undefined>,
  key: keyof typeof NUMERIC_DEFAULTS,
  min: number,
): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === "") return NUMERIC_DEFAULTS[key];
  const value = Number(raw.trim());
  if (!Number.isFinite(value) || !Number.isInteger(value) || value < min) {
    throw new ConfigError(`${key} must be a whole number >= ${min}, got "${raw}".`);
  }
  return value;
}

function readString(env: Record<string, string | undefined>, key: keyof typeof DEFAULTS): string {
  const raw = env[key];
  return raw === undefined || raw.trim() === "" ? DEFAULTS[key] : raw.trim();
}

/** Build the Config from environment values. Throws ConfigError with a clear message. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const missing = REQUIRED.filter((key) => env[key] === undefined || env[key]?.trim() === "");
  if (missing.length > 0) {
    throw new ConfigError(
      `Missing required environment values: ${missing.join(", ")}. Copy .env.example to .env and fill them in.`,
      missing,
    );
  }

  const githubRepo = String(env.GITHUB_REPO).trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(githubRepo)) {
    throw new ConfigError(`GITHUB_REPO must look like owner/name, got "${githubRepo}".`);
  }

  const sonarProjectKey = String(env.SONAR_PROJECT_KEY).trim();
  const targetRaw = env.SONAR_TARGET_PROJECT_KEY;
  const sonarTargetProjectKey =
    targetRaw === undefined || targetRaw.trim() === "" ? sonarProjectKey : targetRaw.trim();

  const discordRaw = env.DISCORD_WEBHOOK_URL;
  const discordWebhookUrl = discordRaw === undefined || discordRaw.trim() === "" ? undefined : discordRaw.trim();

  const config: Config = {
    githubToken: String(env.GITHUB_TOKEN).trim(),
    githubRepo,
    githubBaseBranch: readString(env, "GITHUB_BASE_BRANCH"),

    sonarToken: String(env.SONAR_TOKEN).trim(),
    sonarHostUrl: readString(env, "SONAR_HOST_URL").replace(/\/+$/, ""),
    sonarProjectKey,
    sonarTargetProjectKey,

    reportTimezone: readString(env, "REPORT_TIMEZONE"),
    verdictsDir: readString(env, "VERDICTS_DIR"),
    morningReportPath: readString(env, "MORNING_REPORT_PATH"),
    replayLogPath: readString(env, "REPLAY_LOG_PATH"),

    prRepoDir: readString(env, "PR_REPO_DIR"),
    workDir: readString(env, "WORK_DIR"),
    installCommand: readString(env, "INSTALL_COMMAND"),
    testCommand: readString(env, "TEST_COMMAND"),
    commandTimeoutMs: readInt(env, "COMMAND_TIMEOUT_MS", 1),
    sonarTimeoutMs: readInt(env, "SONAR_TIMEOUT_MS", 1),
    sonarPollMs: readInt(env, "SONAR_POLL_MS", 1),

    replayEveryMinutes: readInt(env, "REPLAY_EVERY_MINUTES", 0),
    replayCount: readInt(env, "REPLAY_COUNT", 1),
  };
  if (discordWebhookUrl !== undefined) config.discordWebhookUrl = discordWebhookUrl;
  return config;
}
