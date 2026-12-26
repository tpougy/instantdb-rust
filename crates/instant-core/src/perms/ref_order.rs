//! The order legacy fetches a round of `ref()` values in, which decides the
//! attribute a transaction reports when several of the paths name none.
//!
//! `eval-programs!` (cel.clj:679-727) collects the refs its checks still need
//! as a Clojure set of `{:eid :etype :path-str}` maps.
//! `prefetch-missing-ref-datas` (cel.clj:1797-1817) groups that set by
//! `[etype path-str]`, and `prefetch-data-refs` builds one query per group; the
//! first group whose path names no attribute throws. A set iterates by the hash
//! of its elements, so the order depends on the entity ids and not on where a
//! rule mentions a path. It is still the same for the same request.

use std::collections::HashSet;

use uuid::Uuid;

use super::ref_path_error;
use crate::attr::AttrMap;
use crate::error::InstantError;
use crate::instaql::{
    clojure_hash_route, java_string_hash, murmur3_hash_int, murmur3_mix_coll_hash,
};

/// A `ref()` value to fetch: legacy's `{:eid :etype :path-str}`.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(super) struct RefData {
    pub etype: String,
    pub eid: Uuid,
    pub path: String,
}

/// Clojure `(hash :eid)`, `(hash :etype)` and `(hash :path-str)`.
const EID_KEY: i32 = 559519930;
const ETYPE_KEY: i32 = 1077391815;
const PATH_STR_KEY: i32 = 259306316;

/// The error legacy reports for a round of refs, if any of their paths names
/// no attribute.
pub(super) fn first_ref_path_error(attrs: &AttrMap, refs: &[RefData]) -> Option<InstantError> {
    let error = |etype: &str, path: &str| ref_path_error(attrs, etype, path);
    if !refs.iter().any(|r| error(&r.etype, &r.path).is_some()) {
        return None;
    }
    fetch_order(refs)
        .into_iter()
        .find_map(|(etype, path)| error(etype, path))
}

/// The `[etype path]` groups of `refs`, in the order legacy queries them.
fn fetch_order(refs: &[RefData]) -> Vec<(&str, &str)> {
    let mut set: Vec<&RefData> = refs.iter().collect();
    set.sort_by_cached_key(|r| clojure_hash_route(ref_data_hash(r)));
    let mut seen = HashSet::new();
    let mut groups: Vec<(&str, &str)> = set
        .into_iter()
        .map(|r| (r.etype.as_str(), r.path.as_str()))
        .filter(|group| seen.insert(*group))
        .collect();
    // a Clojure map keeps insertion order up to 8 entries
    // (PersistentArrayMap), and is a hash map from the ninth on
    if groups.len() > 8 {
        groups.sort_by_cached_key(|(etype, path)| {
            clojure_hash_route(ordered_hash([string_hash(etype), string_hash(path)]))
        });
    }
    groups
}

/// Clojure `(hash {:eid eid :etype etype :path-str path})`.
fn ref_data_hash(r: &RefData) -> i32 {
    let entries = [
        (EID_KEY, uuid_hash(r.eid)),
        (ETYPE_KEY, string_hash(&r.etype)),
        (PATH_STR_KEY, string_hash(&r.path)),
    ];
    // Murmur3.hashUnordered: the sum of the entries' hashes, mixed
    let sum = entries
        .iter()
        .fold(0i32, |sum, (k, v)| sum.wrapping_add(ordered_hash([*k, *v])));
    murmur3_mix_coll_hash(sum, entries.len() as i32)
}

/// `Murmur3.hashOrdered` of a two-element vector (or map entry).
fn ordered_hash(items: [i32; 2]) -> i32 {
    let hash = items
        .iter()
        .fold(1i32, |h, x| h.wrapping_mul(31).wrapping_add(*x));
    murmur3_mix_coll_hash(hash, items.len() as i32)
}

fn string_hash(s: &str) -> i32 {
    murmur3_hash_int(java_string_hash(s))
}

/// `java.util.UUID.hashCode`, which `hasheq` uses as it is.
fn uuid_hash(id: Uuid) -> i32 {
    let (hi, lo) = id.as_u64_pair();
    let x = hi ^ lo;
    ((x >> 32) ^ x) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    const E1: &str = "7a3d1c52-0000-4000-8000-5f0c1f4a8b01";
    const E2: &str = "e91b60f4-0000-4000-8000-5f0c1f4a8b01";
    const E3: &str = "0c44d2aa-0000-4000-8000-93d1e0b77c02";

    fn refs(eid: &str, etype: &str, paths: &[&str]) -> Vec<RefData> {
        paths
            .iter()
            .map(|path| RefData {
                etype: etype.to_string(),
                eid: Uuid::parse_str(eid).unwrap(),
                path: path.to_string(),
            })
            .collect()
    }

    /// Every expected value here is Clojure 1.12.0's (legacy's version), from
    /// `hash` and from running the grouping of `prefetch-missing-ref-datas`.
    #[test]
    fn hashes_are_clojures() {
        let r = &refs(E1, "lt182", &["tasks.title"])[0];
        assert_eq!(uuid_hash(r.eid), -445151137);
        assert_eq!(
            ordered_hash([string_hash("lt182"), string_hash("tasks.title")]),
            993342355
        );
        assert_eq!(ref_data_hash(r), 1352561686);
    }

    #[test]
    fn order_follows_the_entity_id() {
        let (w, t) = (("lt182", "watchers.title"), ("lt182", "tasks.title"));
        for (eid, expected) in [(E1, [w, t]), (E2, [w, t]), (E3, [t, w])] {
            for paths in [
                ["watchers.title", "tasks.title"],
                ["tasks.title", "watchers.title"],
            ] {
                assert_eq!(fetch_order(&refs(eid, "lt182", &paths)), expected, "{eid}");
            }
        }
    }

    #[test]
    fn refs_of_several_entities_share_one_order() {
        let mut all = refs(E1, "lt", &["a.x", "b.x", "c.x"]);
        all.extend(refs(E3, "lp", &["a.x", "b.x"]));
        let expected = [
            ("lp", "a.x"),
            ("lt", "c.x"),
            ("lt", "a.x"),
            ("lp", "b.x"),
            ("lt", "b.x"),
        ];
        assert_eq!(fetch_order(&all), expected);
        all.reverse();
        // a ref that two checks read is one element of the set
        all.push(all[0].clone());
        assert_eq!(fetch_order(&all), expected);
    }

    #[test]
    fn a_ninth_group_makes_the_grouping_map_a_hash_map() {
        let paths = ["p1", "p2", "p3", "p4", "p5", "p6", "p7", "p8", "p9"];
        let order = |n: usize| -> Vec<String> {
            fetch_order(&refs(E1, "t", &paths[..n]))
                .into_iter()
                .map(|(_, path)| path.to_string())
                .collect()
        };
        assert_eq!(order(8), ["p3", "p5", "p8", "p4", "p6", "p2", "p7", "p1"]);
        assert_eq!(
            order(9),
            ["p9", "p8", "p4", "p2", "p7", "p6", "p3", "p1", "p5"]
        );
    }
}
