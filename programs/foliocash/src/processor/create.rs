use crate::{
    error::{rejected, require},
    state::{allocate, mandate_address, registry, store},
    validation::*,
};
use mandate_core::{Accounting, Lifecycle, Policy};
use mandate_wire::{settlement_mint, source, Error, Mandate, MANDATE_LEN};
use pinocchio::{
    cpi::Signer, error::ProgramError, instruction::seeds, AccountView, Address, ProgramResult,
};
use pinocchio_token::instructions::TransferChecked;

pub fn run(id: &Address, a: &mut [AccountView], nonce: [u8; 16], policy: &Policy) -> ProgramResult {
    signer(&a[0])?;
    for i in [0, 4, 6, 11, 12, 14, 15, 17, 18] {
        writable(&a[i])?;
    }
    legacy(&a[7], &a[8], &a[9])?;
    let owner = key(&a[0]);
    let bump = mandate_address(id, &a[4], &owner, &nonce)?;
    require(missing(&a[4]), Error::MandateAlreadyInitialized)?;
    mandate_core::validate_policy(policy, clock()?).map_err(rejected)?;
    let registry_hash = {
        let data = a[3].try_borrow()?;
        let r = registry(id, &a[3], &data, None)?;
        // Only owner, planner and recipient identities may overlap.
        let roles = [0, 1, 2, 3, 4, 6, 11, 12, 14, 15, 17, 18];
        for (i, &pos) in roles.iter().enumerate() {
            unrelated(&a[pos], r.payload, id)?;
            if i >= 3 {
                require(
                    !roles[..i]
                        .iter()
                        .any(|&j| a[j].address() == a[pos].address()),
                    Error::ForbiddenAccountAlias,
                )?;
            }
        }
        let cash = settlement_mint(r.payload);
        mint(&a[5], &cash)?;
        canonical_ata(&a[6], a[2].address().as_array(), &cash)?;
        if !missing(&a[6]) {
            token(&a[6], &cash, a[2].address().as_array())?;
        }
        for (i, group) in a[10..].as_chunks::<3>().0.iter().enumerate() {
            let s = source(r.payload, i as u8).map_err(ProgramError::Custom)?;
            mint(&group[0], &s.mint)?;
            canonical_ata(&group[1], &owner, &s.mint)?;
            canonical_ata(&group[2], a[4].address().as_array(), &s.mint)?;
            if policy.caps[i] > 0 || !missing(&group[1]) {
                require(
                    token(&group[1], &s.mint, &owner)? >= policy.caps[i],
                    Error::InsufficientInventory,
                )?;
            }
            if !missing(&group[2]) {
                token(&group[2], &s.mint, a[4].address().as_array())?;
            }
        }
        r.hash
    };
    let bump_seed = [bump];
    let seeds = seeds!(b"mandate", &owner, &nonce, &bump_seed);
    allocate(
        &a[0],
        &a[4],
        id,
        MANDATE_LEN,
        &[Signer::from(&seeds)],
        Error::MandateAlreadyInitialized,
    )?;
    ensure_ata(&a[0], &a[6], &a[2], &a[5], &a[9], &a[7])?;
    for (i, group) in a[10..].as_chunks::<3>().0.iter().enumerate() {
        let cap = policy.caps[i];
        if cap == 0 {
            continue;
        }
        let before = ensure_ata(&a[0], &group[2], &a[4], &group[0], &a[9], &a[7])?;
        let mint = group[0].address().as_array();
        let prior = token(&group[1], mint, &owner)?;
        TransferChecked::new(&group[1], &group[0], &group[2], &a[0], cap, 6).invoke()?;
        let debited = prior.checked_sub(token(&group[1], mint, &owner)?);
        let credited = token(&group[2], mint, a[4].address().as_array())?.checked_sub(before);
        require(
            debited == Some(cap) && credited == Some(cap),
            Error::InvalidTokenAccount,
        )?;
    }
    let m = Mandate {
        bump,
        nonce,
        program: id.to_bytes(),
        owner,
        planner: key(&a[1]),
        recipient: key(&a[2]),
        recipient_ata: key(&a[6]),
        registry: key(&a[3]),
        registry_hash,
        policy: *policy,
        accounting: Accounting {
            raised: 0,
            spent: [0; 3],
            sequence: 0,
            lifecycle: Lifecycle::Active,
        },
    };
    store(&mut a[4], &m)
}
