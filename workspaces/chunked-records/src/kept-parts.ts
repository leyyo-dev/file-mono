import type { StoreValue } from '@leyyo/entity';
import { RECORD_MAX_LIMIT, type RecordCollection } from '@leyyo/entity-records';
import type { ChunkPart } from '@leyyo/file-chunked';
import { recordWrites } from './record-writes.ts';
import { uploadValue } from './upload-value.ts';

/** The parts kept in the target bucket (native parts), as records keyed `{upload}.{part}`. */
class KeptParts {
  /** Writes a part: an insert, or a write at the revision read (a number written again replaces it). */
  async keep(records: RecordCollection, id: string, part: ChunkPart): Promise<void> {
    const value: StoreValue = {
      uploadId: id,
      partNumber: part.partNumber,
      etag: part.etag,
      sizeBytes: part.sizeBytes,
      endBytes: part.endBytes,
    };
    await recordWrites.put(records, `${id}.${String(part.partNumber).padStart(5, '0')}`, value);
  }

  /** The kept parts of an upload by their numbers, on the index `upload`, in batches. */
  async list(records: RecordCollection, id: string): Promise<ChunkPart[]> {
    const parts: ChunkPart[] = [];
    let after = 0;
    for (;;) {
      const found = await records.find({
        where: [
          { path: 'uploadId', op: 'eq', values: [id] },
          { path: 'partNumber', op: 'gt', values: [after] },
        ],
        orderBy: [{ path: 'partNumber', direction: 'asc' }],
        limit: RECORD_MAX_LIMIT,
      });
      for (const { value } of found) {
        const part = this._partOf(value);
        if (part !== undefined) {
          parts.push(part);
          after = part.partNumber;
        }
      }
      if (found.length < RECORD_MAX_LIMIT) {
        return parts;
      }
    }
  }

  /** Removes every kept part of an upload. */
  async drop(records: RecordCollection, id: string): Promise<void> {
    for (;;) {
      const found = await records.find({
        where: [{ path: 'uploadId', op: 'eq', values: [id] }],
        limit: RECORD_MAX_LIMIT,
      });
      for (const record of found) {
        await recordWrites.removeQuietly(records, record);
      }
      if (found.length < RECORD_MAX_LIMIT) {
        return;
      }
    }
  }

  /** The part of a record, or `undefined` when a field is missing. */
  private _partOf(value: StoreValue): ChunkPart | undefined {
    const partNumber = uploadValue.numberOf(value['partNumber']);
    const etag = uploadValue.textOf(value['etag']);
    const sizeBytes = uploadValue.numberOf(value['sizeBytes']);
    const endBytes = uploadValue.numberOf(value['endBytes']);
    return partNumber === undefined ||
      etag === undefined ||
      sizeBytes === undefined ||
      endBytes === undefined
      ? undefined
      : { partNumber, etag, sizeBytes, endBytes };
  }
}

/** The kept parts of the records store. */
export const keptParts = new KeptParts();
