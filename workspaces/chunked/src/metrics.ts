import { metricFactory, testResets, type MetricCounter } from '@leyyo/core';
import type { ChunkedUploadEvents } from './upload-events.ts';

/** What a counter of the chunked uploads counts: an event of an uploader. */
type CountedEvent = keyof ChunkedUploadEvents;

/**
 * The Prometheus metrics of the chunked uploads, created through `metricFactory` of `@leyyo/core`
 * at their first use: uploads started, completed and expired, by uploader. Nothing is measured
 * until the application plugs a metrics package into the core.
 */
export interface ChunkedMetrics {
  /** Adds `value` to the counter of the event, under the uploader. */
  count(uploader: string, event: CountedEvent, value: number): void;
  /** Only for tests: forgets the metrics, so they are created again at their next use. */
  $testReset(): void;
}

/** The counter of every event, its name and its help. */
const SPECS: Readonly<Record<CountedEvent, { readonly name: string; readonly help: string }>> = {
  created: {
    name: 'file_chunked_uploads_started_total',
    help: 'Chunked uploads started (their creation stored), by uploader',
  },
  completed: {
    name: 'file_chunked_uploads_completed_total',
    help: 'Chunked uploads completed (put together and handed over), by uploader',
  },
  expired: {
    name: 'file_chunked_uploads_expired_total',
    help: 'Chunked uploads removed by a sweep because they expired, by uploader',
  },
};

class ChunkedMetricsImpl implements ChunkedMetrics {
  private _counters: Map<CountedEvent, MetricCounter> | undefined;

  count(uploader: string, event: CountedEvent, value: number): void {
    this._counters ??= this._create();
    this._counters.get(event)?.inc({ uploader }, value);
  }

  $testReset(): void {
    this._counters = undefined;
  }

  /** Creates the counters through `metricFactory` of `@leyyo/core`. */
  private _create(): Map<CountedEvent, MetricCounter> {
    const counters = new Map<CountedEvent, MetricCounter>();
    for (const [event, spec] of Object.entries(SPECS) as [
      CountedEvent,
      (typeof SPECS)[CountedEvent],
    ][]) {
      counters.set(event, metricFactory.createCounter({ ...spec, labelNames: ['uploader'] }));
    }
    return counters;
  }
}

/** The metrics of the chunked uploads of the process. */
export const chunkedMetrics: ChunkedMetrics = new ChunkedMetricsImpl();

// Back to the start in a test: testResets.$testRun() of @leyyo/core.
testResets.register('leyyo.file.chunked.metrics', () => {
  chunkedMetrics.$testReset();
});
