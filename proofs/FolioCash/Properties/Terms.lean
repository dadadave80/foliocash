import FolioCash.Properties.Accounting

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

/-- A protected slot has the canonical 0/1 floor. A saleable slot
has strictly positive numerator and denominator. -/
def LegalSlot (p : Policy) (i : Fin 3) : Prop :=
  let f := asset p.floors i
  f.den.val ≠ 0 ∧
  (if (asset p.caps i).val = 0 then f.num.val = 0 ∧ f.den.val = 1 else f.num.val ≠ 0)

def LegalTerms (p : Policy) : Prop :=
  p.target.val ≠ 0 ∧ p.target.val + p.surplus.val ≤ 18446744073709551615 ∧
  (∃ i, (asset p.caps i).val ≠ 0) ∧ (∀ i, LegalSlot p i)

private theorem checkSlot (p : Policy) (n : Usize) (i : Fin 3) (atIndex : n.val = i.val) :
    let step := arithmetic.validate_terms_loop0.body p.caps p.floors n
    (∃ e, step = ok (.done (.Err e)) ∧ ¬LegalSlot p i) ∨
      (∃ next, step = ok (.cont next) ∧ next.val = n.val + 1 ∧ LegalSlot p i) := by
  have range : n.val < 3 := atIndex.symm ▸ i.isLt
  have fits : n.val + (1#usize).val ≤ Usize.max := by scalar_tac
  obtain ⟨next, hx, hv⟩ := resultOfSpec (Usize.add_spec fits)
  simp only [arithmetic.validate_terms_loop0.body, index3 p.floors n i atIndex,
    index3 p.caps n i atIndex, bind_ok, hx]
  simp [LegalSlot, range, UScalar.eq_equiv]
  repeat' first | (solve | simp_all) | split


/-- A returned Rust result, either Ok or Err, excludes an Aeneas failing
effect or divergence. This separates genuine rejections from stuck proofs. -/
def Returns {α : Type} (m : Result (core.result.Result α Reject)) : Prop := ∃ x, m = ok x

/-- The policy checker has one loop. Each iteration either rejects or
checks the current slot and advances by one. -/
private theorem remaining (p : Policy) (n : Usize) :
    Returns (arithmetic.validate_terms_loop0 p.caps p.floors n) ∧
    (arithmetic.validate_terms_loop0 p.caps p.floors n = ok (.Ok ()) ↔
      ∀ i : Fin 3, n.val ≤ i.val → LegalSlot p i) := by
  unfold arithmetic.validate_terms_loop0
  rw [loop.eq_def]
  by_cases range : n.val < 3
  · let i : Fin 3 := ⟨n.val, range⟩
    rcases checkSlot p n i rfl with ⟨err, step, bad⟩ | ⟨next, step, inc, good⟩
    · rw [step, bind_ok]
      refine ⟨⟨.Err err, rfl⟩, ?_⟩
      constructor
      · intro h
        simp at h
      · intro all
        exact (bad (all i (by exact le_refl n.val))).elim
    · rw [step, bind_ok]
      have ih := remaining p next
      refine ⟨ih.1, ih.2.trans ?_⟩
      constructor
      · intro all j hj
        by_cases same : j = i
        · exact same.symm ▸ good
        · have ne : j.val ≠ n.val := fun eq => same (Fin.ext eq)
          exact all j (by omega)
      · intro all j hj
        exact all j (by omega)
  · have stop : arithmetic.validate_terms_loop0.body p.caps p.floors n = ok (.done (.Ok ())) := by
      simp [arithmetic.validate_terms_loop0.body, range]
    rw [stop, bind_ok]
    exact ⟨⟨.Ok (), rfl⟩, ⟨fun _ i h => False.elim (by omega), fun _ => rfl⟩⟩
termination_by 3 - n.val
decreasing_by omega

theorem ceilingSafe (p : Policy) : Returns (arithmetic.ceiling p) ∧
    ((∃ v, arithmetic.ceiling p = ok (.Ok v)) ↔
      p.target.val + p.surplus.val ≤ 18446744073709551615) := by
  have hx := U64.checked_add_bv_spec p.target p.surplus
  cases h : U64.checked_add p.target p.surplus with
  | none =>
    rw [h] at hx
    simp [Returns, arithmetic.ceiling, lift, h]
    simpa [U64.max_eq] using hx
  | some v =>
    have fits := (checkedAddExact h).2
    simp [Returns, arithmetic.ceiling, lift, h, fits]

private theorem inventory (p : Policy) :
    (∃ i, (asset p.caps i).val ≠ 0) ↔ (asset p.caps 0).val ≠ 0 ∨
      (asset p.caps 1).val ≠ 0 ∨ (asset p.caps 2).val ≠ 0 := by
  constructor
  · rintro ⟨i, avail⟩
    have : i = 0 ∨ i = 1 ∨ i = 2 := by omega
    rcases this with eq | eq | eq <;> subst i <;> simp [avail]
  · rintro (h | h | h)
    · exact ⟨0, h⟩
    · exact ⟨1, h⟩
    · exact ⟨2, h⟩

/-- The three loop copies produced by the extractor are definitionally
identical. The validator terminates and accepts exactly the legal terms. -/
theorem termsExact (p : Policy) : Returns (arithmetic.validate_terms p) ∧
    (arithmetic.validate_terms p = ok (.Ok ()) ↔ LegalTerms p) := by
  have l1 : arithmetic.validate_terms_loop1 p.caps p.floors =
      arithmetic.validate_terms_loop0 p.caps p.floors := rfl
  have l2 : arithmetic.validate_terms_loop2 p.caps p.floors =
      arithmetic.validate_terms_loop0 p.caps p.floors := rfl
  obtain ⟨⟨r, hr⟩, ceiling⟩ := ceilingSafe p
  obtain ⟨total, valid⟩ := remaining p 0#usize
  simp at valid
  simp only [arithmetic.validate_terms, hr, bind_ok, l1, l2, LegalTerms, inventory,
    index3 p.caps 0#usize 0 (by simp), index3 p.caps 1#usize 1 (by simp),
    index3 p.caps 2#usize 2 (by simp)]
  rw [← ceiling]
  cases r <;> simp [hr, core.result.Result.Insts.CoreOpsTry.branch,
    core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual, UScalar.eq_equiv]
  all_goals repeat' first | (solve | simp_all [Returns]) | split

end FolioCash
