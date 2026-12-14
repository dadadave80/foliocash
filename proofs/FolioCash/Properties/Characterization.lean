import FolioCash.Properties.Total

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

theorem checkedAddSome {x y z : U64} (sum : z.val = x.val + y.val) :
    x.checked_add y = some z := by
  cases h : U64.checked_add x y with
  | none =>
    have bad := U64.checked_add_bv_spec x y
    rw [h] at bad
    have tooLarge : 18446744073709551615 < x.val + y.val := by simpa [U64.max_eq] using bad
    have := U64.le_max z
    omega
  | some v => exact congrArg some ((UScalar.eq_equiv _ _).mpr ((checkedAddExact h).1.trans sum.symm))

private theorem sameArray {xs ys : Std.Array U64 3#usize}
    (agree : ∀ i : Fin 3, asset xs i = asset ys i) : xs = ys := by
  apply (Std.Array.eq_iff _ _).mpr
  apply List.ext_getElem (by simp)
  intro i hx hy
  exact agree ⟨i, by simpa using hx⟩

theorem startExact (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (w : WorkingState) :
    transition.begin p s a now = ok (.Ok w) ↔
      Ready p s a now ∧ w = ⟨s, a.kind, a.leg_count, 0#u8, 0#u8⟩ := by
  constructor
  · intro h
    exact ⟨(beginExact p s a now).mp ⟨w, h⟩, (beginGuards h).start⟩
  · rintro ⟨ready, rfl⟩
    obtain ⟨_, h⟩ := (beginExact p s a now).mpr ready
    rw [h, (beginGuards h).start]

private theorem countNext (x y : U8) (n : y.val = x.val + 1) :
    (x + 1#u8 : Result U8) = ok y := by
  have hm : x.val + (1#u8).val ≤ U8.max := by
    have := U8.le_max y
    simp [U8.max_eq]
    omega
  obtain ⟨z, h, hz⟩ := resultOfSpec (U8.add_spec hm)
  simp [h, UScalar.eq_equiv, hz, n]

/-- Sufficiency as well as necessity. Every complete numerical state
satisfying the stated effect is returned by the translated function. -/
theorem legExact (p : Policy) (w : WorkingState) (a : AuthorizedLeg)
    (o : ObservedLeg) (w' : WorkingState) :
    apply_leg p w a o = ok (.Ok w') ↔ ∃ i, LegEffect p w a o w' i := by
  refine ⟨acceptedLeg, ?_⟩
  rintro ⟨i, e⟩
  let ix := UScalar.cast .Usize a.source_index
  have index : ix.val = i.val := (U8.cast_Usize_val_eq _).trans e.authorizedSource
  have range : a.source_index.val < 3 := e.authorizedSource.symm ▸ i.isLt
  have orng : o.source_index.val < 3 := e.observedSource.symm ▸ i.isLt
  obtain ⟨bit, shift, bitval⟩ := sourceBit a.source_index range
  rw [e.authorizedSource] at bitval
  have fresh : w.processed_source_mask.val &&& bit.val = 0 := by
    simp [bitval, Nat.and_two_pow, e.distinct]
  have nonzero : o.debit ≠ 0#u64 := by
    simp [Nat.ne_of_gt e.positiveDebit]
  have positive : o.credit ≠ 0#u64 := by
    simp [Nat.ne_of_gt e.positiveCredit]
  have same := e.authorizedSource.trans e.observedSource.symm
  simp [apply_leg, lift, not_le_of_gt e.beforeTarget, not_le_of_gt e.hasRoom,
    not_le_of_gt orng, same, shift, fresh, nonzero, positive,
    e.authorizedDebit, not_lt_of_ge e.minimum]
  rw [index3 w.accounting.spent ix i index, bind_ok, checkedAddSome e.exactDebit]
  dsimp only
  rw [index3 p.caps ix i index, bind_ok, ite_eq_right (not_lt_of_ge e.cap),
    index3 p.floors ix i index, bind_ok]
  simp only [floorExact, bind_ok, decide_eq_true_eq, ite_eq_left (And.intro e.denominator e.floor),
    checkedAddSome e.exactCredit]
  obtain ⟨ceiling, hc⟩ := (ceilingSafe p).2.mpr e.fits
  have within := e.ceiling
  rw [← (ceilingExact hc).1] at within
  simp only [hc, bind_ok, core.result.Result.Insts.CoreOpsTry.branch,
    ite_eq_right (not_lt_of_ge within)]
  rw [update3 w.accounting.spent ix i _ index, bind_ok, countNext _ _ e.count, bind_ok]
  have spent : w.accounting.spent.set ix (asset w'.accounting.spent i) = w'.accounting.spent := by
    apply sameArray
    intro j
    by_cases equal : j = i
    · subst j
      exact assetSet _ _ ix i index
    · rw [assetUnchanged _ _ ix i j index equal, e.unchanged j equal]
  have mask : w.processed_source_mask ||| bit = w'.processed_source_mask := by
    rw [UScalar.eq_equiv, UScalar.val_or, bitval, e.updated]
  rw [spent, mask, ← e.kind, ← e.lifecycle, ← e.sequence, ← e.declared]

/-- Finalization has an exact observable postcondition even for a
working state supplied independently of begin and apply_leg. -/
theorem finalizeExact (p : Policy) (w : WorkingState) (s : Accounting) :
    transition.finalize p w = ok (.Ok s) ↔ Finalized p w s := by
  refine ⟨successfulFinalization, ?_⟩
  intro f
  have nz : w.executed_count ≠ 0#u8 := by simp [Nat.ne_of_gt f.nonempty]
  have next : w.accounting.sequence.checked_add 1#u64 = some s.sequence := by
    apply checkedAddSome
    simpa using f.nextSequence
  have valid := (validateAccountingExact p s).mpr ⟨f.bounded, f.completed⟩
  by_cases short : s.raised.val < p.target.val
  · obtain ⟨all, kind, life⟩ := f.partialProgress short
    have restored : { w.accounting with sequence := s.sequence } = s := by
      dsimp only
      rw [← f.sameRaised, ← f.sameSpent, ← life]
    rw [f.sameRaised] at short
    simp [transition.finalize, nz, short, ← all, kindTest, kind, lift, next, restored,
      valid, core.result.Result.Insts.CoreOpsTry.branch]
  · have life := f.completed.mpr (le_of_not_gt short)
    have restored : { w.accounting with sequence := s.sequence, lifecycle := Lifecycle.Completed } =
        s := by
      dsimp only
      rw [← f.sameRaised, ← f.sameSpent, ← life]
    rw [f.sameRaised] at short
    simp [transition.finalize, nz, short, lift, next, restored, valid,
      core.result.Result.Insts.CoreOpsTry.branch]

/-- Concrete rejection follows from totality and failure of the numerical precondition. -/
theorem invalidStartReturnsError (p : Policy) (s : Accounting) (a : AttemptHeader)
    (now : ClockInput) (invalid : ¬Ready p s a now) :
    ∃ e, transition.begin p s a now = ok (.Err e) := by
  obtain ⟨r, hr⟩ := beginTotal p s a now
  cases r with
  | Err e => exact ⟨e, hr⟩
  | Ok w => exact (invalid ((beginExact p s a now).mp ⟨w, hr⟩)).elim

theorem invalidLegReturnsError (p : Policy) (w : WorkingState) (a : AuthorizedLeg) (o : ObservedLeg)
    (invalid : ∀ w' i, ¬LegEffect p w a o w' i) :
    ∃ e, apply_leg p w a o = ok (.Err e) := by
  obtain ⟨r, hr⟩ := legTotal p w a o
  cases r with
  | Err e => exact ⟨e, hr⟩
  | Ok w' =>
    obtain ⟨i, effect⟩ := acceptedLeg hr
    exact (invalid w' i effect).elim

theorem invalidFinalizationReturnsError (p : Policy) (w : WorkingState)
    (invalid : ∀ s, ¬Finalized p w s) : ∃ e, transition.finalize p w = ok (.Err e) := by
  obtain ⟨r, hr⟩ := finalizeTotal p w
  cases r with
  | Err e => exact ⟨e, hr⟩
  | Ok s => exact (invalid s (successfulFinalization hr)).elim

end FolioCash
