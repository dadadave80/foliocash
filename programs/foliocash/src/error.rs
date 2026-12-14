use mandate_core::Reject;
use mandate_wire::Error;
use pinocchio::{error::ProgramError, ProgramResult};

#[inline]
pub fn custom(e: Error) -> ProgramError {
    ProgramError::Custom(e as u32)
}
#[inline]
pub fn rejected(e: Reject) -> ProgramError {
    ProgramError::Custom(e as u32)
}
#[inline]
pub fn require(condition: bool, e: Error) -> ProgramResult {
    if condition {
        Ok(())
    } else {
        Err(custom(e))
    }
}
