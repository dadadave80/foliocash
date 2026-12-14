import FolioCash.Properties.Modes

open Aeneas Aeneas.Std Aeneas.Std.Result MandateCore MandateCore.types MandateCore.transition

namespace FolioCash

abbrev Leg := AuthorizedLeg × ObservedLeg

def cash (legs : List Leg) : Nat := (legs.map fun t => t.2.credit.val).sum

def sold (legs : List Leg) (i : Fin 3) : Nat :=
  (legs.map fun t => if t.2.source_index.val = i.val then t.2.debit.val else 0).sum

def sources (legs : List Leg) : List Nat := legs.map fun t => t.2.source_index.val

/-- The relation only records successful invocations of the actual generated
Rust transition. The list is the executed prefix in order, with observed effects. -/
inductive Applied (p : Policy) (first : WorkingState) : List Leg → WorkingState → Prop where
  | empty : Applied p first [] first
  | step {legs w a o w'} : Applied p first legs w →
      apply_leg p w a o = ok (.Ok w') → Applied p first (legs ++ [(a, o)]) w'

structure Accumulated (p : Policy) (s : Accounting) (a : AttemptHeader)
    (legs : List Leg) (w : WorkingState) : Prop where
  bounded : Bounded p w.accounting
  raised : w.accounting.raised.val = s.raised.val + cash legs
  spent : ∀ i, (asset w.accounting.spent i).val = (asset s.spent i).val + sold legs i
  seen : ∀ j, j ∈ sources legs → w.processed_source_mask.val.testBit j = true
  unique : (sources legs).Nodup
  lifecycle : w.accounting.lifecycle = .Active
  unchangedSequence : w.accounting.sequence = s.sequence
  kind : w.kind = a.kind
  declared : w.declared_count = a.leg_count
  count : w.executed_count.val = legs.length
  prefixLength : legs.length ≤ a.leg_count.val
  positive : legs ≠ [] → 0 < cash legs

theorem acceptedPrefix {p : Policy} {s : Accounting} {a : AttemptHeader} {now : ClockInput}
    {first w : WorkingState} {legs : List Leg}
    (start : transition.begin p s a now = ok (.Ok first))
    (prefixSteps : Applied p first legs w) : Accumulated p s a legs w := by
  have b := beginGuards start
  induction prefixSteps with
  | empty =>
    rw [b.start]
    refine ⟨(accountingBounds b.accounted).1, ?_, ?_, ?_, ?_, b.active, rfl, rfl, rfl, ?_, ?_, ?_⟩
    all_goals simp [cash, sold, sources]
  | @step previous w l o w' earlier step ih =>
    obtain ⟨i, e⟩ := acceptedLeg step
    refine ⟨preservesBounds ih.bounded step, ?_, ?_, ?_, ?_,
      e.lifecycle.trans ih.lifecycle, e.sequence.trans ih.unchangedSequence, e.kind.trans ih.kind,
      e.declared.trans ih.declared, ?_, ?_, ?_⟩
    · rw [e.exactCredit, ih.raised]
      simp [cash, Nat.add_assoc]
    · intro j
      by_cases same : j = i
      · subst j
        rw [e.exactDebit, ih.spent]
        simp [sold, Nat.add_assoc, e.observedSource]
      · rw [e.unchanged j same, ih.spent]
        have neq : i.val ≠ j.val := mt Fin.ext (Ne.symm same)
        simp [sold, e.observedSource, neq]
    · intro j hj
      rw [e.updated, Nat.testBit_or]
      have : j ∈ sources previous ∨ j = i.val := by simpa [sources, e.observedSource] using hj
      rcases this with seen | rfl
      · simp [ih.seen _ seen]
      · simp [Nat.testBit_two_pow_self]
    · have fresh : i.val ∉ sources previous := by
        intro old
        have := ih.seen _ old
        rw [e.distinct] at this
        contradiction
      have unique := ih.unique.append (List.nodup_singleton i.val) (List.disjoint_singleton.mpr fresh)
      simpa [sources, e.observedSource] using unique
    · simp [e.count, ih.count]
    · have := e.hasRoom
      rw [ih.declared, ih.count] at this
      simpa using this
    · intro _
      have := e.positiveCredit
      simp [cash]
      omega

/-- A single immutable policy threads through begin, the executed prefix
and finalize. The result represents a core success, before runtime storage. -/
def Committed (p : Policy) (s : Accounting) (a : AttemptHeader) (now : ClockInput)
    (legs : List Leg) (next : Accounting) : Prop :=
  ∃ first w, transition.begin p s a now = ok (.Ok first) ∧ Applied p first legs w ∧
    transition.finalize p w = ok (.Ok next)

structure BatchEffect (p : Policy) (s : Accounting) (a : AttemptHeader)
    (legs : List Leg) (next : Accounting) : Prop where
  bounded : Bounded p next
  raised : next.raised.val = s.raised.val + cash legs
  spent : ∀ i, (asset next.spent i).val = (asset s.spent i).val + sold legs i
  unique : (sources legs).Nodup
  nonempty : 0 < legs.length
  length : legs.length ≤ a.leg_count.val ∧ a.leg_count.val ≤ 3
  positive : s.raised.val < next.raised.val
  sequence : next.sequence.val = s.sequence.val + 1
  completed : next.lifecycle = .Completed ↔ p.target.val ≤ next.raised.val
  mandatory : a.kind = .Complete ∨ p.mode = .CompleteOnly → p.target.val ≤ next.raised.val
  partialProgress : next.raised.val < p.target.val →
    a.kind = .Partial ∧ p.mode = .Patient ∧ legs.length = a.leg_count.val ∧ next.lifecycle = .Active
  replayDenied : ∀ later w, transition.begin p next a later ≠ ok (.Ok w)

theorem committedBatch {p : Policy} {s next : Accounting} {a : AttemptHeader}
    {now : ClockInput} {legs : List Leg} (h : Committed p s a now legs next) :
    BatchEffect p s a legs next := by
  obtain ⟨first, w, start, steps, finish⟩ := h
  have b := beginGuards start
  have x := acceptedPrefix start steps
  have f := successfulFinalization finish
  have count : 0 < legs.length := x.count ▸ f.nonempty
  have seq : next.sequence.val = s.sequence.val + 1 := by
    rw [f.nextSequence, x.unchangedSequence]
  refine ⟨f.bounded, ?_, ?_, x.unique, count, ⟨x.prefixLength, b.count.2⟩, ?_, seq,
    f.completed, ?_, ?_, ?_⟩
  · rw [f.sameRaised, x.raised]
  · intro i
    rw [f.sameSpent, x.spent]
  · rw [f.sameRaised, x.raised]
    exact Nat.lt_add_of_pos_right (x.positive (List.ne_nil_of_length_pos count))
  · intro required
    apply f.completeReaches
    rw [x.kind]
    exact required.elim id b.allowed
  · intro short
    obtain ⟨all, kind, life⟩ := f.partialProgress short
    rw [x.kind] at kind
    refine ⟨kind, ?_, ?_, life.trans x.lifecycle⟩
    · cases mode : p.mode with
      | Patient => rfl
      | CompleteOnly =>
        have := b.allowed mode
        simp [kind] at this
    · rw [← x.count, all, x.declared]
  · intro later w' h'
    have stale := (beginGuards h').fresh
    rw [b.fresh] at stale
    rw [stale] at seq
    omega

/-- The history relation uses actual successful core batches at arbitrary
clock inputs and sequence numbers. No external token movement is modelled. -/
inductive History (p : Policy) (initial : Accounting) : List (List Leg) → Accounting → Prop where
  | empty : History p initial [] initial
  | commit {batches s a now legs next} : History p initial batches s →
      Committed p s a now legs next → History p initial (batches ++ [legs]) next

/-- Any number of accepted batches preserves all caps and accounts for
each observed debit and credit exactly once, and one sequence per batch. -/
theorem historyExact {p : Policy} {initial last : Accounting} {batches : List (List Leg)}
    (initialBounds : Bounded p initial) (history : History p initial batches last) :
    Bounded p last ∧
    last.raised.val = initial.raised.val + cash batches.flatten ∧
    (∀ i, (asset last.spent i).val = (asset initial.spent i).val + sold batches.flatten i) ∧
    last.sequence.val = initial.sequence.val + batches.length := by
  induction history with
  | empty => simp [initialBounds, cash, sold]
  | commit _ success ih =>
    have b := committedBatch success
    obtain ⟨_, priorCash, priorSpent, priorSequence⟩ := ih
    refine ⟨b.bounded, ?_, ?_, ?_⟩
    · rw [b.raised, priorCash]
      simp [cash, Nat.add_assoc]
    · intro j
      rw [b.spent, priorSpent]
      simp [sold, Nat.add_assoc]
    · simp [b.sequence, priorSequence, Nat.add_assoc]

end FolioCash
