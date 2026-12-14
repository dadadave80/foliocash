use mandate_core::{Reject::*, *};
const P: Policy = Policy {
    target: 100,
    surplus: 5,
    expires_at: 11,
    mode: PolicyMode::Patient,
    caps: [150, 90, 0],
    floors: [
        Floor { num: 2, den: 3 },
        Floor { num: 1, den: 1 },
        Floor { num: 0, den: 1 },
    ],
};
const S: Accounting = Accounting {
    raised: 0,
    spent: [0; 3],
    sequence: 0,
    lifecycle: Lifecycle::Active,
};
const NOW: ClockInput = ClockInput {
    unix_timestamp: 10,
    slot: 900,
};
const H: AttemptHeader = AttemptHeader {
    kind: ExecutionKind::Partial,
    leg_count: 1,
    valid_until_slot: 900,
    expected_sequence: 0,
};
fn open(p: &Policy, s: &Accounting, h: AttemptHeader) -> WorkingState {
    begin(p, s, h, NOW).unwrap()
}
fn leg(p: &Policy, w: WorkingState, i: u8, x: u64, q: u64) -> Result<WorkingState, Reject> {
    apply_leg(
        p,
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
}
fn one(x: u64, q: u64) -> Result<WorkingState, Reject> {
    leg(&P, open(&P, &S, H), 0, x, q)
}
#[test]
fn arithmetic_boundaries() {
    assert!(floor_met(P.floors[0], 3, 2));
    assert!(!floor_met(P.floors[0], 2, 1));
    assert!(floor_met(
        Floor {
            num: u64::MAX,
            den: u64::MAX
        },
        u64::MAX,
        u64::MAX
    ));
    assert!(!floor_met(
        Floor {
            num: u64::MAX,
            den: u64::MAX
        },
        u64::MAX,
        u64::MAX - 1
    ));
    assert!(!floor_met(Floor { num: 0, den: 0 }, 0, 1));
    assert_eq!(one(3, 2).unwrap().accounting().raised, 2);
    assert_eq!(one(2, 1), Err(FloorNotMet));
    assert_eq!(one(151, 105), Err(CapExceeded));
    assert_eq!(one(150, 99), Err(FloorNotMet));
    assert_eq!(one(150, 105).unwrap().accounting().spent, [150, 0, 0]);
    assert_eq!(one(150, 106), Err(SurplusExceeded));
}
#[test]
fn policy_and_accounting_rejections() {
    for (p, e) in [
        (Policy { target: 0, ..P }, ZeroTarget),
        (
            Policy {
                target: u64::MAX,
                surplus: 1,
                ..P
            },
            TargetSurplusOverflow,
        ),
        (Policy { caps: [0; 3], ..P }, NoPermittedInventory),
        (
            Policy {
                expires_at: 10,
                ..P
            },
            PolicyExpired,
        ),
        (
            Policy {
                caps: [1, 0, 0],
                ..P
            },
            NoncanonicalProtectedFloor,
        ),
        (
            Policy {
                caps: [1, 1, 1],
                ..P
            },
            InvalidEligibleFloor,
        ),
    ] {
        assert_eq!(validate_policy(&p, NOW), Err(e));
        assert_eq!(begin(&p, &S, H, NOW), Err(e));
    }
    let mut p = P;
    p.floors[0].den = 0;
    assert_eq!(validate_policy(&p, NOW), Err(InvalidFloorDenominator));
    let mut p = P;
    p.floors[2].den = 2;
    assert_eq!(validate_policy(&p, NOW), Err(NoncanonicalProtectedFloor));
    assert_eq!(
        begin(
            &P,
            &Accounting {
                spent: [0, 0, 1],
                ..S
            },
            H,
            NOW
        ),
        Err(InvalidAccounting)
    );
    assert_eq!(
        begin(&P, &Accounting { raised: 100, ..S }, H, NOW),
        Err(TargetAlreadyReached)
    );
    assert_eq!(
        validate_accounting(
            &P,
            &Accounting {
                raised: 99,
                lifecycle: Lifecycle::Completed,
                ..S
            }
        ),
        Err(InvalidAccounting)
    );
}
#[test]
fn time_and_replay_domains() {
    assert!(begin(&P, &S, H, NOW).is_ok());
    assert_eq!(
        begin(
            &P,
            &S,
            AttemptHeader {
                valid_until_slot: 899,
                ..H
            },
            NOW
        ),
        Err(AttemptExpired)
    );
    for n in [0, 4, 255] {
        assert_eq!(
            begin(&P, &S, AttemptHeader { leg_count: n, ..H }, NOW),
            Err(InvalidLegCount)
        )
    }
    let fresh = finalize(&P, one(3, 2).unwrap()).unwrap();
    assert_eq!(
        fresh,
        Accounting {
            raised: 2,
            spent: [3, 0, 0],
            sequence: 1,
            ..S
        }
    );
    assert_eq!(begin(&P, &fresh, H, NOW), Err(StaleSequence));
    let h = AttemptHeader {
        expected_sequence: 1,
        ..H
    };
    assert_eq!(leg(&P, open(&P, &fresh, h), 0, 148, 100), Err(CapExceeded));
    let done = finalize(&P, leg(&P, open(&P, &fresh, h), 0, 147, 98).unwrap()).unwrap();
    assert_eq!(done.raised, 100);
    assert_eq!(done.spent, [150, 0, 0]);
    assert_eq!(done.sequence, 2);
    assert_eq!(
        begin(
            &P,
            &done,
            AttemptHeader {
                expected_sequence: 2,
                ..h
            },
            NOW
        ),
        Err(Inactive)
    );
}
#[test]
fn independent_terminal_recovery() {
    assert!(!recovery_allowed(&P, &S, NOW));
    assert!(recovery_allowed(
        &P,
        &S,
        ClockInput {
            unix_timestamp: 11,
            ..NOW
        }
    ));
    let s = Accounting {
        raised: 2,
        spent: [3, 0, 0],
        sequence: u64::MAX,
        ..S
    };
    let cancelled = cancel(&s).unwrap();
    assert_eq!(
        cancelled,
        Accounting {
            lifecycle: Lifecycle::Cancelled,
            ..s
        }
    );
    assert_eq!(cancel(&cancelled), Err(Inactive));
    assert_eq!(begin(&P, &cancelled, H, NOW), Err(Inactive));
    assert!(recovery_allowed(&P, &cancelled, NOW));
    let complete = finalize(&P, one(150, 100).unwrap()).unwrap();
    assert!(recovery_allowed(&P, &complete, NOW));
    assert_eq!(cancel(&complete), Err(Inactive));
}
#[test]
fn exact_observed_effect_and_declared_prefix() {
    let a = AuthorizedLeg {
        source_index: 0,
        amount_in: 3,
        min_out: 3,
    };
    let o = ObservedLeg {
        source_index: 0,
        debit: 3,
        credit: 2,
    };
    for (o, e) in [
        (o, MinimumOutputNotMet),
        (ObservedLeg { debit: 4, ..o }, DebitMismatch),
        (ObservedLeg { debit: 0, ..o }, ZeroEffect),
        (ObservedLeg { credit: 0, ..o }, ZeroEffect),
        (
            ObservedLeg {
                source_index: 1,
                ..o
            },
            SourceIndexMismatch,
        ),
        (
            ObservedLeg {
                source_index: 3,
                ..o
            },
            InvalidSourceIndex,
        ),
    ] {
        assert_eq!(apply_leg(&P, open(&P, &S, H), a, o), Err(e));
    }
    for (i, e) in [(2, CapExceeded), (255, InvalidSourceIndex)] {
        assert_eq!(leg(&P, open(&P, &S, H), i, 1, 1), Err(e))
    }
    let h = AttemptHeader { leg_count: 2, ..H };
    assert_eq!(finalize(&P, open(&P, &S, h)), Err(NoLegsExecuted));
    let first = || leg(&P, open(&P, &S, h), 1, 3, 3).unwrap();
    assert_eq!(first().processed_source_mask(), 2);
    assert_eq!(finalize(&P, first()), Err(IncompleteBatch));
    assert_eq!(leg(&P, first(), 1, 4, 4), Err(DuplicateSource));
    assert_eq!(leg(&P, one(3, 2).unwrap(), 1, 1, 1), Err(TooManyLegs));
    let hit = || leg(&P, open(&P, &S, h), 0, 150, 100).unwrap();
    assert!(!may_execute_next(&P, &hit()));
    assert_eq!(leg(&P, hit(), 1, 1, 1), Err(TargetAlreadyReached));
    assert_eq!(finalize(&P, hit()).unwrap().lifecycle, Lifecycle::Completed);
}
#[test]
fn complete_only_rejects_before_effects_and_shortfall_rejects_after() {
    let strictly = Policy {
        mode: PolicyMode::CompleteOnly,
        ..P
    };
    assert_eq!(begin(&strictly, &S, H, NOW), Err(PartialNotAllowed));
    for p in [strictly, P] {
        let h = AttemptHeader {
            kind: ExecutionKind::Complete,
            leg_count: 2,
            ..H
        };
        let first = || leg(&p, open(&p, &S, h), 0, 90, 60).unwrap();
        assert!(may_execute_next(&p, &first()));
        assert_eq!(
            finalize(&p, leg(&p, first(), 1, 39, 39).unwrap()),
            Err(CompleteTargetNotMet)
        );
        assert_eq!(
            finalize(&p, leg(&p, first(), 1, 40, 40).unwrap()).unwrap(),
            Accounting {
                raised: 100,
                spent: [90, 40, 0],
                sequence: 1,
                lifecycle: Lifecycle::Completed
            }
        );
    }
    let paid = finalize(&P, one(60, 40).unwrap()).unwrap();
    let w = open(
        &P,
        &paid,
        AttemptHeader {
            kind: ExecutionKind::Complete,
            expected_sequence: 1,
            ..H
        },
    );
    assert_eq!(
        finalize(&P, leg(&P, w, 1, 59, 59).unwrap()),
        Err(CompleteTargetNotMet)
    );
    assert_eq!(paid.raised, 40);
    assert_eq!(paid.sequence, 1);
}
#[test]
fn checked_every_addition() {
    let p = Policy {
        target: u64::MAX,
        surplus: 0,
        caps: [u64::MAX, 1, 0],
        ..P
    };
    let s = Accounting {
        spent: [u64::MAX, 0, 0],
        ..S
    };
    assert_eq!(leg(&p, open(&p, &s, H), 0, 1, 1), Err(SpentOverflow));
    let s = Accounting {
        raised: u64::MAX - 1,
        ..S
    };
    assert_eq!(leg(&p, open(&p, &s, H), 0, 1, 2), Err(RaisedOverflow));
    let w = leg(&p, open(&p, &s, H), 0, 1, 1).unwrap();
    assert_eq!(finalize(&p, w).unwrap().raised, u64::MAX);
    let s = Accounting {
        sequence: u64::MAX,
        ..S
    };
    let w = open(
        &p,
        &s,
        AttemptHeader {
            expected_sequence: u64::MAX,
            ..H
        },
    );
    assert_eq!(
        finalize(&p, leg(&p, w, 0, 1, 1).unwrap()),
        Err(SequenceOverflow)
    );
}
