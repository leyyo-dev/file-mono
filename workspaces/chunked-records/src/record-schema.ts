import type { RecordCollection } from '@leyyo/entity-records';

/** A collection with the indexes it is planned with. */
interface PlannedCollection {
  readonly records: RecordCollection;
  readonly indexes: readonly { readonly name: string; readonly fields: readonly string[] }[];
}

/** The schema step of the records store: what it makes. */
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
}

/** The schema step of the records store. */
export const recordSchema = new RecordSchema();
