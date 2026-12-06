export interface Config {
  databaseUrl: string;
  readOnly: boolean;
  maxRows: number;
  statementTimeoutMs: number;
  /** Library passed to LOAD on each new connection; null skips LOAD. */
  ageLibrary: string | null;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const databaseUrl = env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new ConfigError("DATABASE_URL is required, e.g. postgresql://user:password@localhost:5432/postgres");
  }
  const ageLibrary = env.AGE_LIBRARY === undefined ? "age" : env.AGE_LIBRARY.trim() || null;
  return {
    databaseUrl,
    readOnly: parseBoolean(env, "AGE_READ_ONLY", true),
    maxRows: parseInteger(env, "AGE_MAX_ROWS", 500, 1, 100_000),
    statementTimeoutMs: parseInteger(env, "AGE_STATEMENT_TIMEOUT_MS", 15_000, 1, 3_600_000),
    ageLibrary,
  };
}

function parseBoolean(env: Env, name: string, fallback: boolean): boolean {
  const raw = env[name]?.trim().toLowerCase();
  if (raw === undefined || raw === "") return fallback;
  if (["true", "1", "yes", "on"].includes(raw)) return true;
  if (["false", "0", "no", "off"].includes(raw)) return false;
  throw new ConfigError(`${name} must be true or false, got ${JSON.stringify(env[name])}`);
}

function parseInteger(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(`${name} must be a whole number, got ${JSON.stringify(raw)}`);
  const value = Number(raw);
  if (value < min || value > max) throw new ConfigError(`${name} must be between ${min} and ${max}, got ${value}`);
  return value;
}
