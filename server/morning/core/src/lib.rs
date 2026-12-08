//! morning-core: what the Morning Room's server and apps share.
//!
//! - [`types`]: every payload (headlines, weather, the most-covered story, videos,
//!   tiles, the snapshot a window opens with). One definition for both sides.
//! - [`text`]: cleaning untrusted feed text and links before anyone shows them.
//! - [`cluster`]: grouping headlines about the same story ("covered by N outlets").
//! - [`layout`]: the free tile board: add, remove, move, resize, expand, collapse,
//!   restore, reset, with other tiles moving out of the way.
//! - [`review`]: the spoken morning review, built by code from a snapshot.
//! - [`time`]: short relative times ("5 min ago") and country flags.
//!
//! jarvis-morning uses it natively; app/morning-wasm builds it as WebAssembly so the
//! PC and phone apps draw and rearrange tiles with exactly the same rules.

pub mod cluster;
pub mod layout;
pub mod review;
pub mod text;
pub mod time;
pub mod types;

pub use layout::{add_second_player, apply, default_layout, validate_layout, Device, LayoutOp, MAX_PLAYERS, PLAYER_IDS};
pub use review::{build_review, Review, ReviewLine, ReviewSegment};
pub use types::*;
