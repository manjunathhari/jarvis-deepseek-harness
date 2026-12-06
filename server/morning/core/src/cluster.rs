//! Grouping headlines about the same story by title similarity.
//!
//! Each title becomes a set of meaningful words (lowercased, short and common
//! words dropped, simple plurals folded). Two headlines are the same story when
//! their word sets overlap enough (Jaccard >= 0.4, or one title's words are
//! mostly inside the other's) and they share at least two words. Clusters are
//! built greedily, newest first; a cluster's outlet count is the number of
//! different sources in it.

use std::collections::{BTreeSet, HashSet};

use crate::types::Headline;

const STOP: &[&str] = &[
    "the", "and", "for", "with", "from", "that", "this", "are", "was", "were", "has", "have", "had", "its", "his", "her",
    "their", "they", "will", "would", "could", "should", "after", "before", "over", "under", "into", "onto", "about",
    "says", "said", "say", "new", "news", "live", "latest", "update", "updates", "amid", "as", "at", "by", "in", "of",
    "on", "to", "up", "a", "an", "is", "be", "it", "or", "not", "but", "who", "what", "why", "how", "when", "than",
    "more", "most", "out", "off", "all", "two", "one", "video", "watch", "report", "reports",
];

/// The meaningful words of a title.
pub fn words(title: &str) -> BTreeSet<String> {
    title
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.chars().count() > 2)
        .map(|w| {
            let w = w.to_lowercase();
            // Fold simple plurals so "talks"/"talk" and "tariffs"/"tariff" match.
            if w.len() > 4 && w.ends_with('s') && !w.ends_with("ss") { w[..w.len() - 1].to_string() } else { w }
        })
        .filter(|w| !STOP.contains(&w.as_str()))
        .collect()
}

/// How alike two word sets are, 0 to 1.
pub fn similarity(a: &BTreeSet<String>, b: &BTreeSet<String>) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    let shared = a.intersection(b).count();
    if shared < 2 {
        return 0.0;
    }
    let jaccard = shared as f64 / a.union(b).count() as f64;
    let containment = shared as f64 / a.len().min(b.len()) as f64;
    let contained = containment >= 0.75 || (shared >= 3 && containment >= 0.6);
    jaccard.max(if contained { 0.5 } else { 0.0 })
}

pub const SAME_STORY: f64 = 0.4;

/// One story and the headlines that tell it.
#[derive(Clone, Debug)]
pub struct Cluster {
    /// The headline that stands for it: the earliest-published direct link.
    pub lead: Headline,
    pub members: Vec<Headline>,
    /// Different outlets that carried it.
    pub outlets: u32,
}

/// Group headlines into stories, most-covered first, then newest.
pub fn cluster(items: &[Headline]) -> Vec<Cluster> {
    let mut sorted: Vec<&Headline> = items.iter().collect();
    sorted.sort_by_key(|h| std::cmp::Reverse(h.published));
    let mut groups: Vec<(BTreeSet<String>, Vec<Headline>)> = Vec::new();
    for h in sorted {
        let w = words(&h.title);
        let best = groups
            .iter()
            .enumerate()
            .map(|(i, (gw, _))| (i, similarity(&w, gw)))
            .filter(|(_, s)| *s >= SAME_STORY)
            .max_by(|a, b| a.1.total_cmp(&b.1));
        match best {
            Some((i, _)) => {
                let (gw, members) = &mut groups[i];
                gw.extend(w);
                members.push(h.clone());
            }
            None => groups.push((w, vec![h.clone()])),
        }
    }
    let mut clusters: Vec<Cluster> = groups
        .into_iter()
        .map(|(gw, members)| {
            let outlets = members.iter().map(|m| m.source.as_str()).collect::<HashSet<_>>().len() as u32;
            let lead = members
                .iter()
                .filter(|m| !m.via_google)
                .min_by_key(|m| if m.published > 0 { m.published } else { i64::MAX })
                .or(members.first())
                .cloned()
                .unwrap_or_default();
            let id = cluster_id(&gw);
            let mut lead = lead;
            lead.outlets = outlets.max(1);
            lead.cluster_id = id;
            Cluster { lead, members, outlets: outlets.max(1) }
        })
        .collect();
    clusters.sort_by(|a, b| b.outlets.cmp(&a.outlets).then(b.lead.published.cmp(&a.lead.published)));
    clusters
}

/// A short stable id from a cluster's first few words.
fn cluster_id(words: &BTreeSet<String>) -> String {
    let mut h: u64 = 0xcbf2_9ce4_8422_2325;
    for w in words.iter().take(6) {
        for b in w.bytes() {
            h ^= u64::from(b);
            h = h.wrapping_mul(0x0100_0000_01b3);
        }
    }
    format!("c-{:08x}", h as u32)
}

/// Collapse a list of headlines to one row per story (the lead, with its outlet count).
pub fn dedupe(items: &[Headline], max: usize) -> Vec<Headline> {
    let mut leads: Vec<Headline> = cluster(items).into_iter().map(|c| c.lead).collect();
    // Within the list keep newest first; the count still shows on each row.
    leads.sort_by_key(|h| std::cmp::Reverse(h.published));
    leads.truncate(max);
    leads
}

#[cfg(test)]
mod tests {
    use super::*;

    fn h(title: &str, source: &str, published: i64) -> Headline {
        Headline { title: title.into(), source: source.into(), url: format!("https://{source}.example/{published}"), published, outlets: 1, ..Default::default() }
    }

    #[test]
    fn same_story_from_three_outlets_is_one_cluster() {
        let items = vec![
            h("Earthquake of magnitude 7.1 strikes off Japan coast", "BBC", 100),
            h("Japan coast hit by magnitude 7.1 earthquake, tsunami warning issued", "NHK", 110),
            h("Magnitude 7.1 earthquake strikes Japan", "Al Jazeera", 120),
            h("India's central bank holds interest rates steady", "The Hindu", 130),
            h("Bengaluru metro Yellow Line opens to public", "Deccan Herald", 140),
        ];
        let c = cluster(&items);
        assert_eq!(c[0].outlets, 3);
        assert_eq!(c[0].members.len(), 3);
        assert_eq!(c[0].lead.source, "BBC", "the earliest report leads");
        assert_eq!(c.len(), 3);
        assert!(c[1..].iter().all(|x| x.outlets == 1));
    }

    #[test]
    fn reworded_headlines_match() {
        let a = words("RBI keeps repo rate unchanged at 6.5 per cent");
        let b = words("RBI holds repo rate steady at 6.5%");
        assert!(similarity(&a, &b) >= SAME_STORY);
    }

    #[test]
    fn same_outlet_twice_counts_once() {
        let items = vec![h("Floods in Assam displace thousands", "NDTV", 1), h("Assam floods displace thousands more", "NDTV", 2)];
        let c = cluster(&items);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].outlets, 1);
    }

    #[test]
    fn unrelated_titles_sharing_one_word_stay_apart() {
        let a = words("Election results in Germany");
        let b = words("Germany wins the World Cup");
        assert_eq!(similarity(&a, &b), 0.0);
    }
}
