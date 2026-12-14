//! Fixed-domain FolioCash custody and exact-input execution.
#![cfg_attr(target_os = "solana", no_std)]

mod adapters;
mod entrypoint;
mod error;
mod processor;
mod state;
mod validation;

pub use entrypoint::process_instruction;
