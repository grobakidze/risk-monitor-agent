/** mulberry32: tiny, fast, seeded PRNG. Deterministic for a given 32-bit seed. */
export const mulberry32 = (seed: number) => {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};

/** Picks `n` ids from `ids` (order-preserving input) with a seeded partial Fisher-Yates shuffle. */
export const seededSample = <T>(ids: readonly T[], n: number, seed: number): T[] => {
  const pool = [...ids];
  const rnd = mulberry32(seed);
  const k = Math.min(n, pool.length);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rnd() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j]!, pool[i]!];
  }
  return pool.slice(0, k);
};
