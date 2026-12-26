import fs from "node:fs";
import path from "node:path";

/**
 * Tiny synchronous JSON file store. Writes go to a temp file then rename,
 * so a crash mid-write never corrupts data. Node is single-threaded, so
 * read-check-write sequences inside one synchronous function are atomic
 * with respect to other requests (this is what prevents double booking).
 */
export class JsonFile<T> {
  private cache: T | undefined;

  constructor(
    private readonly file: string,
    private readonly initial: () => T,
  ) {}

  read(): T {
    if (this.cache !== undefined) return this.cache;
    try {
      this.cache = JSON.parse(fs.readFileSync(this.file, "utf8")) as T;
    } catch {
      this.cache = this.initial();
    }
    return this.cache;
  }

  write(value: T): void {
    this.cache = value;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
    fs.renameSync(tmp, this.file);
  }

  update(fn: (value: T) => T | void): T {
    const current = this.read();
    const next = fn(current);
    const value = (next === undefined ? current : next) as T;
    this.write(value);
    return value;
  }
}
