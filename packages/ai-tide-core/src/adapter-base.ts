import {
  normalizeQuotaBuckets,
  resolveModelQuotaBucketsFromCatalog,
  type HarnessModelCatalogEntry,
} from "@hikoo-core/ai-law-contracts";

/**
 * Shared base for harness adapters that declare per-model quota buckets.
 * Default resolution prefers the model catalog (`HarnessModelCatalogEntry.quotaBuckets`), then the
 * adapter's own `resolveCustomModelQuotaBuckets` hook, and otherwise returns `undefined` (show all windows).
 */
export abstract class BaseHarnessAdapter {
  resolveModelQuotaBuckets(
    model: string,
    catalog?: readonly HarnessModelCatalogEntry[],
  ): readonly string[] | undefined {
    return resolveModelQuotaBucketsFromCatalog(model, catalog)
      ?? normalizeQuotaBuckets(this.resolveCustomModelQuotaBuckets(model));
  }

  protected resolveCustomModelQuotaBuckets(_model: string): readonly string[] | undefined {
    return undefined;
  }
}
