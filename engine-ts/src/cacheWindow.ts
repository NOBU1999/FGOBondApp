/**
 * ctx 级缓存的「有上限窗口」（2026-12-14）。
 *
 * 这些缓存挂在 DataContext 上、一次计算期间只增不减；超级模式长跑时按「不同阵容数」
 * 线性上涨（实测 300 秒 `_supportMaxCache` 约 12.6 万条 ≈ 80MB，四项合计 ≈ 160MB）。
 * 到上限时一次丢掉最早插入的一批（Map 迭代顺序 = 插入顺序）。
 * 丢的只是「以后少命中一次、重算一遍」，不影响结果正确性。
 */
export const CTX_CACHE_CAP = 200_000;
export const CTX_CACHE_DROP = 20_000;

export function setBounded<K, V>(
  cache: Map<K, V>,
  key: K,
  value: V,
  cap = CTX_CACHE_CAP,
  drop = CTX_CACHE_DROP,
): void {
  if (!cache.has(key) && cache.size >= cap) {
    const n = Math.max(1, Math.min(drop, cap));
    const it = cache.keys();
    for (let i = 0; i < n; i += 1) {
      const next = it.next();
      if (next.done) break;
      cache.delete(next.value);
    }
  }
  cache.set(key, value);
}
