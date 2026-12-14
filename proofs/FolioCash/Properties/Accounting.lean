import FolioCash.Properties.Lifecycle

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

/-- Read one of the three source slots using a mathematical index. -/
def asset {α : Type} (a : Std.Array α 3#usize) (i : Fin 3) : α :=
  a.val[i.val]'(by simp)

theorem index3 {α : Type} (a : Std.Array α 3#usize) (i : Usize) (j : Fin 3) (h : i.val = j.val) :
    a.index_usize i = ok (asset a j) := by
  have hb : i.val < a.length := by simp [h]
  obtain ⟨x, hx, he⟩ := resultOfSpec (Std.Array.index_usize_spec a i hb)
  simpa [asset, he, h] using hx

theorem update3 (a : Std.Array U64 3#usize) (i : Usize) (j : Fin 3) (x : U64) (h : i.val = j.val) :
    a.update i x = ok (a.set i x) := by
  have hb : i.val < a.length := by simp [h]
  obtain ⟨_, hx, rfl⟩ := resultOfSpec (Std.Array.update_spec a i x hb)
  exact hx

theorem assetSet (a : Std.Array U64 3#usize) (x : U64) (i : Usize) (j : Fin 3)
    (h : i.val = j.val) : asset (a.set i x) j = x := by
  unfold asset
  simp [h]

theorem assetUnchanged (a : Std.Array U64 3#usize) (x : U64) (i : Usize) (j k : Fin 3)
    (h : i.val = j.val) (n : k ≠ j) : asset (a.set i x) k = asset a k := by
  unfold asset
  have nn : j.val ≠ k.val := mt Fin.ext (Ne.symm n)
  simp [h, nn]

/-- The numerical invariant for both committed and intermediate states. -/
structure Bounded (p : Policy) (s : Accounting) : Prop where
  fits : p.target.val + p.surplus.val ≤ 18446744073709551615
  ceiling : s.raised.val ≤ p.target.val + p.surplus.val
  caps : ∀ i, (asset s.spent i).val ≤ (asset p.caps i).val

/-- The accounting validator checks the ceiling, all three slots and
consistency of the completion flag with the observed raised amount. -/
theorem accountingBounds {p : Policy} {s : Accounting}
    (h : validate_accounting p s = ok (.Ok ())) :
    Bounded p s ∧ (s.lifecycle = .Completed ↔ p.target.val ≤ s.raised.val) := by
  unfold validate_accounting at h
  obtain ⟨r, hc, h⟩ := bindSuccess h
  cases r
  case Err => simp [core.result.Result.Insts.CoreOpsTry.branch,
    core.result.Result.Insts.CoreOpsTry_traitFromResidualResult.from_residual] at h
  rename_i v
  obtain ⟨hv, fits⟩ := ceilingExact hc
  simp [core.result.Result.Insts.CoreOpsTry.branch, completedTest, hv,
    fun (a : Std.Array U64 3#usize) => index3 a 0#usize 0 (by simp),
    fun (a : Std.Array U64 3#usize) => index3 a 1#usize 1 (by simp),
    fun (a : Std.Array U64 3#usize) => index3 a 2#usize 2 (by simp)] at h
  split at h
  case isTrue => simp at h
  rename_i ceiling
  split at h
  case isFalse => simp at h
  rename_i life
  split at h
  case isTrue => simp at h
  rename_i cap0
  split at h
  case isTrue => simp at h
  rename_i cap1
  split at h
  case isTrue => simp at h
  rename_i cap2
  refine ⟨⟨fits, le_of_not_gt ceiling, ?_⟩, ?_⟩
  · intro i
    have alternatives : i = 0 ∨ i = 1 ∨ i = 2 := by omega
    rcases alternatives with hi | hi | hi <;> subst i
    · exact le_of_not_gt cap0
    · exact le_of_not_gt cap1
    · exact le_of_not_gt cap2
  · exact Iff.symm life

end FolioCash
