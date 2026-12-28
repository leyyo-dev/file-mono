import { DeveloperError, logger } from '@leyyo/core';
import type { ChunkedUploader } from './chunked-uploader.ts';
import type { ClaimRenewal } from './stall-deadline.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('ClaimKeeper'));

/**
 * Keeps the completion claim of an upload while its completion makes progress: each renewal moves
 * the claim a lease on from the store's clock, fenced by the claim's token, so a completion that
 * progresses longer than `completionLeaseMs` is never taken over by a retry, a `HEAD` or a removal.
 */
class ClaimKeeper {
  /**
   * Moves the claim a lease on. `false` when it was lost.
   * @throws {DeveloperError} `leyyo.file.chunked.store-answer-not-boolean`.
   */
  async renew(uploader: ChunkedUploader, id: string, claim: string): Promise<boolean> {
    const untilMs = (await uploader.now()) + uploader.settings.completionLeaseMs;
    const held: unknown = await uploader.store.renewClaim(id, claim, untilMs);
    return this.checked(uploader, 'renewClaim', held);
  }

  /**
   * The renewal of a stall deadline: by progress, at most every third of the lease; none for a
   * record without a claim.
   */
  renewalOf(uploader: ChunkedUploader, id: string, claim?: string): ClaimRenewal | undefined {
    if (claim === undefined) {
      return undefined;
    }
    return {
      everyMs: Math.max(1, Math.floor(uploader.settings.completionLeaseMs / 3)),
      renew: () => this.renew(uploader, id, claim),
    };
  }

  /**
   * Keeps the claim while work without progress runs (the save of the file hook, the handler): a
   * renewal every third of the lease until the returned function stops it. A lost claim or a
   * failed renewal is only logged; the settle after the work is fenced by the claim and answers
   * 423 then.
   */
  hold(uploader: ChunkedUploader, id: string, claim: string): () => void {
    let isRenewing = false;
    const timer = setInterval(
      () => {
        if (isRenewing) {
          return;
        }
        isRenewing = true;
        this.renew(uploader, id, claim)
          .then((isHeld) => {
            if (!isHeld) {
              log.warn('the completion claim of an upload was lost while its handler ran', {
                uploader: uploader.name,
                id,
              });
            }
          })
          .catch((e: unknown) => {
            log.warn('the completion claim of an upload was not renewed', e, {
              uploader: uploader.name,
              id,
            });
          })
          .finally(() => {
            isRenewing = false;
          });
      },
      Math.max(1, Math.floor(uploader.settings.completionLeaseMs / 3)),
    );
    timer.unref();
    return () => {
      clearInterval(timer);
    };
  }

  /**
   * The answer of a store call that must be a boolean (`renewClaim`, `markAssembled`).
   * @throws {DeveloperError} `leyyo.file.chunked.store-answer-not-boolean` for anything else: a
   * store that answers nothing would read as a lost claim on every completion (423 forever).
   */
  checked(uploader: ChunkedUploader, call: string, answer: unknown): boolean {
    if (typeof answer !== 'boolean') {
      throw new DeveloperError(
        'leyyo.file.chunked.store-answer-not-boolean',
        `${call} of the chunk store answered no boolean`,
        {
          uploader: uploader.name,
          store: uploader.store.name,
          call,
          given: typeof answer,
          hint: 'The completion reads false as a lost claim; a store that answers nothing would refuse every completion with 423.',
          fix: `Return true when ${call} changed the upload, false when the upload is gone or its claim was lost.`,
        },
      );
    }
    return answer;
  }
}

/** Keeps the completion claims of uploads. */
export const claimKeeper = new ClaimKeeper();
