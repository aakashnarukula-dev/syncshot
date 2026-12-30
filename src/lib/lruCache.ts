/**
 * Minimal LRU cache on Map insertion order. `get` refreshes recency; inserting
 * past `capacity` evicts the least-recently-used entry through `onEvict` (used
 * by the thumbnail cache to revoke evicted blob object URLs — and ONLY evicted
 * ones, so cached thumbnails survive column mount/unmount cycles).
 */
export class LruCache<K, V> {
  private map = new Map<K, V>();
  private weight = 0;

  constructor(
    private readonly capacity: number,
    private readonly onEvict?: (key: K, value: V) => void,
    private readonly budget?: { max: number; sizeOf: (value: V) => number },
  ) {
    if (capacity < 1) throw new Error("LruCache capacity must be >= 1");
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  /** Peek without refreshing recency. */
  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  set(key: K, value: V): void {
    if (this.budget) {
      if (this.map.has(key)) this.weight -= this.budget.sizeOf(this.map.get(key)!);
      this.weight += this.budget.sizeOf(value);
    }
    this.map.delete(key);
    this.map.set(key, value);
    // A single explicit import may be larger than the thumbnail budget.
    // Keep that active preview, and trim it as soon as a newer entry arrives.
    while (this.map.size > this.capacity ||
      (this.budget && this.weight > this.budget.max && this.map.size > 1)) {
      const oldest = this.map.keys().next().value as K;
      this.delete(oldest);
    }
  }

  /** Remove one entry, running `onEvict` on it (e.g. shot deleted from disk). */
  delete(key: K): boolean {
    if (!this.map.has(key)) return false;
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.weight -= this.budget?.sizeOf(value) ?? 0;
    this.onEvict?.(key, value);
    return true;
  }

  clear(): void {
    for (const [key, value] of this.map) this.onEvict?.(key, value);
    this.map.clear();
    this.weight = 0;
  }
}
