/** Seaux à jetons en mémoire (rien n'est écrit sur disque). */
export class Buckets {
  private readonly map = new Map<string, { tokens: number; at: number }>();

  constructor(
    private readonly ratePerSec: number,
    private readonly burst: number,
    private readonly maxEntries = 100_000,
  ) {}

  take(key: string, now: number, cost = 1): boolean {
    let b = this.map.get(key);
    if (!b) {
      if (this.map.size >= this.maxEntries) this.sweep(now, true);
      b = { tokens: this.burst, at: now };
      this.map.set(key, b);
    } else {
      b.tokens = Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.ratePerSec);
      b.at = now;
    }
    if (b.tokens < cost) return false;
    b.tokens -= cost;
    return true;
  }

  /** Reste-t-il `cost` jetons, SANS en consommer (seau inconnu = plein). */
  peek(key: string, now: number, cost = 1): boolean {
    const b = this.map.get(key);
    if (!b) return this.burst >= cost;
    return Math.min(this.burst, b.tokens + ((now - b.at) / 1000) * this.ratePerSec) >= cost;
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  /** Oublie les seaux pleins (inactifs) ; `force` vide la moitié la plus ancienne si la table déborde. */
  sweep(now: number, force = false): void {
    const full = this.ratePerSec > 0 ? (this.burst / this.ratePerSec) * 1000 : Infinity;
    for (const [k, b] of this.map) if (now - b.at > full) this.map.delete(k);
    if (force && this.map.size >= this.maxEntries) {
      let n = Math.floor(this.map.size / 2);
      for (const k of this.map.keys()) {
        if (n-- <= 0) break;
        this.map.delete(k);
      }
    }
  }

  get size(): number {
    return this.map.size;
  }
}
