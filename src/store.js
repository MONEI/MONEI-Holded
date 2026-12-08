import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Minimal JSON-file store. Interface is intentionally tiny so it can be swapped
 * for DynamoDB (or any KV) in production: get(ns, key) / put(ns, key, value).
 */
export class FileStore {
  constructor(file) {
    this.file = file;
    this.data = file && existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  }
  get(ns, key) {
    return this.data[ns]?.[key];
  }
  put(ns, key, value) {
    (this.data[ns] ??= {})[key] = value;
    if (!this.file) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(this.data));
    renameSync(tmp, this.file);
  }
}
