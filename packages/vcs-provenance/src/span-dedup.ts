/**
 * @fileoverview Thin re-export of active span line-ownership deduplication from
 * `@matrix/metering` to keep backwards compatibility with zero circular dependencies.
 */

export { deduplicateActiveSpanLines } from '../../metering/src/span-dedup.ts';
export type {
  DedupedFileOwnership,
  DeduplicatedSpanLines,
} from '../../metering/src/span-dedup.ts';
