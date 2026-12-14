mod common;
use common::*;
use mandate_core::{ExecutionKind, Lifecycle, PolicyMode};

#[test]
fn full_compositions_have_a_single_finalization_and_bounded_compute() {
    for amounts in [&[100][..], &[400, 360], &[300, 300, 160]] {
        let mut policy = nonce_policy(PolicyMode::CompleteOnly);
        let legs: Vec<_> = amounts
            .iter()
            .enumerate()
            .map(|(i, &n)| leg(i as u8, n * UNIT))
            .collect();
        policy.target = legs
            .iter()
            .map(|l| cash_quote(l.source_index as usize, l.amount_in))
            .sum();
        policy.surplus = 0;
        let mut f = Fixture::new();
        let registry = f.ok(init());
        let setup = f.ok(create(policy));
        let ix = execute(ExecutionKind::Complete, 0, &legs);
        assert_eq!(ix.accounts.len(), 8 + 7 * legs.len());
        assert_eq!(ix.data.len(), 20 + 17 * legs.len());
        let result = f.ok(ix);
        assert_eq!(f.state().accounting.sequence, 1);
        assert_eq!(f.state().accounting.lifecycle, Lifecycle::Completed);
        assert_eq!(f.state().accounting.raised, policy.target);
        assert_eq!(invocations(&result, DEX), legs.len());
        assert_eq!(receipt(&f.logs()).unwrap().len(), 58 + 17 * legs.len());
        println!(
            "SVM CU: registry={} setup={} legs={} execute={} actual_cash={}",
            registry.compute_units_consumed,
            setup.compute_units_consumed,
            legs.len(),
            result.compute_units_consumed,
            policy.target
        );
        for r in [registry, setup, result] {
            assert!(r.compute_units_consumed < 1_400_000);
        }
    }
}
