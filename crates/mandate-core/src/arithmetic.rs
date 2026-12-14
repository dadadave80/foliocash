use crate::{Floor, Policy, Reject};

/// A product of two u64s always fits in u128. No division or rounding.
pub fn floor_met(floor: Floor, debit: u64, credit: u64) -> bool {
    floor.den != 0
        && (credit as u128) * (floor.den as u128) >= (debit as u128) * (floor.num as u128)
}

pub fn ceiling(p: &Policy) -> Result<u64, Reject> {
    match p.target.checked_add(p.surplus) {
        Some(x) => Ok(x),
        None => Err(Reject::TargetSurplusOverflow),
    }
}

/// Structural policy validation is shared with the byte codec, even for
/// historical records whose expiry is in the past.
pub fn validate_terms(p: &Policy) -> Result<(), Reject> {
    if p.target == 0 {
        return Err(Reject::ZeroTarget);
    }
    ceiling(p)?;
    if p.caps[0] == 0 && p.caps[1] == 0 && p.caps[2] == 0 {
        return Err(Reject::NoPermittedInventory);
    }
    let mut i = 0;
    while i < 3 {
        let f = p.floors[i];
        if f.den == 0 {
            return Err(Reject::InvalidFloorDenominator);
        }
        if p.caps[i] == 0 && (f.num != 0 || f.den != 1) {
            return Err(Reject::NoncanonicalProtectedFloor);
        }
        if p.caps[i] != 0 && f.num == 0 {
            return Err(Reject::InvalidEligibleFloor);
        }
        i += 1;
    }
    Ok(())
}
