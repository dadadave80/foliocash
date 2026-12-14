use crate::{
    ceiling, floor_met, validate_terms, Accounting, AttemptHeader, AuthorizedLeg, ClockInput,
    ExecutionKind, Lifecycle, ObservedLeg, Policy, PolicyMode, Reject,
};

/// Opaque, uncommitted state. Only finalize returns an accounting update.
/// Use the same authenticated immutable policy throughout the attempt.
#[derive(Debug, PartialEq, Eq)]
#[must_use]
pub struct WorkingState {
    accounting: Accounting,
    kind: ExecutionKind,
    declared_count: u8,
    processed_source_mask: u8,
    executed_count: u8,
}

impl WorkingState {
    pub fn accounting(&self) -> &Accounting {
        &self.accounting
    }
    pub fn kind(&self) -> ExecutionKind {
        self.kind
    }
    pub fn original_sequence(&self) -> u64 {
        self.accounting.sequence
    }
    pub fn declared_count(&self) -> u8 {
        self.declared_count
    }
    pub fn processed_source_mask(&self) -> u8 {
        self.processed_source_mask
    }
    pub fn executed_count(&self) -> u8 {
        self.executed_count
    }
}

pub fn validate_policy(p: &Policy, now: ClockInput) -> Result<(), Reject> {
    validate_terms(p)?;
    if now.unix_timestamp >= p.expires_at {
        return Err(Reject::PolicyExpired);
    }
    Ok(())
}

pub fn validate_accounting(p: &Policy, s: &Accounting) -> Result<(), Reject> {
    if s.raised > ceiling(p)?
        || (s.raised >= p.target) != (s.lifecycle == Lifecycle::Completed)
        || s.spent[0] > p.caps[0]
        || s.spent[1] > p.caps[1]
        || s.spent[2] > p.caps[2]
    {
        return Err(Reject::InvalidAccounting);
    }
    Ok(())
}

pub fn begin(
    p: &Policy,
    s: &Accounting,
    a: AttemptHeader,
    now: ClockInput,
) -> Result<WorkingState, Reject> {
    if s.lifecycle != Lifecycle::Active {
        return Err(Reject::Inactive);
    }
    validate_policy(p, now)?;
    if s.raised >= p.target {
        return Err(Reject::TargetAlreadyReached);
    }
    validate_accounting(p, s)?;
    if a.expected_sequence != s.sequence {
        return Err(Reject::StaleSequence);
    }
    if now.slot > a.valid_until_slot {
        return Err(Reject::AttemptExpired);
    }
    if a.leg_count == 0 || a.leg_count > 3 {
        return Err(Reject::InvalidLegCount);
    }
    if p.mode == PolicyMode::CompleteOnly && a.kind == ExecutionKind::Partial {
        return Err(Reject::PartialNotAllowed);
    }
    Ok(WorkingState {
        accounting: *s,
        kind: a.kind,
        declared_count: a.leg_count,
        processed_source_mask: 0,
        executed_count: 0,
    })
}

pub fn may_execute_next(p: &Policy, w: &WorkingState) -> bool {
    w.accounting.raised < p.target && w.executed_count < w.declared_count
}

pub fn apply_leg(
    p: &Policy,
    mut w: WorkingState,
    a: AuthorizedLeg,
    o: ObservedLeg,
) -> Result<WorkingState, Reject> {
    if w.accounting.raised >= p.target {
        return Err(Reject::TargetAlreadyReached);
    }
    if w.executed_count >= w.declared_count {
        return Err(Reject::TooManyLegs);
    }
    if a.source_index >= 3 || o.source_index >= 3 {
        return Err(Reject::InvalidSourceIndex);
    }
    if a.source_index != o.source_index {
        return Err(Reject::SourceIndexMismatch);
    }
    let i = a.source_index as usize;
    let bit = 1u8 << a.source_index;
    if w.processed_source_mask & bit != 0 {
        return Err(Reject::DuplicateSource);
    }
    if o.debit == 0 || o.credit == 0 {
        return Err(Reject::ZeroEffect);
    }
    if a.amount_in != o.debit {
        return Err(Reject::DebitMismatch);
    }
    if o.credit < a.min_out {
        return Err(Reject::MinimumOutputNotMet);
    }
    let spent = match w.accounting.spent[i].checked_add(o.debit) {
        Some(value) => value,
        None => return Err(Reject::SpentOverflow),
    };
    if spent > p.caps[i] {
        return Err(Reject::CapExceeded);
    }
    if !floor_met(p.floors[i], o.debit, o.credit) {
        return Err(Reject::FloorNotMet);
    }
    let raised = match w.accounting.raised.checked_add(o.credit) {
        Some(value) => value,
        None => return Err(Reject::RaisedOverflow),
    };
    if raised > ceiling(p)? {
        return Err(Reject::SurplusExceeded);
    }
    w.accounting.spent[i] = spent;
    w.accounting.raised = raised;
    w.processed_source_mask |= bit;
    // begin restricts the declared count to three and the guard above bounds this addition.
    w.executed_count += 1;
    Ok(w)
}

pub fn finalize(p: &Policy, w: WorkingState) -> Result<Accounting, Reject> {
    if w.executed_count == 0 {
        return Err(Reject::NoLegsExecuted);
    }
    let mut s = w.accounting;
    if s.raised < p.target {
        if w.executed_count != w.declared_count {
            return Err(Reject::IncompleteBatch);
        }
        if w.kind == ExecutionKind::Complete {
            return Err(Reject::CompleteTargetNotMet);
        }
    } else {
        s.lifecycle = Lifecycle::Completed;
    }
    s.sequence = match s.sequence.checked_add(1) {
        Some(value) => value,
        None => return Err(Reject::SequenceOverflow),
    };
    validate_accounting(p, &s)?;
    Ok(s)
}

pub fn cancel(s: &Accounting) -> Result<Accounting, Reject> {
    if s.lifecycle != Lifecycle::Active {
        return Err(Reject::Inactive);
    }
    let mut result = *s;
    result.lifecycle = Lifecycle::Cancelled;
    Ok(result)
}

pub fn recovery_allowed(p: &Policy, s: &Accounting, now: ClockInput) -> bool {
    s.lifecycle != Lifecycle::Active || now.unix_timestamp >= p.expires_at
}
