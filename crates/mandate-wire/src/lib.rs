//! Canonical v1 codecs. Bytes alone do not authenticate any account.
#![no_std]
#![forbid(unsafe_code)]
mod error;
pub mod ids;
mod state;
pub use error::Error;
use mandate_core::*;
pub use state::*;

pub type Key = [u8; 32];
pub type WireResult<T> = Result<T, u32>;
pub const REGISTRY_LEN: usize = 821;
pub const PAYLOAD_LEN: usize = 747;
pub const MANDATE_LEN: usize = 388;
pub const ZERO_LEG: AuthorizedLeg = AuthorizedLeg {
    source_index: 0,
    amount_in: 0,
    min_out: 0,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Instruction<'a> {
    Create {
        nonce: [u8; 16],
        policy: Policy,
    },
    Execute {
        header: AttemptHeader,
        legs: [AuthorizedLeg; 3],
    },
    Cancel,
    Recover {
        source_index: u8,
        close_empty: bool,
    },
    Initialize {
        payload: &'a [u8; PAYLOAD_LEN],
    },
}

fn size(data: &[u8], n: usize) -> WireResult<()> {
    if data.len() != n {
        return Err(Error::InvalidInstructionLength as u32);
    }
    Ok(())
}
// All internal readers are called only after the containing record's length check.
fn bytes<const N: usize>(data: &[u8], offset: usize) -> [u8; N] {
    let mut buf = [0; N];
    buf.copy_from_slice(&data[offset..offset + N]);
    buf
}
fn read_u64(data: &[u8], offset: usize) -> u64 {
    u64::from_le_bytes(bytes(data, offset))
}
fn put(data: &mut [u8], offset: usize, x: u64) {
    data[offset..offset + 8].copy_from_slice(&x.to_le_bytes())
}
fn policy(data: &[u8], mode: u8) -> WireResult<Policy> {
    let mode = match mode {
        0 => PolicyMode::Patient,
        1 => PolicyMode::CompleteOnly,
        _ => return Err(Error::InvalidEnum as u32),
    };
    let mut p = Policy {
        mode,
        target: read_u64(data, 0),
        surplus: read_u64(data, 8),
        expires_at: i64::from_le_bytes(bytes(data, 16)),
        caps: [0; 3],
        floors: [Floor { num: 0, den: 1 }; 3],
    };
    let base = data.len() - 72;
    for i in 0..3 {
        let j = base + i * 24;
        p.caps[i] = read_u64(data, j);
        p.floors[i] = Floor {
            num: read_u64(data, j + 8),
            den: read_u64(data, j + 16),
        };
    }
    check_terms(&p)?;
    Ok(p)
}
fn check_terms(p: &Policy) -> WireResult<()> {
    if p.target == 0 {
        return Err(Reject::ZeroTarget as u32);
    }
    if p.target.checked_add(p.surplus).is_none() {
        return Err(Reject::TargetSurplusOverflow as u32);
    }
    if p.caps == [0; 3] {
        return Err(Reject::NoPermittedInventory as u32);
    }
    for i in 0..3 {
        let f = p.floors[i];
        if f.den == 0 {
            return Err(Reject::InvalidFloorDenominator as u32);
        }
        if p.caps[i] == 0 && (f.num != 0 || f.den != 1) {
            return Err(Reject::NoncanonicalProtectedFloor as u32);
        }
        if p.caps[i] > 0 && f.num == 0 {
            return Err(Reject::InvalidEligibleFloor as u32);
        }
    }
    Ok(())
}
fn write_policy(data: &mut [u8], p: &Policy) {
    put(data, 0, p.target);
    put(data, 8, p.surplus);
    data[16..24].copy_from_slice(&p.expires_at.to_le_bytes());
    let base = data.len() - 72;
    for i in 0..3 {
        let j = base + i * 24;
        put(data, j, p.caps[i]);
        put(data, j + 8, p.floors[i].num);
        put(data, j + 16, p.floors[i].den);
    }
}

pub fn decode_instruction(data: &[u8]) -> WireResult<Instruction<'_>> {
    if data.len() < 2 {
        return Err(Error::InvalidInstructionLength as u32);
    }
    if data[1] != 1 {
        return Err(Error::UnsupportedSchemaVersion as u32);
    }
    match data[0] {
        0 => {
            size(data, 115)?;
            Ok(Instruction::Create {
                nonce: bytes(data, 2),
                policy: policy(&data[19..115], data[18])?,
            })
        }
        1 => {
            if data.len() < 20 {
                return Err(Error::InvalidInstructionLength as u32);
            }
            let n = data[19];
            if !(1..=3).contains(&n) {
                return Err(Reject::InvalidLegCount as u32);
            }
            size(data, 20 + 17 * n as usize)?;
            let kind = match data[18] {
                0 => ExecutionKind::Partial,
                1 => ExecutionKind::Complete,
                _ => return Err(Error::InvalidEnum as u32),
            };
            let header = AttemptHeader {
                expected_sequence: read_u64(data, 2),
                valid_until_slot: read_u64(data, 10),
                kind,
                leg_count: n,
            };
            let mut legs = [ZERO_LEG; 3];
            let mut mask = 0u8;
            for (leg, c) in legs.iter_mut().zip(data[20..].chunks_exact(17)) {
                if c[0] >= 3 {
                    return Err(Reject::InvalidSourceIndex as u32);
                }
                if mask & (1 << c[0]) != 0 {
                    return Err(Reject::DuplicateSource as u32);
                }
                mask |= 1 << c[0];
                *leg = AuthorizedLeg {
                    source_index: c[0],
                    amount_in: read_u64(c, 1),
                    min_out: read_u64(c, 9),
                };
                if leg.amount_in == 0 {
                    return Err(Reject::ZeroEffect as u32);
                }
            }
            Ok(Instruction::Execute { header, legs })
        }
        2 => {
            size(data, 2)?;
            Ok(Instruction::Cancel)
        }
        3 => {
            size(data, 4)?;
            if data[2] >= 3 {
                return Err(Reject::InvalidSourceIndex as u32);
            }
            if data[3] > 1 {
                return Err(Error::InvalidBoolean as u32);
            }
            Ok(Instruction::Recover {
                source_index: data[2],
                close_empty: data[3] == 1,
            })
        }
        4 => {
            size(data, 749)?;
            let payload = (&data[2..])
                .try_into()
                .map_err(|_| Error::InvalidInstructionLength as u32)?;
            validate_payload(payload)?;
            Ok(Instruction::Initialize { payload })
        }
        _ => Err(Error::UnknownInstruction as u32),
    }
}

pub fn encode_instruction(ix: &Instruction<'_>, out: &mut [u8]) -> WireResult<()> {
    let (tag, n) = match ix {
        Instruction::Create { .. } => (0, 115),
        Instruction::Execute { header, .. } => {
            if !(1..=3).contains(&header.leg_count) {
                return Err(Reject::InvalidLegCount as u32);
            }
            (1, 20 + 17 * header.leg_count as usize)
        }
        Instruction::Cancel => (2, 2),
        Instruction::Recover { .. } => (3, 4),
        Instruction::Initialize { .. } => (4, 749),
    };
    size(out, n)?;
    out[..2].copy_from_slice(&[tag, 1]);
    match ix {
        Instruction::Create { nonce, policy } => {
            out[2..18].copy_from_slice(nonce);
            out[18] = policy.mode as u8;
            write_policy(&mut out[19..], policy)
        }
        Instruction::Execute { header, legs } => {
            put(out, 2, header.expected_sequence);
            put(out, 10, header.valid_until_slot);
            out[18] = header.kind as u8;
            out[19] = header.leg_count;
            for (c, l) in out[20..].chunks_exact_mut(17).zip(legs) {
                c[0] = l.source_index;
                put(c, 1, l.amount_in);
                put(c, 9, l.min_out);
            }
        }
        Instruction::Cancel => (),
        Instruction::Recover {
            source_index,
            close_empty,
        } => {
            out[2] = *source_index;
            out[3] = u8::from(*close_empty)
        }
        Instruction::Initialize { payload } => out[2..].copy_from_slice(payload.as_slice()),
    }
    decode_instruction(out).map(|_| ())
}
