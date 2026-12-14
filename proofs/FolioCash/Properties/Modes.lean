import FolioCash.Properties.Leg

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

structure Finalized (p : Policy) (w : WorkingState) (s : Accounting) : Prop where
  nonempty : 0 < w.executed_count.val
  sameRaised : s.raised = w.accounting.raised
  sameSpent : s.spent = w.accounting.spent
  nextSequence : s.sequence.val = w.accounting.sequence.val + 1
  bounded : Bounded p s
  completed : s.lifecycle = .Completed ↔ p.target.val ≤ s.raised.val
  completeReaches : w.kind = .Complete → p.target.val ≤ s.raised.val
  partialProgress : s.raised.val < p.target.val →
    w.executed_count = w.declared_count ∧ w.kind = .Partial ∧ s.lifecycle = w.accounting.lifecycle

theorem successfulFinalization {p : Policy} {w : WorkingState} {s : Accounting}
    (h : transition.finalize p w = ok (.Ok s)) : Finalized p w s := by
  simp [transition.finalize, lift, kindTest] at h
  split at h
  case isTrue => simp at h
  rename_i nz
  have nonempty : 0 < w.executed_count.val := by
    simp [UScalar.eq_equiv] at nz
    omega
  cases hs : U64.checked_add w.accounting.sequence 1#u64 with
  | none =>
    simp only [hs] at h
    repeat' first | (solve | simp at h) | split at h
  | some seq =>
    have inc : seq.val = w.accounting.sequence.val + 1 := by
      simpa using (checkedAddExact hs).1
    simp only [hs] at h
    split at h
    · rename_i short
      split at h
      case isFalse => simp at h
      rename_i full
      split at h
      case isTrue => simp at h
      rename_i partialKind
      obtain ⟨r, hv, h⟩ := bindSuccess h
      cases r
      case Err => simp [core.result.Result.Insts.CoreOpsTry.branch,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
      rename_i u
      cases u
      simp [core.result.Result.Insts.CoreOpsTry.branch] at h
      subst s
      obtain ⟨bounded, completed⟩ := accountingBounds hv
      refine ⟨nonempty, rfl, rfl, inc, bounded, completed, ?_, ?_⟩
      · exact fun hc => (partialKind hc).elim
      · intro _
        refine ⟨(UScalar.eq_equiv _ _).mpr full, ?_, rfl⟩
        cases e : w.kind <;> simp [e] at partialKind ⊢
    · rename_i hit
      obtain ⟨r, hv, h⟩ := bindSuccess h
      cases r
      case Err => simp [core.result.Result.Insts.CoreOpsTry.branch,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
      rename_i u
      cases u
      simp [core.result.Result.Insts.CoreOpsTry.branch] at h
      subst s
      obtain ⟨bounded, completed⟩ := accountingBounds hv
      exact ⟨nonempty, rfl, rfl, inc, bounded, completed,
        fun _ => le_of_not_gt hit, fun short => (hit short).elim⟩

/-- When all declared legs ran, Complete still rejects even a one-unit shortfall. -/
theorem completeShortfall (p : Policy) (w : WorkingState)
    (ran : w.executed_count ≠ 0#u8) (all : w.executed_count = w.declared_count)
    (kind : w.kind = .Complete) (short : w.accounting.raised.val < p.target.val) :
    transition.finalize p w = ok (.Err .CompleteTargetNotMet) := by
  simp [transition.finalize, ran, kindTest, kind, short, ← all]

theorem rejectIncomplete (p : Policy) (w : WorkingState)
    (ran : w.executed_count ≠ 0#u8) (missing : w.executed_count ≠ w.declared_count)
    (short : w.accounting.raised.val < p.target.val) :
    transition.finalize p w = ok (.Err .IncompleteBatch) := by
  simp [UScalar.eq_equiv] at missing
  simp [transition.finalize, ran, missing, short]

theorem sequenceOverflow (p : Policy) (w : WorkingState)
    (exhausted : w.accounting.sequence.val = 18446744073709551615) :
    ∀ s, transition.finalize p w ≠ ok (.Ok s) := by
  intro s success
  have := (successfulFinalization success).nextSequence
  have := U64.le_max s.sequence
  omega

end FolioCash
