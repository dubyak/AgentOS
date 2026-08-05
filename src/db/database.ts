import { DatabaseSync } from "node:sqlite";

import { migrate } from "./migrations.js";

const BUSY_TIMEOUT_MS = 5_000;

function enableWal(database: DatabaseSync): void {
  const deadline = Date.now() + BUSY_TIMEOUT_MS;
  while (true) {
    try {
      database.exec("PRAGMA journal_mode=WAL");
      return;
    } catch (error) {
      const isLocked = error instanceof Error && error.message.includes("database is locked");
      if (!isLocked || Date.now() >= deadline) throw error;
    }
  }
}

export function openDatabase(path: string): DatabaseSync {
  const database = new DatabaseSync(path);
  try {
    database.exec(`PRAGMA busy_timeout=${BUSY_TIMEOUT_MS}`);
    enableWal(database);
    database.exec("PRAGMA foreign_keys=ON");
    migrate(database);
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}
