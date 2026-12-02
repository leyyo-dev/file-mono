import { StoreMissingError } from '@leyyo/entity';
import type { SystemRecord } from '@leyyo/entity-records';
import { uploadValue } from './upload-value.ts';

/** What `chunks` reads of a chunk record first, to find the chain of the winning writes. */
export interface ChunkLink {
  readonly key: string;
  readonly startBytes: number;
  readonly sizeBytes: number;
  readonly nonce: string;
  readonly prevNonce?: string | undefined;
}

/**
 * The chain of an upload's chunks: each chunk carries the nonce of the one before it, so the
 * winners are found back from the upload's last nonce, and a chunk of a loser is never read.
 */
class ChunkChain {
  /** The links of chunk records read without their bytes, by start; a broken record is left out. */
  linksOf(found: readonly Pick<SystemRecord, 'key' | 'value'>[]): ChunkLink[] {
    const links: ChunkLink[] = [];
    for (const { key, value } of found) {
      const nonce = uploadValue.textOf(value['nonce']);
      const startBytes = uploadValue.numberOf(value['startBytes']);
      const sizeBytes = uploadValue.numberOf(value['sizeBytes']);
      if (nonce !== undefined && startBytes !== undefined && sizeBytes !== undefined) {
        links.push({
          key,
          startBytes,
          sizeBytes,
          nonce,
          prevNonce: uploadValue.textOf(value['prevNonce']),
        });
      }
    }
    return links.sort((x, y) => x.startBytes - y.startBytes);
  }

  /**
   * The links of the chain, in order, followed back from `last` down to the chunk `fromBytes`
   * falls in (the chunks before it may be dropped by `keepPart`).
   * @throws {StoreMissingError} when a chunk of the chain is gone.
   */
  of(
    where: { readonly collection: string; readonly id: string },
    links: readonly ChunkLink[],
    last: string,
    fromBytes: number,
  ): ChunkLink[] {
    const byNonce = new Map(links.map((l) => [l.nonce, l]));
    const chain: ChunkLink[] = [];
    let nonce: string | undefined = last;
    while (nonce !== undefined) {
      const link = byNonce.get(nonce);
      if (link === undefined) {
        throw new StoreMissingError({ collection: where.collection, key: `${where.id}.${nonce}` });
      }
      chain.push(link);
      nonce = link.startBytes <= fromBytes ? undefined : link.prevNonce;
    }
    chain.reverse();
    if ((chain[0]?.startBytes ?? 0) > fromBytes) {
      throw new StoreMissingError({
        collection: where.collection,
        key: `${where.id}.${String(fromBytes)}`,
      });
    }
    return chain;
  }
}

/** The chains of chunks of the records store. */
export const chunkChain = new ChunkChain();
