import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { hostname } from 'node:os';

/**
 * How long a file of a process on another host stays untouched before it counts as left behind.
 * Whether that process runs cannot be asked; a file that is written has a new time.
 */
const IDLE_MS = 15 * 60_000;

/** The owner in the name of a file being written: `<pid>-<hash of the host name>`. */
const OWNER = /\.(\d+)-([0-9a-f]{12})\./;

/**
 * Who writes a file of the store. On a shared volume every pod recovers the folder when it starts,
 * while the others write: only a file whose process is gone may be touched.
 */
class FileOwner {
  private readonly _host = createHash('sha256').update(hostname()).digest('hex').slice(0, 12);
  /** The files this process writes now, by their paths, for all its stores. */
  private readonly _written = new Set<string>();

  /** The part of a file name that says this process writes it. */
  readonly tag = `${String(process.pid)}-${this._host}`;

  /** Runs `work`, which writes the file at `path`. */
  async writing<T>(path: string, work: () => Promise<T>): Promise<T> {
    this._written.add(path);
    try {
      return await work();
    } finally {
      this._written.delete(path);
    }
  }

  /** Whether nobody writes the file any more: its process is gone, or it is idle for long. */
  async isLeft(path: string): Promise<boolean> {
    if (this._written.has(path)) {
      return false;
    }
    const [, pid, host] = OWNER.exec(path.slice(path.lastIndexOf('/') + 1)) ?? [];
    if (pid !== undefined && host === this._host) {
      return Number(pid) === process.pid || !this._runs(Number(pid));
    }
    const info = await stat(path).catch(() => undefined);
    return info !== undefined && Date.now() - info.mtimeMs > IDLE_MS;
  }

  /** Whether a process of this host runs; one of another user (EPERM) does. */
  private _runs(pid: number): boolean {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }
}

/** Who writes the files of the stores. */
export const fileOwner = new FileOwner();
