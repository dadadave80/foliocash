import FolioCash.Generated.Funs

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore

namespace FolioCash

/-- Once the recorded cash reaches the target, no further sale is permitted. -/
theorem stopAtTarget (p : types.Policy) (w : transition.WorkingState)
    (hit : w.accounting.raised ≥ p.target) :
    transition.may_execute_next p w = ok false := by
  simp [transition.may_execute_next, not_lt.mpr hit]

/-- A zero denominator never passes the exact Rust floor predicate. -/
theorem rejectZeroDenominator (f : types.Floor) (x q : U64) (h : f.den = 0#u64) :
    arithmetic.floor_met f x q = ok false := by
  simp [arithmetic.floor_met, h]

end FolioCash
