import { DeveloperError } from '@leyyo/core';
import type { RecordCollection } from '@leyyo/entity-records';

/** How often `ensure` runs in all, when another pod made an object meanwhile. */
const SCHEMA_TRIES = 3;

/** A collection with the indexes it is planned with. */
interface PlannedCollection {
  readonly records: RecordCollection;
  readonly indexes: readonly { readonly name: string; readonly fields: readonly string[] }[];
}

/** The schema step of the records store: what it makes, and making it. */
class RecordSchema {
  /** One line per collection: the collection and its indexes with their fields. */
  plan(collections: readonly PlannedCollection[]): readonly string[] {
    return collections.map(({ records, indexes }) =>
      [
        `collection ${records.table}`,
        ...indexes.map((i) => `index ix_${records.table}_${i.name} (${i.fields.join(', ')})`),
      ].join(', '),
    );
  }

  /**
   * Pods that start together race for the same objects: on PostgreSQL `CREATE TABLE IF NOT EXISTS`
   * does not hold against a creation still running (the second fails on its catalog). So a failed
   * `ensure` runs again: the second finds the objects the other pod made; a failure that stays (a
   * missing permission) is thrown by the last try. A developer error is thrown at once.
   */
  async apply(collections: readonly RecordCollection[]): Promise<void> {
    for (const records of collections) {
      for (let attempt = 1; ; attempt++) {
        try {
          await records.ensure();
          break;
        } catch (e) {
          if (e instanceof DeveloperError || attempt >= SCHEMA_TRIES) {
            throw e;
          }
        }
      }
    }
  }
}

/** The schema step of the records store. */
export const recordSchema = new RecordSchema();
