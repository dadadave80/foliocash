use mandate_core::{Accounting, Floor, Lifecycle, PolicyMode, Reject};
use mandate_wire::Error;
mod common;
use common::*;

#[test]
fn funded_vault_and_immutable_state() {
    let mut f = Fixture::new();
    let registry_result = f.ok(init());
    let r = mandate_wire::decode_registry(&f.accounts[&registry()].data).unwrap();
    assert_eq!(r.payload, &payload());
    let policy = nonce_policy(PolicyMode::Patient);
    let created = f.ok(create(policy));
    println!(
        "Registry {} CU, create {} CU",
        registry_result.compute_units_consumed, created.compute_units_consumed
    );
    assert_eq!(invocations(&created, ATA), 4);
    for (i, cap) in policy.caps.iter().enumerate() {
        assert_eq!(f.amount(vault(i)), *cap);
        assert_eq!(f.amount(owner_ata(i)), 0);
    }
    let m = f.state();
    assert_eq!(m.policy, policy);
    assert_eq!(m.recipient_ata, payout().to_bytes());
    assert_eq!(
        m.accounting,
        Accounting {
            spent: [0; 3],
            sequence: 0,
            lifecycle: Lifecycle::Active,
            raised: 0
        }
    );
    f.reject(init(), Error::RegistryAlreadyInitialized as u32);
    f.reject(create(policy), Error::MandateAlreadyInitialized as u32);
    f.ok(cancel());
    f.reject(cancel(), Reject::Inactive as u32);
    f.reject(create(policy), Error::MandateAlreadyInitialized as u32);
}

#[test]
fn prefunded_records_and_vault_donations_never_expand_caps() {
    let mut f = Fixture::new();
    f.accounts.insert(registry(), sol(1_000_000));
    f.accounts.insert(mandate(), sol(8_000_000));
    f.accounts
        .insert(vault(0), token(SOURCES[0], mandate(), 76));
    f.accounts
        .insert(payout(), token(CASH, RECIPIENT, 99 * UNIT));
    f.ok(init());
    let mut policy = nonce_policy(PolicyMode::Patient);
    policy.caps[0] = 123 * UNIT;
    policy.caps[2] = 0;
    policy.floors[2] = Floor { num: 0, den: 1 };
    f.accounts.insert(owner_ata(2), Default::default());
    f.ok(create(policy));
    assert_eq!(f.accounts[&mandate()].lamports, 8_000_000);
    assert_eq!(f.amount(vault(0)), 123 * UNIT + 76);
    assert_eq!(f.amount(owner_ata(0)), 377 * UNIT);
    assert_eq!(f.amount(payout()), 99 * UNIT);
    assert_eq!(f.state().accounting.raised, 0);
    assert_eq!(f.state().policy.caps[0], 123 * UNIT);
    assert_eq!(f.accounts[&vault(2)].lamports, 0);
    assert_eq!(f.accounts[&owner_ata(2)].lamports, 0);
    f.reject(
        execute(
            mandate_core::ExecutionKind::Partial,
            0,
            &[leg(0, 123 * UNIT + 1)],
        ),
        Reject::CapExceeded as u32,
    );
    f.reject(
        execute(mandate_core::ExecutionKind::Partial, 0, &[leg(2, 1)]),
        Reject::CapExceeded as u32,
    );
}

#[test]
fn equal_owner_planner_and_recipient_roles_are_valid() {
    let mut f = Fixture::initialized();
    let mut ix = create(nonce_policy(PolicyMode::CompleteOnly));
    ix.accounts[1] = ro(OWNER);
    ix.accounts[2] = ro(OWNER);
    ix.accounts[6] = rw(ata(OWNER, CASH));
    f.accounts.insert(ata(OWNER, CASH), Default::default());
    f.ok(ix);
    assert_eq!(f.state().recipient, OWNER.to_bytes());
    assert_eq!(f.state().planner, OWNER.to_bytes());
}

#[test]
fn invalid_creation_rejects_without_changes() {
    let mut f = Fixture::initialized();
    let mut p = nonce_policy(PolicyMode::Patient);
    p.expires_at = NOW;
    assert!(f
        .reject(create(p), Reject::PolicyExpired as u32)
        .inner_instructions
        .is_empty());
    p.expires_at += 1;
    p.caps[1] += 1;
    assert!(f
        .reject(create(p), Error::InsufficientInventory as u32)
        .inner_instructions
        .is_empty());
    p.caps[1] -= 1;
    let mut malformed = create(p);
    malformed.data.push(0);
    f.reject(malformed, Error::InvalidInstructionLength as u32);
    let mut wrong_version = create(p);
    wrong_version.data[1] = 2;
    f.reject(wrong_version, Error::UnsupportedSchemaVersion as u32);
    let mut extra_account = create(p);
    extra_account.accounts.push(ro(OWNER));
    f.reject(extra_account, Error::InvalidAccountCount as u32);
    assert_eq!(f.accounts[&mandate()].lamports, 0);
}
