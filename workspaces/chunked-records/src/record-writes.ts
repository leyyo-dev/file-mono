import { ConflictError } from '@leyyo/core';
import { StoreMissingError, type StoreValue } from '@leyyo/entity';
import {
  RecordConflictError,
  type RecordCollection,
  type RecordInsert,
  type SystemRecord,
} from '@leyyo/entity-records';

/** How often a write that lost a race (a moved revision) reads the record again. */
const TRIES = 5;

/**
 * The writes of the records store on top of the record layer: every write is an insert of an
 * absent key or a write at the revision read, read again after a write between.
 */
class RecordWrites {
  /**
   * Changes a record at the revision read: `change` gives the new value, or `undefined` to leave
   * it. A missing record is fine; a write between reads again, up to five times.
   * @throws {RecordConflictError} When the record kept changing.
   */
  async change(
    records: RecordCollection,
    key: string,
    change: (value: StoreValue) => StoreValue | undefined,
  ): Promise<void> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const found = await records.get(key);
      const next = found === undefined ? undefined : change(found.value);
      if (found === undefined || next === undefined) {
        return;
      }
      if (await this._isWritten(() => records.update(key, next, found.revision))) {
        return;
      }
    }
    throw new RecordConflictError({ key, collection: records.table });
  }

  /**
   * Removes a record at the revision read; a missing one is fine.
   * @throws {RecordConflictError} When the record kept changing.
   */
  async remove(records: RecordCollection, key: string): Promise<void> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const found = await records.get(key);
      if (found === undefined) {
        return;
      }
      if (await this._isWritten(() => records.remove(key, found.revision))) {
        return;
      }
    }
    throw new RecordConflictError({ key, collection: records.table });
  }

  /**
   * Writes a record whether or not it is there: an insert, else a write at the revision read.
   * @throws {RecordConflictError} When the record kept changing.
   */
  async put(records: RecordCollection, key: string, value: StoreValue): Promise<void> {
    for (let attempt = 0; attempt < TRIES; attempt++) {
      const inserted = await this.insert(records, key, value);
      if (
        inserted.isInserted ||
        (await this._isWritten(() => records.update(key, value, inserted.record.revision)))
      ) {
        return;
      }
    }
    throw new RecordConflictError({ key, collection: records.table });
  }

  /**
   * `insertIfAbsent`, read again after a conflict of the database between two inserts of one key
   * (MySQL may stop one of them as a deadlock), up to five times.
   * @throws {ConflictError} When the inserts kept meeting.
   */
  async insert(records: RecordCollection, key: string, value: StoreValue): Promise<RecordInsert> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await records.insertIfAbsent(key, value);
      } catch (e) {
        if (!(e instanceof ConflictError) || attempt >= TRIES) {
          throw e;
        }
      }
    }
  }

  /**
   * Removes a record at its revision when given, else as it is (a chunk whose links were read
   * without it); one that is gone, or changed since, is left.
   */
  async removeQuietly(
    records: RecordCollection,
    record: Pick<SystemRecord, 'key'> & Partial<Pick<SystemRecord, 'revision'>>,
  ): Promise<void> {
    try {
      if (record.revision === undefined || record.revision === '') {
        await records.collection.remove(record.key);
      } else {
        await records.remove(record.key, record.revision);
      }
    } catch (e) {
      if (!(e instanceof ConflictError || e instanceof StoreMissingError)) {
        throw e;
      }
    }
  }

  /** Whether the write went through; `false` when it met another write (a conflict). */
  private async _isWritten(write: () => Promise<unknown>): Promise<boolean> {
    try {
      await write();
      return true;
    } catch (e) {
      if (e instanceof ConflictError) {
        return false;
      }
      throw e;
    }
  }
}

/** The writes of the records store. */
export const recordWrites = new RecordWrites();
