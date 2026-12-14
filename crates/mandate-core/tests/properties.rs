use mandate_core::*;
fn draw(seed: &mut u64) -> u64 {
    *seed ^= *seed << 13;
    *seed ^= *seed >> 7;
    *seed ^= *seed << 17;
    *seed
}
#[test]
fn rational_ceil_and_multiplication_agree() {
    let mut seed = 0xa5c3_e7f1_2026_1214;
    for _ in 0..20_000 {
        let x = draw(&mut seed);
        let f = Floor {
            num: draw(&mut seed) | 1,
            den: draw(&mut seed) | 1,
        };
        let ceil = (x as u128 * f.num as u128).div_ceil(f.den as u128);
        if let Ok(c) = u64::try_from(ceil) {
            assert!(floor_met(f, x, c));
            if c > 0 {
                assert!(!floor_met(f, x, c - 1));
            }
        } else {
            assert!(!floor_met(f, x, u64::MAX))
        }
    }
}
#[test]
fn cumulative_traces_preserve_bounds_and_match_independent_sums() {
    let mut seed = 0xd42b_0110_2026_1214;
    let mut completed = 0;
    let mut committed = 0;
    let mut rejected = 0;
    let now = ClockInput {
        unix_timestamp: -5,
        slot: u64::MAX,
    };
    for _ in 0..1500 {
        let p = Policy {
            target: 50 + draw(&mut seed) % 600,
            surplus: draw(&mut seed) % 50,
            expires_at: -4,
            mode: PolicyMode::Patient,
            caps: [300, 250, 200],
            floors: [Floor { num: 3, den: 4 }; 3],
        };
        let mut s = Accounting {
            raised: 0,
            spent: [0; 3],
            sequence: 0,
            lifecycle: Lifecycle::Active,
        };
        let mut totals = [0u128; 3];
        let mut receipts = 0u128;
        for _ in 0..80 {
            let count = 1 + (draw(&mut seed) % 3) as u8;
            let h = AttemptHeader {
                expected_sequence: s.sequence,
                valid_until_slot: u64::MAX,
                kind: if draw(&mut seed).is_multiple_of(5) {
                    ExecutionKind::Complete
                } else {
                    ExecutionKind::Partial
                },
                leg_count: count,
            };
            let mut next = begin(&p, &s, h, now);
            let mut debits = totals;
            let mut raised = receipts;
            let start = (draw(&mut seed) % 3) as u8;
            let mut ok = true;
            for j in 0..count {
                if raised >= p.target as u128 {
                    break;
                }
                let i = (start + j) % 3;
                let x = 1 + draw(&mut seed) % 45;
                let q = draw(&mut seed) % 65;
                debits[i as usize] += x as u128;
                raised += q as u128;
                ok = q > 0
                    && q * 4 >= x * 3
                    && debits[i as usize] <= p.caps[i as usize] as u128
                    && raised <= (p.target + p.surplus) as u128;
                next = next.and_then(|w| {
                    apply_leg(
                        &p,
                        w,
                        AuthorizedLeg {
                            source_index: i,
                            amount_in: x,
                            min_out: 0,
                        },
                        ObservedLeg {
                            source_index: i,
                            debit: x,
                            credit: q,
                        },
                    )
                });
                assert_eq!(next.is_ok(), ok, "seed {seed}");
                if !ok {
                    break;
                }
            }
            let result = next.and_then(|w| finalize(&p, w));
            assert_eq!(
                result.is_ok(),
                ok && (h.kind == ExecutionKind::Partial || raised >= p.target as u128),
                "seed {seed}"
            );
            if let Ok(new) = result {
                assert!(new.raised > s.raised);
                assert_eq!(new.sequence, s.sequence + 1);
                assert_eq!(new.spent.map(u128::from), debits);
                assert_eq!(new.raised as u128, raised);
                assert!(validate_accounting(&p, &new).is_ok());
                receipts = raised;
                totals = debits;
                s = new;
                committed += 1;
                if s.lifecycle == Lifecycle::Completed {
                    assert_eq!(begin(&p, &s, h, now), Err(Reject::Inactive));
                    completed += 1;
                    break;
                } else {
                    assert_eq!(begin(&p, &s, h, now), Err(Reject::StaleSequence));
                }
            } else {
                rejected += 1
            }
        }
        if s.lifecycle == Lifecycle::Active {
            let cancelled = cancel(&s).unwrap();
            assert_eq!(cancelled.raised, s.raised);
            assert_eq!(cancel(&cancelled), Err(Reject::Inactive));
        }
    }
    assert!(completed > 500 && committed > 4000 && rejected > 4000);
}
