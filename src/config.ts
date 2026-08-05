import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export const runtimeDirectory =
  process.env.AGENTOS_DATA_DIR ?? join(homedir(), "Library", "Application Support", "AgentOS");
export const databasePath = join(runtimeDirectory, "agentos.sqlite");
export const secretPath = join(runtimeDirectory, "install-secret");
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4310;
export const CANONICAL_ORIGIN = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;

export interface RuntimeOptions {
  runtimeDirectory?: string;
  secret?: string;
}

export interface RuntimeConfig {
  runtimeDirectory: string;
  databasePath: string;
  secretPath: string;
  secret: string;
}

export function runtimePaths(options: RuntimeOptions = {}): Omit<RuntimeConfig, "secret"> {
  const directory = options.runtimeDirectory ?? runtimeDirectory;
  return {
    runtimeDirectory: directory,
    databasePath: join(directory, "agentos.sqlite"),
    secretPath: join(directory, "install-secret"),
  };
}

export function ensureRuntime(options: RuntimeOptions = {}): RuntimeConfig {
  const paths = runtimePaths(options);
  mkdirSync(paths.runtimeDirectory, { recursive: true, mode: 0o700 });
  chmodSync(paths.runtimeDirectory, 0o700);

  if (options.secret !== undefined) {
    writeFileSync(paths.secretPath, options.secret, { mode: 0o600 });
  } else {
    try {
      writeFileSync(paths.secretPath, randomBytes(32).toString("hex"), {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
    } catch (error) {
      if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) throw error;
    }
  }
  chmodSync(paths.secretPath, 0o600);

  return { ...paths, secret: readFileSync(paths.secretPath, "utf8") };
}
