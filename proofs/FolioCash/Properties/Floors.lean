import FolioCash.Spec

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

/-- In the Aeneas specification semantics, a total postcondition witnesses the
actual successful computation. Divergence and failing effects are excluded. -/
theorem resultOfSpec {α : Type} {r : Result α} {p : α → Prop}
    (h : r ⦃ a => p a ⦄) : ∃ z, r = ok z ∧ p z := by
  cases r
  case ret z => exact ⟨z, rfl, by simpa using h⟩
  all_goals simp at h

/-- An accepted checked addition equals the sum in the natural numbers.
The representability bound is explicit so no modular arithmetic is hidden. -/
theorem checkedAddExact {x y z : U64} (h : U64.checked_add x y = some z) :
    z.val = x.val + y.val ∧ x.val + y.val ≤ 18446744073709551615 := by
  have spec := U64.checked_add_bv_spec x y
  rw [h] at spec
  exact ⟨spec.2.1, U64.max_eq ▸ spec.1⟩

theorem checkedAddOverflow {x y : U64} (h : x.val + y.val > 18446744073709551615) :
    U64.checked_add x y = none := by
  cases hx : U64.checked_add x y with
  | none => rfl
  | some z => exact False.elim (not_le_of_gt h (checkedAddExact hx).2)

theorem ceilingExact {p : Policy} {v : U64}
    (h : arithmetic.ceiling p = ok (.Ok v)) :
    v.val = p.target.val + p.surplus.val ∧ p.target.val + p.surplus.val ≤ 18446744073709551615 := by
  cases hc : U64.checked_add p.target p.surplus <;> simp [arithmetic.ceiling, lift, hc] at h
  subst v
  exact checkedAddExact hc

theorem ceilingOverflow (p : Policy) (h : p.target.val + p.surplus.val > 18446744073709551615) :
    arithmetic.ceiling p = ok (.Err .TargetSurplusOverflow) := by
  simp [arithmetic.ceiling, lift, checkedAddOverflow h]

/-- Both 64-bit operands are widened before multiplication. Their product
always fits in 128 bits, including when both operands are maximal. -/
theorem productExact (x y : U64) :
    ∃ z : U128, (UScalar.cast .U128 x * UScalar.cast .U128 y : Result U128) = ok z ∧
      z.val = x.val * y.val := by
  have bound : (UScalar.cast .U128 x).val * (UScalar.cast .U128 y).val ≤ U128.max := by
    rw [U64.cast_U128_val_eq, U64.cast_U128_val_eq, U128.max_eq]
    exact le_trans (Nat.mul_le_mul (U64.le_max x) (U64.le_max y)) (by decide)
  simpa only [U64.cast_U128_val_eq] using resultOfSpec (U128.mul_spec bound)

/-- The translated test is total. It compares the exact cross products and
rejects zero denominators, with no division or rounding. -/
theorem floorExact (f : Floor) (debit credit : U64) :
    arithmetic.floor_met f debit credit =
      ok (decide (f.den.val ≠ 0 ∧ credit.val * f.den.val ≥ debit.val * f.num.val)) := by
  obtain ⟨left, hl, hlv⟩ := productExact credit f.den
  obtain ⟨right, hr, hrv⟩ := productExact debit f.num
  by_cases hd : f.den = 0#u64
  · simp [arithmetic.floor_met, hd]
  · have hn : f.den.val ≠ 0 := by simpa [UScalar.eq_equiv] using hd
    simp [arithmetic.floor_met, lift, hl, hr, hd, hn, ge_iff_le, UScalar.le_equiv, hlv, hrv]

end FolioCash
