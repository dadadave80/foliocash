use crate::{
    adapters::raydium_cpmm::{identity, swap, Market},
    error::{custom, rejected, require},
    state::{mandate, registry, store},
    validation::*,
};
use mandate_core::{
    apply_leg, begin, finalize, may_execute_next, AttemptHeader, AuthorizedLeg, ObservedLeg, Reject,
};
use mandate_wire::{ids::TOKEN_PROGRAM, settlement_mint, source, Error, Mandate};
use pinocchio::{
    cpi::Signer, error::ProgramError, instruction::seeds, AccountView, Address, ProgramResult,
};

#[inline(never)]
fn check_groups(
    id: &Address,
    a: &[AccountView],
    m: &Mandate,
    legs: &[AuthorizedLeg],
) -> ProgramResult {
    let data = a[1].try_borrow()?;
    let r = registry(id, &a[1], &data, Some(m))?;
    let cash = settlement_mint(r.payload);
    mint(&a[7], &cash)?;
    unrelated(&a[2], r.payload, id)?;
    unrelated(&a[3], r.payload, id)?;
    exact(&a[3], &m.recipient_ata, Error::InvalidRecipient)?;
    canonical_ata(&a[3], &m.recipient, &cash)?;
    token(&a[3], &cash, &m.recipient)?;
    for (leg, group) in legs.iter().zip(a[8..].as_chunks::<7>().0.iter()) {
        for pos in [1, 2, 4, 5, 6] {
            writable(&group[pos])?;
        }
        let i = leg.source_index as usize;
        let s = source(r.payload, leg.source_index).map_err(ProgramError::Custom)?;
        mint(&group[0], &s.mint)?;
        unrelated(&group[1], r.payload, id)?;
        canonical_ata(&group[1], a[2].address().as_array(), &s.mint)?;
        let total = m.accounting.spent[i]
            .checked_add(leg.amount_in)
            .ok_or(rejected(Reject::SpentOverflow))?;
        if total > m.policy.caps[i] {
            return Err(rejected(Reject::CapExceeded));
        }
        require(
            token(&group[1], &s.mint, a[2].address().as_array())? >= leg.amount_in,
            Error::InsufficientInventory,
        )?;
        Market::from_group(&group[2..]).validate(&s, &cash, false)?;
    }
    Ok(())
}

#[inline(never)]
fn observe(
    a: &[AccountView],
    group: &[AccountView],
    m: &Mandate,
    leg: &AuthorizedLeg,
    signers: &[Signer],
) -> Result<ObservedLeg, ProgramError> {
    let source = group[0].address().as_array();
    let cash = a[7].address().as_array();
    let vault_owner = a[2].address().as_array();
    let before_source = token(&group[1], source, vault_owner)?;
    let before_recipient = token(&a[3], cash, &m.recipient)?;
    swap(a, group, leg, signers)?;
    let debit = before_source
        .checked_sub(token(&group[1], source, vault_owner)?)
        .ok_or(custom(Error::SourceBalanceIncreased))?;
    let credit = token(&a[3], cash, &m.recipient)?
        .checked_sub(before_recipient)
        .ok_or(custom(Error::RecipientBalanceDecreased))?;
    Ok(ObservedLeg {
        source_index: leg.source_index,
        debit,
        credit,
    })
}

pub fn run(
    id: &Address,
    a: &mut [AccountView],
    header: AttemptHeader,
    legs: &[AuthorizedLeg],
) -> ProgramResult {
    signer(&a[0])?;
    writable(&a[2])?;
    writable(&a[3])?;
    program(&a[4], &TOKEN_PROGRAM, Error::WrongTokenProgram)?;
    identity(&a[5], &a[6])?;
    let mut m = mandate(id, &a[2])?;
    exact(&a[0], &m.planner, Error::InvalidPlanner)?;
    let mut working = begin(&m.policy, &m.accounting, header, clock()?).map_err(rejected)?;
    check_groups(id, a, &m, legs)?;
    let bump = [m.bump];
    let seeds = seeds!(b"mandate", &m.owner, &m.nonce, &bump);
    let signers = [Signer::from(&seeds)];
    let mut record = [0u8; 58 + 17 * 3];
    record[..8].copy_from_slice(b"FLCRCP01");
    record[8..40].copy_from_slice(a[2].address().as_array());
    record[40..48].copy_from_slice(&m.accounting.sequence.to_le_bytes());
    record[48..56].copy_from_slice(&m.accounting.raised.to_le_bytes());
    record[56] = header.kind as u8;
    for (i, (leg, group)) in legs
        .iter()
        .zip(a[8..].as_chunks::<7>().0.iter())
        .enumerate()
    {
        if !may_execute_next(&m.policy, &working) {
            break;
        }
        let actual = observe(a, group, &m, leg, &signers)?;
        working = apply_leg(&m.policy, working, *leg, actual).map_err(rejected)?;
        let offset = 58 + i * 17;
        record[offset] = actual.source_index;
        record[offset + 1..offset + 9].copy_from_slice(&actual.debit.to_le_bytes());
        record[offset + 9..offset + 17].copy_from_slice(&actual.credit.to_le_bytes());
    }
    let count = working.executed_count();
    m.accounting = finalize(&m.policy, working).map_err(rejected)?;
    store(&mut a[2], &m)?;
    record[57] = count;
    emit(&record[..58 + 17 * usize::from(count)]);
    Ok(())
}

fn emit(record: &[u8]) {
    #[cfg(target_os = "solana")]
    {
        let fields = [record];
        // SAFETY: The syscall consumes one valid slice descriptor synchronously.
        unsafe { pinocchio::syscalls::sol_log_data(fields.as_ptr().cast(), 1) };
    }
    #[cfg(not(target_os = "solana"))]
    let _ = record;
}
