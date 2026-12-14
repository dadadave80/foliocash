//! Allocation-free transition rules. The caller authenticates identities, time,
//! observed balance deltas and the immutable policy for the entire attempt.
#![no_std]
#![forbid(unsafe_code)]
mod arithmetic;
mod transition;
mod types;
pub use arithmetic::*;
pub use transition::*;
pub use types::*;
