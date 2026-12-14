use crate::{
    error::{custom, require},
    state::{mandate, registry},
    validation::*,
};
use mandate_wire::{source, Error};
use pinocchio::{
    cpi::Signer, error::ProgramError, instruction::seeds, AccountView, Address, ProgramResult,
};
use pinocchio_token::instructions::{CloseAccount, TransferChecked};

pub fn run(id: &Address, a: &[AccountView], source_index: u8, close_empty: bool) -> ProgramResult {
    signer(&a[0])?;
    for i in [0, 4, 5] {
        writable(&a[i])?;
    }
    legacy(&a[6], &a[7], &a[8])?;
    let m = mandate(id, &a[2])?;
    exact(&a[0], &m.owner, Error::InvalidOwner)?;
    require(
        mandate_core::recovery_allowed(&m.policy, &m.accounting, clock()?),
        Error::RecoveryNotAllowed,
    )?;
    let s = {
        let data = a[1].try_borrow()?;
        let r = registry(id, &a[1], &data, Some(&m))?;
        unrelated(&a[4], r.payload, id)?;
        unrelated(&a[5], r.payload, id)?;
        source(r.payload, source_index).map_err(ProgramError::Custom)?
    };
    mint(&a[3], &s.mint)?;
    let owner = key(&a[2]);
    canonical_ata(&a[4], &owner, &s.mint)?;
    let balance = token(&a[4], &s.mint, &owner)?;
    let prior = ensure_ata(&a[0], &a[5], &a[0], &a[3], &a[8], &a[6])?;
    let bump = [m.bump];
    let seeds = seeds!(b"mandate", &m.owner, &m.nonce, &bump);
    let signers = [Signer::from(&seeds)];
    if balance > 0 {
        let expected = prior
            .checked_add(balance)
            .ok_or(custom(Error::InvalidTokenAccount))?;
        TransferChecked::new(&a[4], &a[3], &a[5], &a[2], balance, 6).invoke_signed(&signers)?;
        require(
            token(&a[5], &s.mint, &m.owner)? == expected && token(&a[4], &s.mint, &owner)? == 0,
            Error::InvalidTokenAccount,
        )?;
    }
    if close_empty {
        let total = a[0]
            .lamports()
            .checked_add(a[4].lamports())
            .ok_or(custom(Error::InvalidTokenAccount))?;
        CloseAccount::new(&a[4], &a[0], &a[2]).invoke_signed(&signers)?;
        require(
            a[4].lamports() == 0 && a[0].lamports() == total,
            Error::InvalidTokenAccount,
        )?;
    }
    Ok(())
}
