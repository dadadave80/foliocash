import FolioCash.Properties.Characterization

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

namespace Examples

/-- The boundary basket from crates/mandate-core/tests/transitions.rs.
All quantities here are integer test inputs, independent of chain data. -/
def policy (mode : PolicyMode) : Policy :=
  ⟨100#u64, 5#u64, 11#i64, mode, Std.Array.make 3#usize [150#u64, 90#u64, 0#u64],
    Std.Array.make 3#usize [⟨2#u64, 3#u64⟩, ⟨1#u64, 1#u64⟩, ⟨0#u64, 1#u64⟩]⟩

def account (x y raised seq : U64) (life : Lifecycle) : Accounting :=
  ⟨raised, Std.Array.make 3#usize [x, y, 0#u64], seq, life⟩

def empty := account 0#u64 0#u64 0#u64 0#u64 .Active
def now : ClockInput := ⟨10#i64, 900#u64⟩
def one : AttemptHeader := ⟨0#u64, 900#u64, .Partial, 1#u8⟩
def two : AttemptHeader := ⟨0#u64, 900#u64, .Complete, 2#u8⟩

def initial (a : AttemptHeader) : WorkingState :=
  ⟨empty, a.kind, a.leg_count, 0#u8, 0#u8⟩

def afterFirst (a : AttemptHeader) (x raised : U64) : WorkingState :=
  ⟨account x 0#u64 raised 0#u64 .Active, a.kind, a.leg_count, 1#u8, 1#u8⟩

def leg (i : U8) (x q : U64) : Leg :=
  (⟨i, x, 0#u64⟩, ⟨i, x, q⟩)

private theorem allSlots (q : Fin 3 → Prop) : (∀ x, q x) ↔ q 0 ∧ q 1 ∧ q 2 := by
  constructor
  · exact fun h => ⟨h 0, h 1, h 2⟩
  · rintro ⟨h0, h1, h2⟩ x
    have : x = 0 ∨ x = 1 ∨ x = 2 := by omega
    rcases this with rfl | rfl | rfl <;> assumption

private theorem legal (mode : PolicyMode) : LegalTerms (policy mode) := by
  refine ⟨?_, ?_, ⟨0, ?_⟩, ?_⟩ <;> simp [policy, asset, allSlots, LegalSlot]

private theorem emptyBounded (mode : PolicyMode) : Bounded (policy mode) empty := by
  constructor <;> simp [policy, empty, account, asset, allSlots]

private theorem patientBegin :
    transition.begin (policy .Patient) empty one now = ok (.Ok (initial one)) := by
  rw [startExact]
  refine ⟨⟨rfl, legal _, ?_, ?_, emptyBounded _, rfl, ?_, ?_, ?_, ?_⟩, rfl⟩
  all_goals simp [policy, empty, account, one, now]

private theorem firstTrade :
    apply_leg (policy .Patient) (initial one) ⟨0#u8, 3#u64, 0#u64⟩ ⟨0#u8, 3#u64, 2#u64⟩ =
      ok (.Ok (afterFirst one 3#u64 2#u64)) := by
  rw [legExact]
  refine ⟨0, ?_⟩
  constructor <;> simp [policy, initial, empty, account, one, afterFirst, asset, allSlots]

theorem patientTwoUnits :
    Committed (policy .Patient) empty one now [leg 0#u8 3#u64 2#u64]
      (account 3#u64 0#u64 2#u64 1#u64 .Active) := by
  refine ⟨initial one, afterFirst one 3#u64 2#u64, patientBegin, ?_, ?_⟩
  · exact Applied.step Applied.empty firstTrade
  · rw [finalizeExact]
    constructor <;> try apply Bounded.mk
    all_goals simp [policy, account, one, afterFirst, asset, allSlots]

private theorem completeBegin :
    transition.begin (policy .CompleteOnly) empty two now = ok (.Ok (initial two)) := by
  rw [startExact]
  refine ⟨⟨rfl, legal _, ?_, ?_, emptyBounded _, rfl, ?_, ?_, ?_, ?_⟩, rfl⟩
  all_goals simp [policy, empty, account, two, now]

private theorem firstSixty :
    apply_leg (policy .CompleteOnly) (initial two) ⟨0#u8, 90#u64, 0#u64⟩ ⟨0#u8, 90#u64, 60#u64⟩ =
      ok (.Ok (afterFirst two 90#u64 60#u64)) := by
  rw [legExact]
  refine ⟨0, ?_⟩
  constructor <;> simp [policy, initial, empty, account, two, afterFirst, asset, allSlots]

def afterTwo (y raised : U64) : WorkingState :=
  ⟨account 90#u64 y raised 0#u64 .Active, .Complete, 2#u8, 3#u8, 2#u8⟩

private theorem secondForty :
    apply_leg (policy .CompleteOnly) (afterFirst two 90#u64 60#u64)
      ⟨1#u8, 40#u64, 0#u64⟩ ⟨1#u8, 40#u64, 40#u64⟩ = ok (.Ok (afterTwo 40#u64 100#u64)) := by
  rw [legExact]
  refine ⟨1, ?_⟩
  constructor <;> simp [policy, account, two, afterFirst, afterTwo, asset, allSlots]
  decide

theorem completeHundred :
    Committed (policy .CompleteOnly) empty two now
      [leg 0#u8 90#u64 60#u64, leg 1#u8 40#u64 40#u64]
      (account 90#u64 40#u64 100#u64 1#u64 .Completed) := by
  refine ⟨initial two, afterTwo 40#u64 100#u64, completeBegin, ?_, ?_⟩
  · exact Applied.step (Applied.step Applied.empty firstSixty) secondForty
  · rw [finalizeExact]
    constructor <;> try apply Bounded.mk
    all_goals simp [policy, account, afterTwo, asset, allSlots]

theorem completeOneShort :
    Applied (policy .CompleteOnly) (initial two)
      [leg 0#u8 90#u64 60#u64, leg 1#u8 39#u64 39#u64] (afterTwo 39#u64 99#u64) ∧
    transition.finalize (policy .CompleteOnly) (afterTwo 39#u64 99#u64) =
      ok (.Err .CompleteTargetNotMet) := by
  constructor
  · have second :
        apply_leg (policy .CompleteOnly) (afterFirst two 90#u64 60#u64)
          ⟨1#u8, 39#u64, 0#u64⟩ ⟨1#u8, 39#u64, 39#u64⟩ = ok (.Ok (afterTwo 39#u64 99#u64)) := by
      rw [legExact]
      refine ⟨1, ?_⟩
      constructor <;> simp [policy, account, two, afterFirst, afterTwo, asset, allSlots]
      decide
    exact Applied.step (Applied.step Applied.empty firstSixty) second
  · apply completeShortfall <;> simp [policy, afterTwo, account]

theorem earlyStopAtCeiling :
    Committed (policy .CompleteOnly) empty two now [leg 0#u8 150#u64 105#u64]
      (account 150#u64 0#u64 105#u64 1#u64 .Completed) ∧
    may_execute_next (policy .CompleteOnly) (afterFirst two 150#u64 105#u64) = ok false := by
  refine ⟨⟨initial two, afterFirst two 150#u64 105#u64, completeBegin, ?_, ?_⟩, ?_⟩
  · have atLimit :
        apply_leg (policy .CompleteOnly) (initial two) ⟨0#u8, 150#u64, 0#u64⟩
          ⟨0#u8, 150#u64, 105#u64⟩ = ok (.Ok (afterFirst two 150#u64 105#u64)) := by
      rw [legExact]
      refine ⟨0, ?_⟩
      constructor <;> simp [policy, initial, empty, account, two, afterFirst, asset, allSlots]
    exact Applied.step Applied.empty atLimit
  · rw [finalizeExact]
    constructor <;> try apply Bounded.mk
    all_goals simp [policy, account, two, afterFirst, asset, allSlots]
  · apply stopAtTarget
    simp [policy, account, afterFirst]

private theorem zeroAdd (x : U64) : U64.checked_add 0#u64 x = some x :=
  checkedAddSome (by simp)

private theorem shiftZero : (1#u8 <<< 0#u8 : Result U8) = ok 1#u8 := by
  obtain ⟨b, hb, hv⟩ := sourceBit 0#u8 (by simp)
  simp [hb, UScalar.eq_equiv, hv]

theorem boundaries :
    apply_leg (policy .Patient) (initial one) ⟨0#u8, 151#u64, 0#u64⟩
      ⟨0#u8, 151#u64, 105#u64⟩ = ok (.Err .CapExceeded) ∧
    apply_leg (policy .Patient) (initial one) ⟨0#u8, 150#u64, 0#u64⟩
      ⟨0#u8, 150#u64, 99#u64⟩ = ok (.Err .FloorNotMet) ∧
    apply_leg (policy .Patient) (initial one) ⟨0#u8, 150#u64, 0#u64⟩
      ⟨0#u8, 150#u64, 106#u64⟩ = ok (.Err .SurplusExceeded) := by
  have cast : UScalar.cast .Usize 0#u8 = 0#usize := by simp [UScalar.eq_equiv]
  have ceiling : U64.checked_add 100#u64 5#u64 = some 105#u64 := checkedAddSome (by simp)
  simp [apply_leg, lift, policy, initial, empty, account, one, shiftZero, cast, zeroAdd,
    Std.Array.index_usize, floorExact, arithmetic.ceiling, ceiling,
    core.result.Result.Insts.CoreOpsTry.branch]

theorem rejectionBoundaries :
    transition.begin (policy .Patient) empty { one with valid_until_slot := 899#u64 } now =
      ok (.Err .AttemptExpired) ∧
    transition.begin (policy .Patient) empty one { now with unix_timestamp := 11#i64 } =
      ok (.Err .PolicyExpired) ∧
    transition.begin (policy .CompleteOnly) empty one now = ok (.Err .PartialNotAllowed) ∧
    transition.begin (policy .Patient) (account 3#u64 0#u64 2#u64 1#u64 .Active) one now =
      ok (.Err .StaleSequence) := by
  have check (mode : PolicyMode) : validate_policy (policy mode) now = ok (.Ok ()) :=
    (validatePolicyExact _ _).2.mpr ⟨legal mode, by simp [policy, now]⟩
  have valid (mode : PolicyMode) : validate_accounting (policy mode) empty = ok (.Ok ()) :=
    (validateAccountingExact _ _).mpr ⟨emptyBounded _, by simp [policy, empty, account]⟩
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp only [transition.begin, check, valid]
    simp [inactiveTest, empty, account, one, policy, now, core.result.Result.Insts.CoreOpsTry.branch]
  · apply rejectExpired
    · rfl
    · exact (termsExact _).2.mpr (legal _)
    · simp [policy]
  · simp only [transition.begin, check, valid]
    simp [inactiveTest, empty, account, one, policy, now, policyTest, kindTest,
      core.result.Result.Insts.CoreOpsTry.branch]
  · apply rejectStale _ _ _ _ rfl (check _)
    · simp [policy, account]
    · apply (validateAccountingExact _ _).mpr
      constructor
      · constructor <;> simp [policy, account, allSlots, asset]
      · simp [account, policy]
    · simp [one, account]

theorem overflowAndCancellation :
    let exhausted := account 3#u64 0#u64 2#u64 18446744073709551615#u64 .Active
    let cancelled := { exhausted with lifecycle := Lifecycle.Cancelled }
    transition.finalize (policy .Patient) ⟨exhausted, .Partial, 1#u8, 1#u8, 1#u8⟩ =
      ok (.Err .SequenceOverflow) ∧
    transition.cancel exhausted = ok (.Ok cancelled) ∧
    transition.begin (policy .Patient) cancelled one now = ok (.Err .Inactive) ∧
    recovery_allowed (policy .Patient) cancelled now = ok true := by
  have overflow : U64.checked_add 18446744073709551615#u64 1#u64 = none :=
    checkedAddOverflow (by simp)
  dsimp only
  refine ⟨?_, ?_, ?_, ?_⟩
  · simp [transition.finalize, policy, account, kindTest, lift, overflow]
  · simp [cancelExact, account]
  · apply rejectTerminal
    simp
  · simp [recoveryGate]

theorem protectedAndInvalid :
    apply_leg (policy .Patient) (initial one) ⟨2#u8, 1#u64, 0#u64⟩ ⟨2#u8, 1#u64, 1#u64⟩ =
      ok (.Err .CapExceeded) ∧
    apply_leg (policy .Patient) (initial one) ⟨255#u8, 1#u64, 0#u64⟩ ⟨255#u8, 1#u64, 1#u64⟩ =
      ok (.Err .InvalidSourceIndex) := by
  obtain ⟨bit, hb, _⟩ := sourceBit 2#u8 (by simp)
  have cast : UScalar.cast .Usize 2#u8 = 2#usize := by simp [UScalar.eq_equiv]
  simp [apply_leg, lift, policy, initial, empty, account, one, hb, cast, zeroAdd,
    Std.Array.index_usize]

end Examples
end FolioCash
