//! Timing rules for the link to the brain, kept apart from the socket so they can be tested.
//!
//! - Retry: 1 s after a drop, doubling to at most 15 s; a session that lasted more than 30 s
//!   starts again from 1 s. A kick (the phone's network came back, or the app came back on
//!   screen) skips the wait.
//! - Dead link: a ping goes out every 15 s and the gate answers each with a pong. With no
//!   frame at all for 40 s the link is taken as dead (a phone that slept or changed network
//!   often leaves a socket that never errors). After a kick, a link that stays silent for 5 s
//!   after its probe ping is dead too.

pub const MAX_BACKOFF_S: u64 = 15;
pub const SILENT_DEAD_MS: u64 = 40_000;
pub const PROBE_DEAD_MS: u64 = 5_000;

/// How long to wait before the next try, and the backoff to keep for the one after.
/// `backoff` is the current backoff in seconds, `lasted_ms` how long the session that just
/// ended was up, `kicked` whether a kick arrived (then there is no wait at all).
pub fn retry_wait(backoff: u64, lasted_ms: u64, kicked: bool) -> (u64, u64) {
    let current = if lasted_ms > 30_000 { 1 } else { backoff.clamp(1, MAX_BACKOFF_S) };
    let next = (current * 2).min(MAX_BACKOFF_S);
    if kicked { (0, 1) } else { (current, next) }
}

/// Whether a link that last heard from the gate at `last_rx_ms` is dead at `now_ms`.
/// `probe_at_ms` is when a kick's probe ping went out, if one is waiting for an answer.
pub fn link_dead(now_ms: u64, last_rx_ms: u64, probe_at_ms: Option<u64>) -> bool {
    if now_ms.saturating_sub(last_rx_ms) >= SILENT_DEAD_MS {
        return true;
    }
    matches!(probe_at_ms, Some(p) if last_rx_ms < p && now_ms.saturating_sub(p) >= PROBE_DEAD_MS)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_doubles_to_fifteen() {
        let mut b = 1;
        let mut waits = vec![];
        for _ in 0..6 {
            let (wait, next) = retry_wait(b, 1_000, false);
            waits.push(wait);
            b = next;
        }
        assert_eq!(waits, vec![1, 2, 4, 8, 15, 15]);
    }

    #[test]
    fn long_session_starts_over() {
        assert_eq!(retry_wait(15, 31_000, false), (1, 2));
        assert_eq!(retry_wait(15, 29_000, false), (15, 15));
    }

    #[test]
    fn kick_skips_the_wait_and_resets() {
        assert_eq!(retry_wait(15, 1_000, true), (0, 1));
    }

    #[test]
    fn silent_link_is_dead_after_forty_seconds() {
        assert!(!link_dead(39_999, 0, None));
        assert!(link_dead(40_000, 0, None));
    }

    #[test]
    fn probe_answered_keeps_link() {
        // Probe at 10 s, a frame at 11 s: alive.
        assert!(!link_dead(20_000, 11_000, Some(10_000)));
    }

    #[test]
    fn probe_unanswered_is_dead_after_five_seconds() {
        assert!(!link_dead(14_000, 9_000, Some(10_000)));
        assert!(link_dead(15_000, 9_000, Some(10_000)));
    }
}
