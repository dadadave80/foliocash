use crate::{error::require, processor};
use mandate_wire::{decode_instruction, Error, Instruction};
use pinocchio::{error::ProgramError, AccountView, Address, ProgramResult};

#[cfg(target_os = "solana")]
pinocchio::program_entrypoint!(process_instruction, 30);
#[cfg(target_os = "solana")]
pinocchio::no_allocator!();
#[cfg(target_os = "solana")]
pinocchio::nostd_panic_handler!();

/// The largest valid instruction has 29 positions. Decode one more so excess
/// accounts can never be accepted by truncation in the entrypoint.
pub fn process_instruction(
    program: &Address,
    accounts: &mut [AccountView],
    data: &[u8],
) -> ProgramResult {
    let ix = decode_instruction(data).map_err(ProgramError::Custom)?;
    let n = match ix {
        Instruction::Initialize { .. } => 26,
        Instruction::Create { .. } => 19,
        Instruction::Execute { header, .. } => 8 + 7 * usize::from(header.leg_count),
        Instruction::Cancel => 2,
        Instruction::Recover { .. } => 9,
    };
    require(accounts.len() == n, Error::InvalidAccountCount)?;
    match ix {
        Instruction::Initialize { payload } => {
            processor::initialize_registry::run(program, accounts, payload)
        }
        Instruction::Create { nonce, policy } => {
            processor::create::run(program, accounts, nonce, &policy)
        }
        Instruction::Execute { header, legs } => processor::execute::run(
            program,
            accounts,
            header,
            &legs[..usize::from(header.leg_count)],
        ),
        Instruction::Cancel => processor::cancel::run(program, accounts),
        Instruction::Recover {
            source_index,
            close_empty,
        } => processor::recover::run(program, accounts, source_index, close_empty),
    }
}
