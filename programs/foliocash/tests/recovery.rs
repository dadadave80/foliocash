mod common;
use common::*;
use mandate_core::{ExecutionKind, Floor, Lifecycle, PolicyMode, Reject};
use mandate_wire::Error;

#[test]
fn owner_only_recovery_and_closure_with_donations_and_missing_destination() {
    let mut f = Fixture::funded(nonce_policy(PolicyMode::Patient));
    f.ok(execute(ExecutionKind::Partial, 0, &[leg(0, 100 * UNIT)]));
    f.reject(recover(0, true), Error::RecoveryNotAllowed as u32);
    let mut fake = cancel();
    fake.accounts[0].pubkey = PLANNER;
    f.reject(fake, Error::InvalidOwner as u32);
    let mut fake = cancel();
    fake.accounts[0].is_signer = false;
    f.reject(fake, Error::MissingRequiredSignature as u32);
    f.ok(cancel());
    f.reject(
        execute(ExecutionKind::Partial, 1, &[leg(0, UNIT)]),
        Reject::Inactive as u32,
    );
    let state = f.state();
    assert_eq!(state.accounting.lifecycle, Lifecycle::Cancelled);
    let mut fake = recover(0, true);
    fake.accounts[0].pubkey = PLANNER;
    f.reject(fake, Error::InvalidOwner as u32);
    let mut fake = recover(0, true);
    fake.accounts[5].pubkey = owner_ata(1);
    f.reject(fake, Error::InvalidPda as u32);
    let mut fake = recover(0, true);
    fake.data[3] = 2;
    f.reject(fake, Error::InvalidBoolean as u32);
    for k in [
        PLANNER,
        DEX,
        RECIPIENT,
        payout(),
        CASH,
        pool(0),
        config(),
        AUTH,
    ] {
        f.accounts.remove(&k);
    }
    f.accounts.insert(owner_ata(0), Default::default());
    f.set_amount(vault(0), 400 * UNIT + 18);
    let r = f.ok(recover(0, false));
    assert_eq!(invocations(&r, ATA), 1);
    assert_eq!(f.amount(owner_ata(0)), 400 * UNIT + 18);
    assert_eq!(f.amount(vault(0)), 0);
    let sum = f.accounts[&OWNER].lamports + f.accounts[&vault(0)].lamports;
    f.ok(recover(0, true));
    assert_eq!(f.accounts[&OWNER].lamports, sum);
    assert_eq!(f.accounts[&vault(0)].lamports, 0);
    f.reject(recover(0, true), Error::InvalidTokenAccount as u32);
    f.ok(recover(1, true));
    f.ok(recover(2, true));
    assert_eq!(f.state(), state);
    assert_eq!(f.accounts[&mandate()].owner, PROGRAM);
}

#[test]
fn expiry_and_protected_donation_recovery() {
    let mut policy = nonce_policy(PolicyMode::CompleteOnly);
    policy.caps[1] = 0;
    policy.floors[1] = Floor { num: 0, den: 1 };
    let mut f = Fixture::funded(policy);
    f.accounts
        .insert(vault(1), token(SOURCES[1], mandate(), 21));
    f.vm.sysvars_mut().clock.unix_timestamp = policy.expires_at;
    f.reject(
        execute(ExecutionKind::Complete, 0, &[leg(0, UNIT)]),
        Reject::PolicyExpired as u32,
    );
    let before = f.state();
    f.ok(recover(1, true));
    assert_eq!(f.amount(owner_ata(1)), 500 * UNIT + 21);
    f.ok(recover(0, true));
    assert_eq!(f.state(), before);
}

#[test]
fn sequence_exhaustion_does_not_prevent_owner_exit() {
    let mut f = Fixture::funded(nonce_policy(PolicyMode::Patient));
    put(&mut f.at(mandate()).data, 379, u64::MAX);
    f.reject(
        execute(ExecutionKind::Partial, u64::MAX, &[leg(0, UNIT)]),
        Reject::SequenceOverflow as u32,
    );
    f.ok(cancel());
    f.ok(recover(2, true));
    assert_eq!(f.state().accounting.sequence, u64::MAX);
    assert_eq!(f.amount(owner_ata(2)), 500 * UNIT);
}
