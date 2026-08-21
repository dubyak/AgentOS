import { randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const runtimeDirectory =
  process.env.AGENTOS_DATA_DIR ?? join(homedir(), "Library", "Application Support", "AgentOS");
export const databasePath = join(runtimeDirectory, "agentos.sqlite");
export const secretPath = join(runtimeDirectory, "install-secret");
export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 4310;
export const CANONICAL_ORIGIN = `http://${DEFAULT_HOST}:${DEFAULT_PORT}`;
export const DEFAULT_ARTICLE_CONTEXT_MAX_BYTES = 160_000;

export interface KnowledgePathOptions {
  vaultRoot?: string;
  articleContextMaxBytes?: number;
}

export interface KnowledgePaths {
  vaultRoot: string;
  wikiRoot: string;
  articleContextMaxBytes: number;
}

export interface RuntimeOptions {
  runtimeDirectory?: string;
  secret?: string;
}

export interface RuntimeConfig {
  runtimeDirectory: string;
  databasePath: string;
  secretPath: string;
  cursorConfigDirectory: string;
  cursorDataDirectory: string;
  secret: string;
}

export function trustedWikiRoot(vaultRoot: string, wikiRoot: string): string {
  const vaultStatus = lstatSync(vaultRoot);
  if (vaultStatus.isSymbolicLink()) throw new Error("Knowledge vault root must not be a symlink");
  if (!vaultStatus.isDirectory()) throw new Error("Knowledge vault root must be a directory");

  const physicalVaultRoot = realpathSync(vaultRoot);
  const expectedConfiguredWikiRoot = resolve(vaultRoot, "Research", "karpathy-llm-wiki");
  if (resolve(wikiRoot) !== expectedConfiguredWikiRoot) {
    throw new Error("Wiki root must be the configured knowledge wiki beneath the vault root");
  }

  let physicalComponent = physicalVaultRoot;
  for (const component of ["Research", "karpathy-llm-wiki"]) {
    physicalComponent = join(physicalComponent, component);
    const status = lstatSync(physicalComponent);
    if (status.isSymbolicLink()) throw new Error("Wiki root path must not contain symlinks");
    if (!status.isDirectory()) throw new Error("Wiki root path must contain only directories");
    if (realpathSync(physicalComponent) !== physicalComponent) {
      throw new Error("Wiki root path escaped the physical vault root");
    }
  }
  if (realpathSync(wikiRoot) !== physicalComponent) {
    throw new Error("Wiki root does not match the physical wiki beneath the vault root");
  }
  return physicalComponent;
}

export function knowledgePaths(options: KnowledgePathOptions = {}): KnowledgePaths {
  const vaultRoot = options.vaultRoot
    ?? process.env.AGENTOS_VAULT_ROOT
    ?? join(homedir(), "Documents", "vault");
  const configuredMaximum = options.articleContextMaxBytes
    ?? (process.env.AGENTOS_ARTICLE_CONTEXT_MAX_BYTES === undefined
      ? DEFAULT_ARTICLE_CONTEXT_MAX_BYTES
      : Number(process.env.AGENTOS_ARTICLE_CONTEXT_MAX_BYTES));
  if (!Number.isSafeInteger(configuredMaximum) || configuredMaximum <= 0) {
    throw new Error("Article context maximum must be a positive safe integer");
  }
  return {
    vaultRoot,
    wikiRoot: join(vaultRoot, "Research", "karpathy-llm-wiki"),
    articleContextMaxBytes: configuredMaximum,
  };
}

export function runtimePaths(options: RuntimeOptions = {}): Omit<RuntimeConfig, "secret"> {
  const directory = options.runtimeDirectory ?? runtimeDirectory;
  return {
    runtimeDirectory: directory,
    databasePath: join(directory, "agentos.sqlite"),
    secretPath: join(directory, "install-secret"),
    cursorConfigDirectory: join(directory, "providers", "cursor", "config"),
    cursorDataDirectory: join(directory, "providers", "cursor", "data"),
  };
}

function ensurePrivateDirectory(directory: string, description: string): void {
  try {
    const status = lstatSync(directory);
    if (status.isSymbolicLink()) throw new Error(`${description} must not be a symlink`);
    if (!status.isDirectory()) throw new Error(`${description} must be a directory`);
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    mkdirSync(directory, { mode: 0o700 });
  }
  chmodSync(directory, 0o700);
}

export function ensureRuntime(options: RuntimeOptions = {}): RuntimeConfig {
  const paths = runtimePaths(options);
  mkdirSync(paths.runtimeDirectory, { recursive: true, mode: 0o700 });
  ensurePrivateDirectory(paths.runtimeDirectory, "Runtime directory");
  ensurePrivateDirectory(join(paths.runtimeDirectory, "providers"), "Cursor runtime directory");
  ensurePrivateDirectory(join(paths.runtimeDirectory, "providers", "cursor"), "Cursor runtime directory");
  ensurePrivateDirectory(paths.cursorConfigDirectory, "Cursor runtime directory");
  ensurePrivateDirectory(paths.cursorDataDirectory, "Cursor runtime directory");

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
