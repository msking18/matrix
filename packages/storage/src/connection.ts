/**
 * @fileoverview SQLite connection wrapper using Node 24's built-in `node:sqlite`
 * (`DatabaseSync`) with WAL mode, foreign keys, busy timeout, and safe transactions.
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Managed SQLite connection wrapper for Matrix local and global databases.
 */
export class MatrixDatabase {
  readonly #db: DatabaseSync;
  readonly #path: string;
  #transactionDepth = 0;

  /**
   * Opens a SQLite database at `dbPath` (or `':memory:'`) and applies required PRAGMAs.
   *
   * @param dbPath Filesystem path to the SQLite database file or `':memory:'`.
   */
  constructor(dbPath: string) {
    this.#path = dbPath;
    const isMemory = dbPath === ':memory:' || dbPath.startsWith('file::memory:');
    const isFileUri = dbPath.startsWith('file:');
    if (!isMemory && !isFileUri) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    this.#db = new DatabaseSync(dbPath);
    this.#db.exec('PRAGMA busy_timeout = 5000;');
    if (!isMemory) {
      this.#db.exec('PRAGMA journal_mode = WAL;');
    }
    this.#db.exec('PRAGMA foreign_keys = ON;');
  }

  /**
   * Underlying `node:sqlite` `DatabaseSync` instance for repository queries.
   */
  get raw(): DatabaseSync {
    return this.#db;
  }

  /** Filesystem path (or `':memory:'`) passed to the constructor. */
  get path(): string {
    return this.#path;
  }

  /**
   * Closes the underlying SQLite database connection.
   */
  close(): void {
    this.#db.close();
  }

  /**
   * Executes `fn` inside an atomic SQLite transaction (`BEGIN IMMEDIATE`),
   * using savepoints safely when called inside an active outer transaction.
   *
   * @param fn Synchronous callback containing database operations.
   * @returns The value returned by `fn`.
   */
  transaction<T>(fn: () => T): T {
    if (this.#transactionDepth === 0) {
      this.#db.exec('BEGIN IMMEDIATE;');
      this.#transactionDepth = 1;
      try {
        const result = fn();
        this.#db.exec('COMMIT;');
        return result;
      } catch (error) {
        try {
          this.#db.exec('ROLLBACK;');
        } catch {
          // Ignore secondary rollback failure so the original error propagates.
        }
        throw error;
      } finally {
        this.#transactionDepth = 0;
      }
    }

    const savepointName = `matrix_sp_${this.#transactionDepth}`;
    this.#db.exec(`SAVEPOINT ${savepointName};`);
    this.#transactionDepth += 1;
    try {
      const result = fn();
      this.#db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      return result;
    } catch (error) {
      try {
        this.#db.exec(`ROLLBACK TO SAVEPOINT ${savepointName};`);
        this.#db.exec(`RELEASE SAVEPOINT ${savepointName};`);
      } catch {
        // Ignore secondary savepoint cleanup failure so the original error propagates.
      }
      throw error;
    } finally {
      this.#transactionDepth -= 1;
    }
  }
}
