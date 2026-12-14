use crate::error::{custom, require};
use mandate_core::ClockInput;
use mandate_wire::{ids::*, payload_contains, Error, Key, PAYLOAD_LEN};
use pinocchio::{
    error::ProgramError,
    sysvars::{clock::Clock, Sysvar},
    AccountView, Address, ProgramResult,
};
use pinocchio_associated_token_account::instructions::CreateIdempotent;

pub fn clock() -> Result<ClockInput, ProgramError> {
    let c = Clock::get()?;
    Ok(ClockInput {
        unix_timestamp: c.unix_timestamp,
        slot: c.slot,
    })
}

pub fn signer(a: &AccountView) -> ProgramResult {
    require(a.is_signer(), Error::MissingRequiredSignature)
}
pub fn writable(a: &AccountView) -> ProgramResult {
    require(a.is_writable(), Error::AccountNotWritable)
}
pub fn key(a: &AccountView) -> Key {
    a.address().to_bytes()
}
pub fn exact(a: &AccountView, expected: &Key, e: Error) -> ProgramResult {
    require(a.address().as_array() == expected, e)
}
pub fn program(a: &AccountView, id: &Key, e: Error) -> ProgramResult {
    exact(a, id, e)?;
    require(a.executable(), Error::WrongExecutableProgram)
}

pub fn legacy(token: &AccountView, ata: &AccountView, system: &AccountView) -> ProgramResult {
    program(token, &TOKEN_PROGRAM, Error::WrongTokenProgram)?;
    program(ata, &ATA_PROGRAM, Error::WrongAssociatedTokenProgram)?;
    program(system, &SYSTEM_PROGRAM, Error::WrongSystemProgram)
}

pub fn pda(seeds: &[&[u8]], id: &Address) -> Result<(Address, u8), ProgramError> {
    Address::try_find_program_address(seeds, id).ok_or(custom(Error::InvalidPda))
}

pub fn canonical_ata(a: &AccountView, owner: &Key, mint: &Key) -> ProgramResult {
    let (expected, _) = pda(&[owner, &TOKEN_PROGRAM, mint], &Address::from(ATA_PROGRAM))?;
    require(a.address() == &expected, Error::InvalidPda)
}

pub fn unrelated(a: &AccountView, payload: &[u8; PAYLOAD_LEN], program: &Address) -> ProgramResult {
    require(
        a.address() != program
            && !a.executable()
            && !payload_contains(payload, a.address().as_array()),
        Error::ForbiddenAccountAlias,
    )
}

pub fn missing(a: &AccountView) -> bool {
    a.owned_by(&Address::from(SYSTEM_PROGRAM)) && a.is_data_empty() && !a.executable()
}

pub fn mint(a: &AccountView, expected: &Key) -> ProgramResult {
    exact(a, expected, Error::InvalidMint)?;
    require(
        a.owned_by(&Address::from(TOKEN_PROGRAM)) && !a.executable() && a.data_len() == 82,
        Error::InvalidMint,
    )?;
    let d = a.try_borrow()?;
    require(
        d[45] == 1 && (d[..4] == [0; 4] || d[..4] == [1, 0, 0, 0]),
        Error::InvalidMint,
    )?;
    require(d[44] == 6, Error::InvalidMintDecimals)?;
    require(d[46..50] == [0; 4], Error::MintHasFreezeAuthority)
}

/// Returns the current balance only for an undelegated, initialized legacy
/// token account. Re-check on every post-CPI read. No borrow survives this call.
pub fn token(a: &AccountView, mint: &Key, owner: &Key) -> Result<u64, ProgramError> {
    require(
        a.owned_by(&Address::from(TOKEN_PROGRAM)) && !a.executable() && a.data_len() == 165,
        Error::InvalidTokenAccount,
    )?;
    let d = a.try_borrow()?;
    require(&d[..32] == mint, Error::InvalidMint)?;
    require(&d[32..64] == owner, Error::InvalidTokenAuthority)?;
    require(
        d[108] == 1 && d[109..113] == [0; 4],
        Error::InvalidTokenAccount,
    )?;
    require(
        d[72..76] == [0; 4] && d[121..129] == [0; 8],
        Error::UnexpectedDelegate,
    )?;
    require(d[129..133] == [0; 4], Error::UnexpectedCloseAuthority)?;
    Ok(u64::from_le_bytes(
        d[64..72]
            .try_into()
            .map_err(|_| custom(Error::MalformedAccountData))?,
    ))
}

/// Both setup and recovery use the legacy idempotent ATA instruction. The
/// canonical address is checked even for absent and protected accounts.
pub fn ensure_ata(
    payer: &AccountView,
    account: &AccountView,
    wallet: &AccountView,
    mint: &AccountView,
    system_program: &AccountView,
    token_program: &AccountView,
) -> Result<u64, ProgramError> {
    canonical_ata(
        account,
        wallet.address().as_array(),
        mint.address().as_array(),
    )?;
    if missing(account) {
        CreateIdempotent {
            funding_account: payer,
            account,
            wallet,
            mint,
            system_program,
            token_program,
        }
        .invoke()?;
    }
    token(
        account,
        mint.address().as_array(),
        wallet.address().as_array(),
    )
}
