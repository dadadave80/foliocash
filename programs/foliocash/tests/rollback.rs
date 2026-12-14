mod common;
use common::*;
use mandate_core::{ExecutionKind, PolicyMode, Reject};

#[test]
fn correctly_authorized_partial_against_complete_only_fails_before_any_cpi() {
    let mut f = Fixture::funded(nonce_policy(PolicyMode::CompleteOnly));
    let ix = execute(ExecutionKind::Partial, 0, &[leg(0, 100 * UNIT)]);
    assert_eq!(ix.accounts[0].pubkey, PLANNER);
    assert!(ix.accounts[0].is_signer);
    let result = f.reject(ix, Reject::PartialNotAllowed as u32);
    assert!(result.inner_instructions.is_empty());
    assert!(receipt(&f.logs()).is_none());
}

#[test]
fn final_complete_shortfall_occurs_after_swaps_and_keeps_committed_patient_receipts() {
    let mut f = Fixture::funded(nonce_policy(PolicyMode::Patient));
    f.ok(execute(ExecutionKind::Partial, 0, &[leg(0, 150 * UNIT)]));
    let before = f.accounts.clone();
    let result = f.reject(
        execute(
            ExecutionKind::Complete,
            1,
            &[leg(1, 10 * UNIT), leg(2, 20 * UNIT)],
        ),
        Reject::CompleteTargetNotMet as u32,
    );
    assert_eq!(invocations(&result, DEX), 2);
    assert_eq!(invocations(&result, TOKEN), 4);
    assert_eq!(
        f.logs()
            .iter()
            .filter(|l| **l == format!("Program {DEX} success"))
            .count(),
        2
    );
    assert_eq!(before, f.accounts);
    assert!(receipt(&f.logs()).is_none());
    assert_eq!(f.state().accounting.sequence, 1);
    assert_eq!(f.state().accounting.raised, cash_quote(0, 150 * UNIT));
}

#[test]
fn second_dex_error_propagates_without_publishing_the_first_swap() {
    let mut f = Fixture::funded(nonce_policy(PolicyMode::Patient));
    let before = f.accounts.clone();
    let mut late = leg(2, 20 * UNIT);
    late.min_out = u64::MAX;
    // 6005 here belongs to Raydium ExceededSlippage. It must not be
    // interpreted as the same numeric code in the FolioCash error domain.
    let result = f.reject(
        execute(ExecutionKind::Partial, 0, &[leg(0, 10 * UNIT), late]),
        6005,
    );
    assert_eq!(invocations(&result, DEX), 2);
    assert_eq!(invocations(&result, TOKEN), 2);
    let logs = f.logs();
    let first = logs
        .iter()
        .position(|l| *l == format!("Program {DEX} success"))
        .unwrap();
    let failed = logs
        .iter()
        .position(|l| l.starts_with(&format!("Program {DEX} failed")))
        .unwrap();
    assert!(first < failed);
    assert!(receipt(&logs).is_none());
    assert_eq!(before, f.accounts);
}

#[test]
fn setup_funding_errors_do_not_commit_earlier_creation_cpis() {
    let mut f = Fixture::initialized();
    let mandate_rent = f.vm.rent().minimum_balance(388);
    let ata_rent = f.vm.rent().minimum_balance(165);
    f.at(OWNER).lamports = mandate_rent + ata_rent * 2;
    let before = f.accounts.clone();
    let result = f.run(create(nonce_policy(PolicyMode::Patient)));
    assert!(result.program_result.is_err());
    assert!(invocations(&result, ATA) >= 3);
    assert!(f
        .logs()
        .iter()
        .any(|l| l.starts_with(&format!("Program {ATA} failed"))));
    assert_eq!(before, f.accounts);
}

#[test]
fn invalid_transfer_effect_rolls_back_prior_vault_funding() {
    // This inconsistent synthetic ATA exceeds total mint supply. The pinned
    // Token binary returns success, so the program's own delta check must fail.
    let mut f = Fixture::initialized();
    f.accounts
        .insert(vault(2), token(SOURCES[2], mandate(), u64::MAX));
    let before = f.accounts.clone();
    let result = f.reject(
        create(nonce_policy(PolicyMode::Patient)),
        mandate_wire::Error::InvalidTokenAccount as u32,
    );
    let keys = result.message.as_ref().unwrap().account_keys();
    assert_eq!(
        result
            .inner_instructions
            .iter()
            .filter(|ix| keys[ix.instruction.program_id_index as usize] == TOKEN
                && ix.instruction.data.first() == Some(&12))
            .count(),
        3
    );
    assert_eq!(before, f.accounts);
}

#[test]
fn recovery_propagates_token_transfer_and_close_compute_failures() {
    // Measure a successful operation, then limit the runtime to interrupt the
    // last Token CPI. Assert the failure site so a pre-CPI error cannot pass.
    let cancelled = || {
        let mut f = Fixture::funded(nonce_policy(PolicyMode::Patient));
        f.ok(cancel());
        f
    };
    for close in [false, true] {
        let mut control = cancelled();
        control.ok(recover(0, close));
        let start_budget = control
            .logs()
            .iter()
            .rev()
            .find_map(|line| {
                let cost = line.strip_prefix(&format!("Program {TOKEN} consumed "))?;
                let (_, available) = cost.split_once(" of ")?;
                available.split_whitespace().next()?.parse::<u64>().ok()
            })
            .expect("missing Token runtime metering");
        let mut f = cancelled();
        let before = f.accounts.clone();
        f.vm.set_compute_unit_limit(1_400_001_u64.checked_sub(start_budget).unwrap());
        let result = f.run(recover(0, close));
        let logs = f.logs();
        assert!(result.program_result.is_err(), "{logs:?}");
        assert_eq!(
            invocations(&result, TOKEN),
            if close { 2 } else { 1 },
            "{logs:?}"
        );
        let last = &result.inner_instructions.last().unwrap().instruction;
        assert_eq!(last.data[0], if close { 9 } else { 12 });
        assert!(
            logs.iter()
                .any(|s| s.starts_with(&format!("Program {TOKEN} failed"))),
            "{logs:?}"
        );
        assert_eq!(before, f.accounts);
    }
}
