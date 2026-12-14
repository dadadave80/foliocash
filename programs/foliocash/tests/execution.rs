mod common;
use common::*;
use mandate_core::{ExecutionKind, Floor, Lifecycle, PolicyMode, Reject};
use mandate_wire::Error;

#[test]
fn direct_payout_is_the_observed_delta_and_receipt_matches_the_signed_cpi() {
    let mut f = Fixture::initialized();
    f.accounts
        .insert(payout(), token(CASH, RECIPIENT, 2_000 * UNIT));
    f.ok(create(nonce_policy(PolicyMode::Patient)));
    let mut l = leg(0, 100 * UNIT);
    l.min_out = 90 * UNIT;
    let request = execute(ExecutionKind::Partial, 0, &[l]);
    let r = f.ok(request.clone());
    assert_eq!(invocations(&r, DEX), 1);
    assert_eq!(invocations(&r, TOKEN), 2);
    let swap = &r.inner_instructions[0].instruction;
    let actual: Vec<_> = swap
        .accounts
        .iter()
        .map(|i| r.message.as_ref().unwrap().account_keys()[*i as usize])
        .collect();
    assert_eq!(
        actual,
        [
            mandate(),
            AUTH,
            config(),
            pool(0),
            vault(0),
            payout(),
            reserve(0, SOURCES[0]),
            reserve(0, CASH),
            TOKEN,
            TOKEN,
            SOURCES[0],
            CASH,
            observation(0)
        ]
    );
    assert_eq!(swap.data.len(), 24);
    assert_eq!(&swap.data[..8], &[143, 190, 90, 218, 196, 30, 51, 222]);
    assert_eq!(exact_u64(&swap.data, 8), l.amount_in);
    assert_eq!(exact_u64(&swap.data, 16), l.min_out);
    let q = cash_quote(0, l.amount_in);
    assert_eq!(q, 99_748_010);
    assert_eq!(f.amount(vault(0)), 400 * UNIT);
    assert_eq!(f.amount(payout()), 2_000 * UNIT + q);
    assert_eq!(f.amount(reserve(0, SOURCES[0])), RESERVES[0] + l.amount_in);
    assert_eq!(f.amount(reserve(0, CASH)), RESERVES[0] - q);
    let a = f.state().accounting;
    assert_eq!(a.raised, q);
    assert_eq!(a.spent, [l.amount_in, 0, 0]);
    assert_eq!(a.sequence, 1);
    let data = receipt(&f.logs()).unwrap();
    assert_eq!(data.len(), 75);
    assert_eq!(&data[8..40], mandate().as_ref());
    assert_eq!(exact_u64(&data, 40), 0);
    assert_eq!(exact_u64(&data, 48), 0);
    assert_eq!(&data[56..59], &[0, 1, 0]);
    assert_eq!(exact_u64(&data, 59), l.amount_in);
    assert_eq!(exact_u64(&data, 67), q);
    assert!(f
        .reject(request, Reject::StaleSequence as u32)
        .inner_instructions
        .is_empty());
    f.set_amount(payout(), 0);
    f.ok(execute(ExecutionKind::Partial, 1, &[leg(1, 100 * UNIT)]));
    assert_eq!(f.state().accounting.raised, q + f.amount(payout()));
    let next = receipt(&f.logs()).unwrap();
    assert_eq!(exact_u64(&next, 40), 1);
    assert_eq!(exact_u64(&next, 48), q);
}

#[test]
fn complete_uses_both_pool_directions_and_recovers_only_remaining_inventory() {
    let p = nonce_policy(PolicyMode::CompleteOnly);
    let mut f = Fixture::funded(p);
    let legs = [leg(1, 360 * UNIT), leg(0, 400 * UNIT)];
    let q = cash_quote(1, legs[0].amount_in) + cash_quote(0, legs[1].amount_in);
    f.ok(execute(ExecutionKind::Complete, 0, &legs));
    let a = f.state().accounting;
    assert_eq!(a.raised, q);
    assert_eq!(a.lifecycle, Lifecycle::Completed);
    assert_eq!(a.spent, [400 * UNIT, 360 * UNIT, 0]);
    assert_eq!(a.sequence, 1);
    let event = receipt(&f.logs()).unwrap();
    assert_eq!(event.len(), 92);
    assert_eq!(&event[56..59], &[1, 2, 1]);
    assert_eq!(event[75], 0);
    f.reject(cancel(), Reject::Inactive as u32);
    f.reject(
        execute(ExecutionKind::Complete, 1, &legs),
        Reject::Inactive as u32,
    );
    for i in 0..3 {
        f.ok(recover(i, true));
        assert_eq!(f.amount(owner_ata(i)), p.caps[i] - a.spent[i]);
    }
    assert_eq!(f.state().accounting, a);
    f.reject(create(p), Error::MandateAlreadyInitialized as u32);
}

#[test]
fn all_declared_groups_are_checked_before_selling_and_only_required_prefix_runs() {
    let mut p = nonce_policy(PolicyMode::Patient);
    p.target = cash_quote(1, 100 * UNIT);
    let mut f = Fixture::funded(p);
    let mut late = leg(0, 10 * UNIT);
    late.min_out = u64::MAX;
    let request = execute(ExecutionKind::Complete, 0, &[leg(1, 100 * UNIT), late]);
    let mut forged = request.clone();
    forged.accounts[17].pubkey = pool(2);
    assert!(f
        .reject(forged, Error::PoolBindingMismatch as u32)
        .inner_instructions
        .is_empty());
    let before = f.accounts.clone();
    let result = f.ok(request);
    assert_eq!(invocations(&result, DEX), 1);
    assert_eq!(f.state().accounting.spent, [0, 100 * UNIT, 0]);
    assert_eq!(receipt(&f.logs()).unwrap()[57], 1);
    for key in [
        vault(0),
        pool(0),
        reserve(0, SOURCES[0]),
        reserve(0, CASH),
        observation(0),
    ] {
        assert_eq!(f.accounts[&key], before[&key]);
    }
}

#[test]
fn expiry_deadline_and_donation_do_not_change_authorization() {
    let mut p = nonce_policy(PolicyMode::Patient);
    p.caps[1] = 125 * UNIT;
    let mut f = Fixture::funded(p);
    f.set_amount(vault(1), 300 * UNIT);
    let mut bad = execute(ExecutionKind::Partial, 0, &[leg(1, 100 * UNIT)]);
    put(&mut bad.data, 10, SLOT - 1);
    assert!(f
        .reject(bad, Reject::AttemptExpired as u32)
        .inner_instructions
        .is_empty());
    f.ok(execute(ExecutionKind::Partial, 0, &[leg(1, 100 * UNIT)]));
    f.reject(
        execute(ExecutionKind::Partial, 1, &[leg(1, 25 * UNIT + 1)]),
        Reject::CapExceeded as u32,
    );
    f.ok(execute(ExecutionKind::Partial, 1, &[leg(1, 25 * UNIT)]));
    assert_eq!(f.state().accounting.spent[1], p.caps[1]);
    assert_eq!(f.amount(vault(1)), 175 * UNIT);
    f.vm.sysvars_mut().clock.unix_timestamp = p.expires_at;
    assert!(f
        .reject(
            execute(ExecutionKind::Partial, 2, &[leg(2, UNIT)]),
            Reject::PolicyExpired as u32
        )
        .inner_instructions
        .is_empty());
}

#[test]
fn exact_floor_cap_and_surplus_boundaries_use_actual_token_amounts() {
    let l = leg(0, 100 * UNIT);
    let q = cash_quote(0, l.amount_in);
    let mut p = nonce_policy(PolicyMode::CompleteOnly);
    p.target = q - 5;
    p.surplus = 5;
    p.caps[0] = l.amount_in;
    p.floors[0] = Floor {
        num: q,
        den: l.amount_in,
    };
    let make = || execute(ExecutionKind::Complete, 0, &[l]);
    let mut f = Fixture::funded(p);
    f.ok(make());
    assert_eq!(f.state().accounting.raised, q);
    p.surplus = 4;
    let mut f = Fixture::funded(p);
    let rejected = f.reject(make(), Reject::SurplusExceeded as u32);
    assert_eq!(invocations(&rejected, DEX), 1);
    assert!(receipt(&f.logs()).is_none());
    p.surplus = 5;
    p.floors[0].num += 1;
    let mut f = Fixture::funded(p);
    let rejected = f.reject(make(), Reject::FloorNotMet as u32);
    assert_eq!(invocations(&rejected, DEX), 1);
    assert_eq!(f.amount(payout()), 0);
}
