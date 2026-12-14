import FolioCash.Properties.Accounting

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

theorem sourceBit (i : U8) (h : i.val < 3) :
    ∃ b : U8, (1#u8 <<< i : Result U8) = ok b ∧ b.val = 2 ^ i.val := by
  obtain ⟨b, hb, hv, _⟩ := resultOfSpec (U8.ShiftLeft_spec 1#u8 i (by omega))
  refine ⟨b, hb, ?_⟩
  have pow : 2 ^ i.val < 256 :=
    Nat.pow_lt_pow_right (by decide : 1 < 2) (show i.val < 8 by omega)
  simp [hv, Nat.one_shiftLeft, Nat.mod_eq_of_lt pow, U8.size_eq]

/-- Values and guards for one accepted application of the translated
transition to the actual observed debit and net credit. -/
structure LegEffect (p : Policy) (w : WorkingState) (a : AuthorizedLeg)
    (o : ObservedLeg) (w' : WorkingState) (i : Fin 3) : Prop where
  beforeTarget : w.accounting.raised.val < p.target.val
  hasRoom : w.executed_count.val < w.declared_count.val
  authorizedSource : a.source_index.val = i.val
  observedSource : o.source_index.val = i.val
  distinct : w.processed_source_mask.val.testBit i.val = false
  updated : w'.processed_source_mask.val = w.processed_source_mask.val ||| 2 ^ i.val
  positiveDebit : 0 < o.debit.val
  positiveCredit : 0 < o.credit.val
  authorizedDebit : a.amount_in.val = o.debit.val
  minimum : a.min_out.val ≤ o.credit.val
  exactDebit : (asset w'.accounting.spent i).val = (asset w.accounting.spent i).val + o.debit.val
  cap : (asset w'.accounting.spent i).val ≤ (asset p.caps i).val
  unchanged : ∀ j, j ≠ i → asset w'.accounting.spent j = asset w.accounting.spent j
  denominator : (asset p.floors i).den.val ≠ 0
  floor : o.credit.val * (asset p.floors i).den.val ≥ o.debit.val * (asset p.floors i).num.val
  exactCredit : w'.accounting.raised.val = w.accounting.raised.val + o.credit.val
  fits : p.target.val + p.surplus.val ≤ 18446744073709551615
  ceiling : w'.accounting.raised.val ≤ p.target.val + p.surplus.val
  sequence : w'.accounting.sequence = w.accounting.sequence
  lifecycle : w'.accounting.lifecycle = w.accounting.lifecycle
  kind : w'.kind = w.kind
  declared : w'.declared_count = w.declared_count
  count : w'.executed_count.val = w.executed_count.val + 1

private theorem rejectIf {α : Type} {b : Prop} [Decidable b] {e : Reject}
    {m : Result (core.result.Result α Reject)} {y : α}
    (h : (if b then ok (.Err e) else m) = ok (.Ok y)) : ¬ b ∧ m = ok (.Ok y) := by
  split at h
  · simp at h
  · exact ⟨by assumption, h⟩

private theorem requireIf {α : Type} {b : Prop} [Decidable b] {e : Reject}
    {m : Result (core.result.Result α Reject)} {y : α}
    (h : (if b then m else ok (.Err e)) = ok (.Ok y)) : b ∧ m = ok (.Ok y) := by
  split at h
  · exact ⟨by assumption, h⟩
  · simp at h

theorem acceptedLeg {p : Policy} {w w' : WorkingState} {a : AuthorizedLeg} {o : ObservedLeg}
    (h : apply_leg p w a o = ok (.Ok w')) : ∃ i, LegEffect p w a o w' i := by
  simp [apply_leg, lift] at h
  obtain ⟨short, h⟩ := rejectIf h
  obtain ⟨room, h⟩ := rejectIf h
  obtain ⟨range, h⟩ := rejectIf h
  obtain ⟨_, h⟩ := rejectIf h
  obtain ⟨same, h⟩ := requireIf h
  let i : Fin 3 := ⟨a.source_index.val, lt_of_not_ge range⟩
  let ix := UScalar.cast .Usize a.source_index
  have atIndex : ix.val = i.val := U8.cast_Usize_val_eq a.source_index
  obtain ⟨bit, shift, bitval⟩ := sourceBit a.source_index (lt_of_not_ge range)
  rw [shift, bind_ok] at h
  obtain ⟨first, h⟩ := requireIf h
  obtain ⟨debit, h⟩ := rejectIf h
  obtain ⟨credit, h⟩ := rejectIf h
  obtain ⟨amount, h⟩ := requireIf h
  obtain ⟨minimum, h⟩ := rejectIf h
  rw [index3 w.accounting.spent ix i atIndex, bind_ok] at h
  cases hs : U64.checked_add (asset w.accounting.spent i) o.debit with
  | none => simp [hs] at h
  | some spent =>
    simp only [hs] at h
    rw [index3 p.caps ix i atIndex, bind_ok] at h
    obtain ⟨cap, h⟩ := rejectIf h
    rw [index3 p.floors ix i atIndex, bind_ok] at h
    simp only [floorExact, bind_ok, decide_eq_true_eq] at h
    obtain ⟨floor, h⟩ := requireIf h
    cases hr : U64.checked_add w.accounting.raised o.credit with
    | none => simp [hr] at h
    | some raised =>
      simp only [hr] at h
      obtain ⟨r, hc, h⟩ := bindSuccess h
      cases r
      case Err => simp [core.result.Result.Insts.CoreOpsTry.branch,
        core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
      rename_i ceiling
      obtain ⟨hv, fits⟩ := ceilingExact hc
      simp only [core.result.Result.Insts.CoreOpsTry.branch, bind_ok, hv] at h
      obtain ⟨limit, h⟩ := rejectIf h
      have bound : w.executed_count.val + (1#u8).val ≤ U8.max := by
        have := U8.le_max w.declared_count
        simp [U8.max_eq]
        omega
      obtain ⟨next, step, count⟩ := resultOfSpec (U8.add_spec bound)
      rw [update3 w.accounting.spent ix i spent atIndex, bind_ok] at h
      simp only [step, bind_ok, ok.injEq,
        core.result.Result.Ok.injEq] at h
      subst w'
      refine ⟨i, lt_of_not_ge short, lt_of_not_ge room, rfl, same.symm, ?_, ?_,
        ?_, ?_, amount, le_of_not_gt minimum, ?_, ?_, ?_, floor.1, floor.2,
        (checkedAddExact hr).1, fits, le_of_not_gt limit, rfl, rfl, rfl, rfl, ?_⟩
      · have empty := congrArg (fun n : Nat => n.testBit i.val) first
        simpa [Nat.testBit_and, bitval, i] using empty
      · exact (UScalar.val_or _ _).trans (congrArg (w.processed_source_mask.val ||| ·) bitval)
      · simp [UScalar.eq_equiv] at debit
        omega
      · simp [UScalar.eq_equiv] at credit
        omega
      · exact (congrArg UScalar.val (assetSet _ _ ix i atIndex)).trans (checkedAddExact hs).1
      · exact le_trans (le_of_eq (congrArg UScalar.val (assetSet _ _ ix i atIndex)))
          (le_of_not_gt cap)
      · exact fun j ne => assetUnchanged _ _ ix i j atIndex ne
      · simpa using count

/-- With a previously bounded state, all three debit totals remain within
their immutable caps, including the two untouched entries. -/
theorem preservesBounds {p : Policy} {w w' : WorkingState} {a : AuthorizedLeg} {o : ObservedLeg}
    (previous : Bounded p w.accounting) (h : apply_leg p w a o = ok (.Ok w')) :
    Bounded p w'.accounting := by
  obtain ⟨i, e⟩ := acceptedLeg h
  refine ⟨e.fits, e.ceiling, ?_⟩
  intro j
  by_cases eq : j = i
  · exact eq.symm ▸ e.cap
  · rw [e.unchanged j eq]
    exact previous.caps j

theorem rejectProtected {p : Policy} {w : WorkingState} {a : AuthorizedLeg} {o : ObservedLeg}
    {i : Fin 3} (protectedSlot : (asset p.caps i).val = 0) (slot : a.source_index.val = i.val) :
    ∀ w', apply_leg p w a o ≠ ok (.Ok w') := by
  intro w' accepted
  obtain ⟨j, e⟩ := acceptedLeg accepted
  have same : j = i := Fin.ext (e.authorizedSource.symm.trans slot)
  subst j
  have := e.positiveDebit
  have := e.exactDebit
  have := e.cap
  omega

/-- The inner guard also rejects a sale at or beyond target, even when
the wrapper's early exit is omitted from the hypothesis. -/
theorem rejectAfterTarget (p : Policy) (w : WorkingState) (a : AuthorizedLeg) (o : ObservedLeg)
    (hit : w.accounting.raised ≥ p.target) :
    apply_leg p w a o = ok (.Err .TargetAlreadyReached) := by
  unfold apply_leg
  rw [ite_eq_left hit]

theorem rejectBadIndex (p : Policy) (w : WorkingState) (a : AuthorizedLeg) (o : ObservedLeg)
    (invalid : a.source_index.val ≥ 3 ∨ o.source_index.val ≥ 3) :
    ∀ w', apply_leg p w a o ≠ ok (.Ok w') := by
  intro w' accepted
  obtain ⟨i, e⟩ := acceptedLeg accepted
  rw [e.authorizedSource, e.observedSource] at invalid
  omega

end FolioCash
