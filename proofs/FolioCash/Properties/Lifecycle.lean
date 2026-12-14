import FolioCash.Properties.Floors

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

deriving instance DecidableEq for Lifecycle, PolicyMode, ExecutionKind

theorem inactiveTest (s : Lifecycle) :
    core.cmp.PartialEq.ne.trait_default Lifecycle.Insts.CoreCmpPartialEqLifecycle s .Active =
      ok (decide (s ≠ .Active)) := by
  cases s <;> simp [core.cmp.PartialEq.ne.trait_default, core.cmp.PartialEq.ne.default,
    Lifecycle.Insts.CoreCmpPartialEqLifecycle.eq, Lifecycle.read_discriminant]

theorem completedTest (s : Lifecycle) :
    Lifecycle.Insts.CoreCmpPartialEqLifecycle.eq s .Completed = ok (decide (s = .Completed)) := by
  cases s <;> simp [Lifecycle.Insts.CoreCmpPartialEqLifecycle.eq, Lifecycle.read_discriminant]

theorem kindTest (k l : ExecutionKind) :
    ExecutionKind.Insts.CoreCmpPartialEqExecutionKind.eq k l = ok (decide (k = l)) := by
  cases k <;> cases l <;> simp [ExecutionKind.Insts.CoreCmpPartialEqExecutionKind.eq,
    ExecutionKind.read_discriminant]

theorem policyTest (m : PolicyMode) :
    PolicyMode.Insts.CoreCmpPartialEqPolicyMode.eq m .CompleteOnly =
      ok (decide (m = .CompleteOnly)) := by
  cases m <;> simp [PolicyMode.Insts.CoreCmpPartialEqPolicyMode.eq, PolicyMode.read_discriminant]

theorem bindSuccess {α β : Type} {m : Result α} {f : α → Result β} {y : β}
    (h : Std.bind m f = ok y) : ∃ x, m = ok x ∧ f x = ok y := by
  cases m
  case ret x => exact ⟨x, rfl, by simpa using h⟩
  all_goals simp at h

/-- Successful policy validation must see the chain clock strictly before expiry. -/
theorem validPolicyClock {p : Policy} {now : ClockInput}
    (h : validate_policy p now = ok (.Ok ())) : now.unix_timestamp < p.expires_at := by
  unfold validate_policy at h
  obtain ⟨r, _, h⟩ := bindSuccess h
  cases r
  case Err => simp [core.result.Result.Insts.CoreOpsTry.branch,
    core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
  simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok] at h
  split at h
  · simp at h
  · exact lt_of_not_ge (by assumption)

structure Began (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (w : WorkingState) : Prop where
  active : s.lifecycle = .Active
  valid : validate_policy p now = ok (.Ok ())
  current : now.unix_timestamp < p.expires_at
  short : s.raised < p.target
  accounted : validate_accounting p s = ok (.Ok ())
  fresh : a.expected_sequence = s.sequence
  onTime : now.slot ≤ a.valid_until_slot
  count : 1 ≤ a.leg_count.val ∧ a.leg_count.val ≤ 3
  allowed : p.mode = .CompleteOnly → a.kind = .Complete
  start : w = ⟨s, a.kind, a.leg_count, 0#u8, 0#u8⟩

theorem beginGuards {p : Policy} {s : Accounting} {a : AttemptHeader} {now : ClockInput}
    {w : WorkingState} (h : transition.begin p s a now = ok (.Ok w)) : Began p s a now w := by
  simp [transition.begin, inactiveTest, kindTest, policyTest] at h
  split at h
  case isFalse => simp at h
  rename_i active
  obtain ⟨r, hv, h⟩ := bindSuccess h
  cases r
  case Err => simp [core.result.Result.Insts.CoreOpsTry.branch,
    core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
  rename_i u
  cases u
  simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok] at h
  split at h
  case isTrue => simp at h
  rename_i hs
  obtain ⟨r, ha, h⟩ := bindSuccess h
  cases r
  case Err => simp [core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
  rename_i u
  cases u
  simp only [bind_ok] at h
  split at h
  case isFalse => simp at h
  rename_i fresh
  split at h
  case isTrue => simp at h
  rename_i slot
  split at h
  case isTrue => simp at h
  rename_i nz
  split at h
  case isTrue => simp at h
  rename_i size
  refine ⟨active, hv, validPolicyClock hv, ?_, ha, ?_, ?_, ?_, ?_, ?_⟩
  · exact (UScalar.lt_equiv _ _).mpr (lt_of_not_ge hs)
  · exact (UScalar.eq_equiv _ _).mpr fresh
  · exact (UScalar.le_equiv _ _).mpr (le_of_not_gt slot)
  · simp [UScalar.eq_equiv] at nz
    omega
  · intro mode
    cases kind : a.kind <;> simp [mode,kind] at h ⊢
  · split at h
    · split at h
      · simp at h
      · simpa using (Eq.symm h)
    · simpa using (Eq.symm h)

theorem rejectTerminal (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (closed : s.lifecycle ≠ .Active) :
    transition.begin p s a now = ok (.Err .Inactive) := by
  simp [transition.begin, inactiveTest, closed]

/-- Every successful start rules out every listed violation, even when
several are present and rejection priority determines the exact error. -/
theorem rejectInvalidStart (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (invalid : s.lifecycle ≠ .Active ∨ now.unix_timestamp ≥ p.expires_at ∨
      s.raised ≥ p.target ∨ a.expected_sequence ≠ s.sequence ∨ now.slot > a.valid_until_slot ∨
      a.leg_count.val = 0 ∨ 3 < a.leg_count.val ∨
      (p.mode = .CompleteOnly ∧ a.kind = .Partial)) :
    ∀ w, transition.begin p s a now ≠ ok (.Ok w) := by
  intro w hw
  have b := beginGuards hw
  rcases invalid with h | h | h | h | h | h | h | ⟨mode, kind⟩
  · exact h b.active
  · exact not_lt_of_ge h b.current
  · exact not_lt_of_ge h b.short
  · exact h b.fresh
  · exact not_le_of_gt h b.onTime
  · have := b.count.1
    omega
  · exact not_le_of_gt h b.count.2
  · have := b.allowed mode
    simp [kind] at this

theorem rejectExpired (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (active : s.lifecycle = .Active) (terms : arithmetic.validate_terms p = ok (.Ok ()))
    (expired : now.unix_timestamp ≥ p.expires_at) :
    transition.begin p s a now = ok (.Err .PolicyExpired) := by
  simp only [transition.begin, inactiveTest, active, validate_policy, terms, expired,
    core.result.Result.Insts.CoreOpsTry.branch, bind_ok, ↓reduceIte]
  simp [core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual]

theorem rejectStale (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (active : s.lifecycle = .Active) (valid : validate_policy p now = ok (.Ok ()))
    (short : s.raised < p.target) (accounted : validate_accounting p s = ok (.Ok ()))
    (stale : a.expected_sequence ≠ s.sequence) :
    transition.begin p s a now = ok (.Err .StaleSequence) := by
  simp only [transition.begin, inactiveTest, active, valid, accounted,
    core.result.Result.Insts.CoreOpsTry.branch, bind_ok, not_le_of_gt short, ↓reduceIte]
  simp [UScalar.eq_equiv] at stale
  simp [stale]

/-- Cancellation preserves spent, raised and sequence and closes an active mandate. -/
theorem cancelExact (s : Accounting) :
    transition.cancel s =
      if s.lifecycle = .Active then ok (.Ok { s with lifecycle := .Cancelled })
      else ok (.Err .Inactive) := by
  simp [transition.cancel, inactiveTest]

theorem recoveryGate (p : Policy) (s : Accounting) (now : ClockInput) :
    recovery_allowed p s now =
      ok (decide (s.lifecycle ≠ .Active ∨ now.unix_timestamp ≥ p.expires_at)) := by
  by_cases active : s.lifecycle = .Active <;> simp [recovery_allowed, inactiveTest, active]

end FolioCash
