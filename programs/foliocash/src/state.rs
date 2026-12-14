use crate::{
    error::require,
    validation::{exact, key, missing, pda, writable},
};
use mandate_wire::{
    decode_mandate, decode_registry, encode_mandate, payload_contains, Error, Key, Mandate,
    Registry,
};
use pinocchio::{
    cpi::Signer,
    error::ProgramError,
    sysvars::{rent::Rent, Sysvar},
    AccountView, Address, ProgramResult,
};
use pinocchio_system::instructions::{Allocate, Assign, CreateAccount, Transfer};

pub const REGISTRY_VERSION: [u8; 2] = [1, 0];

pub fn registry_address(id: &Address, a: &AccountView) -> Result<u8, ProgramError> {
    let (expected, bump) = pda(&[b"registry", &REGISTRY_VERSION], id)?;
    require(a.address() == &expected, Error::InvalidPda)?;
    Ok(bump)
}

pub fn mandate_address(
    id: &Address,
    a: &AccountView,
    owner: &Key,
    nonce: &[u8; 16],
) -> Result<u8, ProgramError> {
    let (expected, bump) = pda(&[b"mandate", owner, nonce], id)?;
    require(a.address() == &expected, Error::InvalidPda)?;
    Ok(bump)
}

pub fn registry<'a>(
    id: &Address,
    a: &AccountView,
    d: &'a [u8],
    m: Option<&Mandate>,
) -> Result<Registry<'a>, ProgramError> {
    require(a.owned_by(id) && !a.executable(), Error::WrongProgramOwner)?;
    let r = decode_registry(d).map_err(ProgramError::Custom)?;
    require(&r.program == id.as_array(), Error::WrongProgramOwner)?;
    require(registry_address(id, a)? == r.bump, Error::InvalidPda)?;
    require(
        !payload_contains(r.payload, id.as_array())
            && !payload_contains(r.payload, a.address().as_array()),
        Error::ForbiddenAccountAlias,
    )?;
    require(
        solana_sha256_hasher::hash(r.payload).to_bytes() == r.hash,
        Error::RegistryHashMismatch,
    )?;
    if let Some(m) = m {
        exact(a, &m.registry, Error::RegistryMismatch)?;
        require(r.hash == m.registry_hash, Error::RegistryHashMismatch)?;
    }
    Ok(r)
}

pub fn mandate(id: &Address, a: &AccountView) -> Result<Mandate, ProgramError> {
    require(a.owned_by(id) && !a.executable(), Error::WrongProgramOwner)?;
    let m = decode_mandate(&a.try_borrow()?).map_err(ProgramError::Custom)?;
    require(&m.program == id.as_array(), Error::WrongProgramOwner)?;
    require(
        mandate_address(id, a, &m.owner, &m.nonce)? == m.bump,
        Error::InvalidPda,
    )?;
    require(
        ![m.registry, m.owner, m.planner, m.recipient, m.recipient_ata].contains(&key(a)),
        Error::ForbiddenAccountAlias,
    )?;
    Ok(m)
}

pub fn store(a: &mut AccountView, m: &Mandate) -> ProgramResult {
    writable(a)?;
    encode_mandate(m, &mut a.try_borrow_mut()?).map_err(ProgramError::Custom)
}

/// A system-owned, empty PDA can have unsolicited lamports before setup.
/// Never allocate, assign, or reset an initialized record.
pub fn allocate(
    payer: &AccountView,
    a: &AccountView,
    id: &Address,
    size: usize,
    signers: &[Signer],
    already: Error,
) -> ProgramResult {
    require(missing(a), already)?;
    writable(a)?;
    let rent = Rent::get()?.try_minimum_balance(size)?;
    if a.lamports() == 0 {
        CreateAccount {
            from: payer,
            to: a,
            lamports: rent,
            space: size as u64,
            owner: id,
        }
        .invoke_signed(signers)?;
    } else {
        let top_up = rent.saturating_sub(a.lamports());
        if top_up != 0 {
            Transfer {
                from: payer,
                to: a,
                lamports: top_up,
            }
            .invoke()?;
        }
        Allocate {
            account: a,
            space: size as u64,
        }
        .invoke_signed(signers)?;
        Assign {
            account: a,
            owner: id,
        }
        .invoke_signed(signers)?;
    }
    require(
        a.owned_by(id) && a.data_len() == size && a.lamports() >= rent,
        Error::InvalidAccountSize,
    )
}
