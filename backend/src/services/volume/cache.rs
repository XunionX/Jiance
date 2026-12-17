// Copyright 2026 Arayuz
// SPDX-License-Identifier: AGPL-3.0-only

//! 页内容内存缓存。
//!
//! 能力：
//! - 按 `(volume_id, page)` 键缓存页数据
//! - LRU + 字节双重上限淘汰
//! - 按卷批量失效
//! - 容量上限的运行时应用（条目数与内存大小）

use std::collections::HashSet;
use std::num::NonZeroUsize;

use lru::LruCache;

use crate::models::volume::PageCacheStats;

#[derive(Debug, Clone)]
pub(super) struct PageCacheEntry {
    pub(super) bytes: Vec<u8>,
    pub(super) mime: &'static str,
    pub(super) width: u32,
    pub(super) height: u32,
}

pub(super) struct PageCache {
    cache: LruCache<(i64, usize), PageCacheEntry>,
    total_bytes: u64,
    max_entries: usize,
    max_bytes: u64,
}

impl PageCache {
    pub(super) fn new(max_entries: usize, max_bytes: u64) -> Self {
        let cap = NonZeroUsize::new(max_entries.max(1)).unwrap();
        Self {
            cache: LruCache::new(cap),
            total_bytes: 0,
            max_entries,
            max_bytes,
        }
    }

    /// 应用条目上限（`volume.page_cache_max_entries`）：更新上限并把容量收缩到新值，超出部分按 LRU 驱逐。
    pub(super) fn apply_max_entries(&mut self, max_entries: usize) {
        self.max_entries = max_entries;
        self.cache
            .resize(NonZeroUsize::new(max_entries.max(1)).unwrap());
        // resize 会丢弃超出新容量的条目，占用字节随之减少，据剩余条目重算
        self.recompute_total_bytes();
    }

    /// 应用内存上限（`volume.page_cache_max_bytes`）：更新上限并驱逐到占用不超过新上限。
    pub(super) fn apply_max_bytes(&mut self, max_bytes: u64) {
        self.max_bytes = max_bytes;
        self.evict_to_max_bytes();
    }

    /// 按剩余条目重算占用字节总和（供容量收缩后校正）。
    fn recompute_total_bytes(&mut self) {
        self.total_bytes = self.cache.iter().map(|(_, v)| v.bytes.len() as u64).sum();
    }

    /// 驱逐最久未使用条目直到占用不超过内存上限。
    fn evict_to_max_bytes(&mut self) {
        while self.total_bytes > self.max_bytes && !self.cache.is_empty() {
            if let Some((_, removed)) = self.cache.pop_lru() {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len() as u64);
            }
        }
    }

    pub(super) fn get(&mut self, key: &(i64, usize)) -> Option<PageCacheEntry> {
        let hit = self.cache.get(key).cloned();
        log::debug!(
            "page cache get: volume={}, page={}, {}",
            key.0, key.1,
            if hit.is_some() { "hit" } else { "miss" },
        );
        hit
    }

    pub(super) fn put(&mut self, key: (i64, usize), value: PageCacheEntry) {
        let size = value.bytes.len() as u64;
        log::debug!("page cache put: volume={}, page={}, size={}B", key.0, key.1, size);

        if let Some(old) = self.cache.peek(&key) {
            self.total_bytes = self.total_bytes.saturating_sub(old.bytes.len() as u64);
        }

        let evict_size = if self.cache.len() >= self.max_entries && self.cache.peek(&key).is_none()
        {
            self.cache
                .peek_lru()
                .map(|(_, v)| v.bytes.len() as u64)
                .unwrap_or(0)
        } else {
            0
        };

        self.cache.put(key, value);
        self.total_bytes = self.total_bytes.saturating_sub(evict_size);
        self.total_bytes += size;

        self.evict_to_max_bytes();
    }

    pub(super) fn remove_volumes(&mut self, volume_ids: &[i64]) {
        let ids: HashSet<i64> = volume_ids.iter().copied().collect();
        let to_remove: Vec<(i64, usize)> = self
            .cache
            .iter()
            .filter(|(k, _)| ids.contains(&k.0))
            .map(|(k, _)| *k)
            .collect();
        for key in &to_remove {
            if let Some(removed) = self.cache.pop(key) {
                self.total_bytes = self.total_bytes.saturating_sub(removed.bytes.len() as u64);
            }
        }
    }

    pub(super) fn stats(&self) -> PageCacheStats {
        PageCacheStats {
            entries: self.cache.len(),
            total_bytes: self.total_bytes,
            max_entries: self.max_entries,
            max_bytes: self.max_bytes,
        }
    }
}

#[cfg(test)]
mod fixtures {
    use super::*;

    /// 指定字节数的页条目（其余字段取固定值）。
    pub(super) fn entry(n: u64) -> PageCacheEntry {
        PageCacheEntry {
            bytes: vec![0u8; n as usize],
            mime: "image/jpeg",
            width: 100,
            height: 100,
        }
    }
}

#[cfg(test)]
mod put {
    use super::fixtures::entry;
    use super::*;

    #[test]
    fn total_bytes_tracks_insertions() {
        let mut c = PageCache::new(10, 10_000);
        c.put((1, 0), entry(1000));
        c.put((1, 1), entry(2000));
        assert_eq!(c.total_bytes, 3000);
        assert_eq!(c.stats().entries, 2);
    }

    #[test]
    fn total_bytes_decrements_on_key_replace() {
        let mut c = PageCache::new(10, 10_000);
        c.put((1, 0), entry(1000));
        c.put((1, 0), entry(500));
        assert_eq!(c.total_bytes, 500);
    }

    #[test]
    fn total_bytes_accurate_after_lru_eviction() {
        let mut c = PageCache::new(2, 10_000);
        c.put((1, 0), entry(100));
        c.put((1, 1), entry(200));
        assert_eq!(c.total_bytes, 300);
        // 缓存满 (2/2)，插入新 key 应驱逐 (1,0)
        c.put((2, 0), entry(300));
        assert_eq!(c.stats().entries, 2);
        assert_eq!(c.total_bytes, 500);
    }

    #[test]
    fn total_bytes_accurate_after_multiple_evictions() {
        let mut c = PageCache::new(3, 10_000);
        for i in 0..3 {
            c.put((1, i), entry(100));
        }
        assert_eq!(c.total_bytes, 300);
        // (1,0) -> (1,1) -> (1,2)，再插 3 个新卷逐出前 3 个
        for i in 0..3 {
            c.put((2, i), entry(100));
        }
        assert_eq!(c.stats().entries, 3);
        assert_eq!(c.total_bytes, 300);
    }

    #[test]
    fn total_bytes_respected_after_max_bytes_eviction() {
        let mut c = PageCache::new(10, 1_048_576);
        let b = entry(800_000);
        let big = entry(600_000);
        c.put((1, 0), b);
        c.put((1, 1), big);
        // 1 MiB 限制；插入第二个 600 KiB 后总占用超过上限，应驱逐最早条目。
        assert!(c.total_bytes <= c.max_bytes);
        assert_eq!(c.stats().entries, 1);
    }
}

#[cfg(test)]
mod remove_volumes {
    use super::fixtures::entry;
    use super::*;

    #[test]
    fn total_bytes_accurate_after_remove_volumes() {
        let mut c = PageCache::new(10, 10_000);
        c.put((1, 0), entry(100));
        c.put((1, 1), entry(200));
        c.put((2, 0), entry(300));
        c.remove_volumes(&[1]);
        assert_eq!(c.stats().entries, 1);
        assert_eq!(c.total_bytes, 300);
    }

    #[test]
    fn total_bytes_zero_on_all_removed() {
        let mut c = PageCache::new(10, 10_000);
        c.put((1, 0), entry(100));
        c.remove_volumes(&[1]);
        assert_eq!(c.total_bytes, 0);
        assert_eq!(c.stats().entries, 0);
    }
}

#[cfg(test)]
mod apply_max_entries {
    use super::fixtures::entry;
    use super::*;

    #[test]
    fn apply_max_entries_shrinks_and_evicts() {
        let mut c = PageCache::new(10, 10_000);
        for i in 0..5 {
            c.put((1, i), entry(100));
        }
        assert_eq!(c.stats().entries, 5);
        c.apply_max_entries(2);
        assert_eq!(c.stats().max_entries, 2);
        assert_eq!(c.stats().entries, 2, "收缩上限按 LRU 驱逐超出部分");
        assert_eq!(c.total_bytes, 200, "占用字节随驱逐重算");
    }

    #[test]
    fn apply_max_entries_grows_allows_more() {
        let mut c = PageCache::new(2, 10_000);
        c.put((1, 0), entry(100));
        c.put((1, 1), entry(100));
        c.apply_max_entries(5);
        for i in 0..4 {
            c.put((2, i), entry(100));
        }
        assert_eq!(c.stats().max_entries, 5);
        assert_eq!(c.stats().entries, 5, "扩大上限后可容纳更多条目");
    }
}

#[cfg(test)]
mod apply_max_bytes {
    use super::fixtures::entry;
    use super::*;

    #[test]
    fn apply_max_bytes_evicts_down_to_new_limit() {
        let mut c = PageCache::new(10, 2_000_000);
        c.put((1, 0), entry(600_000));
        c.put((1, 1), entry(600_000));
        assert_eq!(c.stats().entries, 2);
        c.apply_max_bytes(1_048_576);
        assert_eq!(c.stats().max_bytes, 1_048_576);
        assert!(c.total_bytes <= c.max_bytes, "占用不超过新字节上限");
        assert_eq!(c.stats().entries, 1, "超出新上限时按 LRU 驱逐");
    }
}
