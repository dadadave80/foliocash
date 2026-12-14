import FolioCash.Properties.Terms
import FolioCash.Properties.Trace

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

/-- Validation uses the legal fixed terms and an exclusive expiry. -/
theorem validatePolicyExact (p : Policy) (now : ClockInput) :
    Returns (validate_policy p now) ∧
    (validate_policy p now = ok (.Ok ()) ↔ LegalTerms p ∧ now.unix_timestamp < p.expires_at) := by
  obtain ⟨⟨r, hr⟩, valid⟩ := termsExact p
  rw [← valid]
  cases r <;> simp [Returns, hr, validate_policy, core.result.Result.Insts.CoreOpsTry.branch,
    core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]
  split <;> simp_all

theorem validateAccountingTotal (p : Policy) (s : Accounting) :
    Returns (validate_accounting p s) := by
  obtain ⟨⟨r, hr⟩, _⟩ := ceilingSafe p
  cases r <;> simp [Returns, hr, validate_accounting, completedTest,
    core.result.Result.Insts.CoreOpsTry.branch,
    core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual,
    fun (a : Std.Array U64 3#usize) => index3 a 0#usize 0 (by simp),
    fun (a : Std.Array U64 3#usize) => index3 a 1#usize 1 (by simp),
    fun (a : Std.Array U64 3#usize) => index3 a 2#usize 2 (by simp)]
  repeat' first | (solve | exact ⟨_, rfl⟩) | split

theorem validateAccountingExact (p : Policy) (s : Accounting) :
    validate_accounting p s = ok (.Ok ()) ↔
    Bounded p s ∧ (s.lifecycle = .Completed ↔ p.target.val ≤ s.raised.val) := by
  refine ⟨accountingBounds, ?_⟩
  rintro ⟨b, life⟩
  obtain ⟨v, hv⟩ := (ceilingSafe p).2.mpr b.fits
  have vh := (ceilingExact hv).1
  simp [validate_accounting, hv, vh, completedTest, life, not_lt_of_ge b.ceiling,
    core.result.Result.Insts.CoreOpsTry.branch,
    fun (a : Std.Array U64 3#usize) => index3 a 0#usize 0 (by simp),
    fun (a : Std.Array U64 3#usize) => index3 a 1#usize 1 (by simp),
    fun (a : Std.Array U64 3#usize) => index3 a 2#usize 2 (by simp),
    not_lt_of_ge (b.caps 0), not_lt_of_ge (b.caps 1), not_lt_of_ge (b.caps 2)]

theorem beginTotal (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput) :
    Returns (transition.begin p s a now) := by
  obtain ⟨r, hr⟩ := (validatePolicyExact p now).1
  obtain ⟨v, hv⟩ := validateAccountingTotal p s
  cases r <;> cases v <;>
    simp [Returns, transition.begin, inactiveTest, hr, hv, kindTest, policyTest,
      core.result.Result.Insts.CoreOpsTry.branch,
      core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]
  all_goals repeat' first | (solve | exact ⟨_, rfl⟩) | split

/-- An independently stated characterization of a valid attempt. -/
def Ready (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput) : Prop :=
  s.lifecycle = .Active ∧ LegalTerms p ∧ now.unix_timestamp < p.expires_at ∧
  s.raised.val < p.target.val ∧ Bounded p s ∧ a.expected_sequence = s.sequence ∧
  now.slot.val ≤ a.valid_until_slot.val ∧ 1 ≤ a.leg_count.val ∧ a.leg_count.val ≤ 3 ∧
  (p.mode = .CompleteOnly → a.kind = .Complete)

theorem beginExact (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput) :
    (∃ w, transition.begin p s a now = ok (.Ok w)) ↔ Ready p s a now := by
  constructor
  · rintro ⟨w, start⟩
    have b := beginGuards start
    exact ⟨b.active, ((validatePolicyExact p now).2.mp b.valid).1, b.current,
      (UScalar.lt_equiv _ _).mp b.short, (accountingBounds b.accounted).1, b.fresh,
      (UScalar.le_equiv _ _).mp b.onTime, b.count.1, b.count.2, b.allowed⟩
  · rintro ⟨active, terms, current, short, bounds, fresh, onTime, lower, upper, allowed⟩
    have valid := (validatePolicyExact p now).2.mpr ⟨terms, current⟩
    have accounted := (validateAccountingExact p s).mpr ⟨bounds, by simp [active, not_le_of_gt short]⟩
    have nz : a.leg_count ≠ 0#u8 := by
      simp [UScalar.eq_equiv]
      omega
    refine ⟨⟨s, a.kind, a.leg_count, 0#u8, 0#u8⟩, ?_⟩
    by_cases mode : p.mode = .CompleteOnly
    · simp [transition.begin, inactiveTest, active, valid, not_le_of_gt short, accounted, fresh,
        not_lt_of_ge onTime, nz, not_lt_of_ge upper, policyTest, mode, kindTest, allowed mode,
        core.result.Result.Insts.CoreOpsTry.branch]
    · simp [transition.begin, inactiveTest, active, valid, not_le_of_gt short, accounted, fresh,
        not_lt_of_ge onTime, nz, not_lt_of_ge upper, policyTest, mode,
        core.result.Result.Insts.CoreOpsTry.branch]

private theorem rejectedBranch {α : Type} {b : Prop} [Decidable b] {e : Reject}
    {m : Result (core.result.Result α Reject)}
    (cont : ¬b → Returns m) : Returns (if b then ok (.Err e) else m) := by
  split
  · exact ⟨_, rfl⟩
  · exact cont (by assumption)

private theorem requiredBranch {α : Type} {b : Prop} [Decidable b] {e : Reject}
    {m : Result (core.result.Result α Reject)}
    (cont : b → Returns m) : Returns (if b then m else ok (.Err e)) := by
  split
  · exact cont (by assumption)
  · exact ⟨_, rfl⟩

/-- All inputs lead to a Rust success or a typed rejection. This also
covers impossible working states, malformed indices and maximal counters. -/
theorem legTotal (p : Policy) (w : WorkingState) (a : AuthorizedLeg) (o : ObservedLeg) :
    Returns (apply_leg p w a o) := by
  simp [apply_leg, lift]
  apply rejectedBranch
  intro _
  apply rejectedBranch
  intro room
  apply rejectedBranch
  intro range
  apply rejectedBranch
  intro _
  apply requiredBranch
  intro _
  let i : Fin 3 := ⟨a.source_index.val, lt_of_not_ge range⟩
  let ix := UScalar.cast .Usize a.source_index
  have atIndex : ix.val = i.val := U8.cast_Usize_val_eq a.source_index
  obtain ⟨bit, shift, _⟩ := sourceBit a.source_index (lt_of_not_ge range)
  rw [shift, bind_ok]
  apply requiredBranch
  intro _
  apply rejectedBranch
  intro _
  apply rejectedBranch
  intro _
  apply requiredBranch
  intro _
  apply rejectedBranch
  intro _
  rw [index3 w.accounting.spent ix i atIndex, bind_ok]
  cases U64.checked_add (asset w.accounting.spent i) o.debit with
  | none => exact ⟨_, rfl⟩
  | some spent =>
    dsimp only
    rw [index3 p.caps ix i atIndex, bind_ok]
    apply rejectedBranch
    intro _
    rw [index3 p.floors ix i atIndex, bind_ok, floorExact, bind_ok]
    apply requiredBranch
    intro _
    cases U64.checked_add w.accounting.raised o.credit with
    | none => exact ⟨_, rfl⟩
    | some raised =>
      obtain ⟨r, hr⟩ := (ceilingSafe p).1
      cases r
      case Err =>
        simp [Returns, hr, core.result.Result.Insts.CoreOpsTry.branch,
          core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]
      simp only [hr, core.result.Result.Insts.CoreOpsTry.branch, bind_ok]
      apply rejectedBranch
      intro _
      have bound : w.executed_count.val + (1#u8).val ≤ U8.max := by
        have := U8.le_max w.declared_count
        simp [U8.max_eq]
        omega
      obtain ⟨next, hnext, _⟩ := resultOfSpec (U8.add_spec bound)
      rw [update3 w.accounting.spent ix i spent atIndex, bind_ok, hnext, bind_ok]
      exact ⟨_, rfl⟩

theorem finalizeTotal (p : Policy) (w : WorkingState) : Returns (transition.finalize p w) := by
  simp [transition.finalize, lift, kindTest]
  apply rejectedBranch
  intro _
  cases hs : U64.checked_add w.accounting.sequence 1#u64 with
  | none => unfold Returns; repeat' first | (solve | exact ⟨_, rfl⟩) | split
  | some seq =>
    obtain ⟨v, hv⟩ := validateAccountingTotal p { w.accounting with sequence := seq }
    obtain ⟨c, hc⟩ := validateAccountingTotal p
      { w.accounting with sequence := seq, lifecycle := .Completed }
    split
    · apply requiredBranch
      intro _
      apply rejectedBranch
      intro _
      cases v <;> simp [Returns, hv, core.result.Result.Insts.CoreOpsTry.branch,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]
    · cases c <;> simp [Returns, hc, core.result.Result.Insts.CoreOpsTry.branch,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]

end FolioCash
