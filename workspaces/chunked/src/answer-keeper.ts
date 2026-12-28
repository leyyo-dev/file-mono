import { logger } from '@leyyo/core';
import type { HttpResponseControl } from '@leyyo/server';
import type { ChunkedRoute } from './chunked-upload.ts';
import type { ChunkedUploadAnswer } from './store.ts';
import { FQN } from './leyyo/namespace.ts';

const log = logger.named(FQN.of('AnswerKeeper'));

/**
 * The largest answer body kept with a finished upload to answer a repeat of its last chunk: 64
 * KiB of JSON (UTF-8). A lookup or a small record fits many times over; a larger answer is not kept,
 * and a repeat then answers 204 with `Upload-Offset`, as tus has it for a finished upload.
 */
export const CHUNKED_ANSWER_MAX_BYTES = 65_536;

/** The route of a completion: its options, and `Class.member` for the log. */
interface AnsweredRoute {
  readonly route: ChunkedRoute;
  readonly routeKey: string;
}

/**
 * Keeps the answer of a completion with the finished upload and gives it again to a repeat of the
 * last chunk (a lost answer): the status, the headers of the flow and the body as JSON text.
 */
class AnswerKeeper {
  /**
   * The answer to keep, or `undefined` when it is not kept: the route opted out
   * (`shouldKeepAnswer: false`), the result has no JSON form (bytes, a stream) or its JSON is over
   * `CHUNKED_ANSWER_MAX_BYTES`. `answer` is the status and the flow's headers the answer had,
   * `result` what the handler returned.
   */
  keep(
    { route, routeKey }: AnsweredRoute,
    answer: Omit<ChunkedUploadAnswer, 'body'>,
    result: unknown,
  ): ChunkedUploadAnswer | undefined {
    if (route.options.shouldKeepAnswer === false) {
      return undefined;
    }
    if (result === undefined) {
      return { status: answer.status, headers: { ...answer.headers } };
    }
    const body = this._jsonOf(result);
    if (body === undefined) {
      log.warn('the answer of a completed upload has no JSON form; a repeat answers 204', {
        route: routeKey,
      });
      return undefined;
    }
    const sizeBytes = Buffer.byteLength(body, 'utf8');
    if (sizeBytes > CHUNKED_ANSWER_MAX_BYTES) {
      log.warn('the answer of a completed upload is too large to keep; a repeat answers 204', {
        route: routeKey,
        sizeBytes,
        maxBytes: CHUNKED_ANSWER_MAX_BYTES,
      });
      return undefined;
    }
    return { status: answer.status, headers: { ...answer.headers }, body };
  }

  /** Answers the kept answer as it was: its status, its headers and its body. */
  replay(response: HttpResponseControl, answer: ChunkedUploadAnswer): unknown {
    response.setStatus(answer.status);
    for (const [name, value] of Object.entries(answer.headers)) {
      response.setHeader(name, value);
    }
    return answer.body === undefined ? undefined : (JSON.parse(answer.body) as unknown);
  }

  /** The JSON text of a result, or `undefined` for bytes, a stream or a value JSON cannot hold. */
  private _jsonOf(result: unknown): string | undefined {
    if (
      result instanceof Uint8Array ||
      result instanceof ArrayBuffer ||
      typeof result === 'function' ||
      typeof result === 'symbol' ||
      typeof result === 'bigint' ||
      (typeof result === 'object' &&
        result !== null &&
        (Symbol.asyncIterator in result || 'getReader' in result || 'pipe' in result))
    ) {
      return undefined;
    }
    try {
      return JSON.stringify(result);
    } catch {
      // A cycle or a bigint inside: no JSON form.
      return undefined;
    }
  }
}

/** Keeps and gives again the answers of completed uploads. */
export const answerKeeper = new AnswerKeeper();
