use crate::{
    adapters::raydium_cpmm::{identity, Market},
    error::require,
    state::{allocate, registry_address, REGISTRY_VERSION},
    validation::*,
};
use mandate_wire::{
    encode_registry, ids::*, payload_contains, settlement_mint, source, Error, Registry,
    PAYLOAD_LEN, REGISTRY_LEN,
};
use pinocchio::{
    cpi::Signer, error::ProgramError, instruction::seeds, AccountView, Address, ProgramResult,
};

#[cfg(target_os = "solana")]
const BOOTSTRAP: Address = Address::from_str_const(env!(
    "FOLIOCASH_BOOTSTRAP_AUTHORITY",
    "Set the dedicated devnet bootstrap public address before compiling the SBF program."
));

fn bootstrap(a: &AccountView) -> ProgramResult {
    signer(a)?;
    writable(a)?;
    // A host binary can never authorize bootstrap.
    #[cfg(not(target_os = "solana"))]
    return Err(crate::error::custom(Error::InvalidBootstrapAuthority));
    #[cfg(target_os = "solana")]
    require(a.address() == &BOOTSTRAP, Error::InvalidBootstrapAuthority)
}

pub fn run(id: &Address, a: &mut [AccountView], payload: &[u8; PAYLOAD_LEN]) -> ProgramResult {
    bootstrap(&a[0])?;
    let bump = registry_address(id, &a[1])?;
    writable(&a[1])?;
    require(missing(&a[1]), Error::RegistryAlreadyInitialized)?;
    require(
        a[0].address() != a[1].address() && !payload_contains(payload, id.as_array()),
        Error::ForbiddenAccountAlias,
    )?;
    unrelated(&a[0], payload, id)?;
    unrelated(&a[1], payload, id)?;
    legacy(&a[3], &a[4], &a[2])?;
    identity(&a[5], &a[6])?;
    let (authority, b) = pda(&[b"vault_and_lp_mint_auth_seed"], a[5].address())?;
    require(
        authority.as_array() == &CPMM_AUTHORITY && b == 255,
        Error::InvalidPoolAuthority,
    )?;
    let cash = settlement_mint(payload);
    mint(&a[7], &cash)?;
    for (i, group) in a[8..].as_chunks::<6>().0.iter().enumerate() {
        let s = source(payload, i as u8).map_err(ProgramError::Custom)?;
        mint(&group[0], &s.mint)?;
        Market::from_group(&group[1..]).validate(&s, &cash, true)?;
    }
    let binding = Registry {
        bump,
        program: id.to_bytes(),
        hash: solana_sha256_hasher::hash(payload).to_bytes(),
        payload,
    };
    let bump_seed = [bump];
    let seeds = seeds!(b"registry", &REGISTRY_VERSION, &bump_seed);
    allocate(
        &a[0],
        &a[1],
        id,
        REGISTRY_LEN,
        &[Signer::from(&seeds)],
        Error::RegistryAlreadyInitialized,
    )?;
    encode_registry(&binding, &mut a[1].try_borrow_mut()?).map_err(ProgramError::Custom)
}
