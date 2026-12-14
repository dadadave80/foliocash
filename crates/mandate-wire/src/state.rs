use super::*;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Mandate {
    pub bump: u8,
    pub nonce: [u8; 16],
    pub program: Key,
    pub owner: Key,
    pub planner: Key,
    pub recipient: Key,
    pub recipient_ata: Key,
    pub registry: Key,
    pub registry_hash: Key,
    pub policy: Policy,
    pub accounting: Accounting,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Registry<'a> {
    pub bump: u8,
    pub program: Key,
    pub hash: Key,
    pub payload: &'a [u8; PAYLOAD_LEN],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Source {
    pub mint: Key,
    pub pool: Key,
    pub amm_config: Key,
    pub source_vault: Key,
    pub settlement_vault: Key,
    pub observation: Key,
    pub source_token_index: u8,
}
pub fn source(payload: &[u8; PAYLOAD_LEN], index: u8) -> WireResult<Source> {
    if index >= 3 {
        return Err(Reject::InvalidSourceIndex as u32);
    }
    let s = &payload[165 + 194 * index as usize..];
    Ok(Source {
        mint: bytes(s, 0),
        pool: bytes(s, 33),
        amm_config: bytes(s, 65),
        source_vault: bytes(s, 97),
        settlement_vault: bytes(s, 129),
        observation: bytes(s, 161),
        source_token_index: s[193],
    })
}
pub fn settlement_mint(payload: &[u8; PAYLOAD_LEN]) -> Key {
    bytes(payload, 132)
}
const KEY_OFFSETS: [usize; 23] = [
    4, 36, 68, 100, 132, 165, 198, 230, 262, 294, 326, 359, 392, 424, 456, 488, 520, 553, 586, 618,
    650, 682, 714,
];
pub fn payload_contains(p: &[u8; PAYLOAD_LEN], key: &Key) -> bool {
    *key == ids::SYSTEM_PROGRAM || KEY_OFFSETS.iter().any(|&i| &p[i..i + 32] == key)
}
pub fn validate_payload(p: &[u8; PAYLOAD_LEN]) -> WireResult<()> {
    use ids::*;
    if p[..2] != [1, 0] {
        return Err(Error::InvalidRegistryVersion as u32);
    }
    if p[2] != 1 {
        return Err(Error::UnsupportedNetwork as u32);
    }
    if p[3] != 3 {
        return Err(Error::InvalidRegistryBindings as u32);
    }
    if p[4..36] != TOKEN_PROGRAM {
        return Err(Error::WrongTokenProgram as u32);
    }
    if p[36..68] != ATA_PROGRAM {
        return Err(Error::WrongAssociatedTokenProgram as u32);
    }
    if p[68..100] != CPMM_PROGRAM {
        return Err(Error::WrongExecutableProgram as u32);
    }
    if p[100..132] != CPMM_AUTHORITY {
        return Err(Error::InvalidPoolAuthority as u32);
    }
    if p[164] != 6 {
        return Err(Error::InvalidMintDecimals as u32);
    }
    for i in 0..3 {
        if p[197 + 194 * i] != 6 {
            return Err(Error::InvalidMintDecimals as u32);
        }
        if p[358 + 194 * i] > 1 {
            return Err(Error::PoolDirectionMismatch as u32);
        }
    }
    for (i, &a) in KEY_OFFSETS.iter().enumerate() {
        let x = &p[a..a + 32];
        if x == SYSTEM_PROGRAM {
            return Err(Error::ForbiddenAccountAlias as u32);
        }
        for &b in &KEY_OFFSETS[..i] {
            if matches!(a, 230 | 424 | 618) && matches!(b, 230 | 424 | 618) {
                continue;
            }
            if x == &p[b..b + 32] {
                return Err(Error::ForbiddenAccountAlias as u32);
            }
        }
    }
    Ok(())
}
fn check_header(d: &[u8], len: usize, magic: &[u8; 8]) -> WireResult<()> {
    if d.len() != len {
        return Err(Error::InvalidAccountSize as u32);
    }
    if &d[..8] != magic {
        return Err(Error::InvalidDiscriminator as u32);
    }
    if d[8] != 1 {
        return Err(Error::UnsupportedSchemaVersion as u32);
    }
    Ok(())
}
pub fn decode_registry(d: &[u8]) -> WireResult<Registry<'_>> {
    check_header(d, REGISTRY_LEN, b"FLCREG01")?;
    let payload = (&d[74..])
        .try_into()
        .map_err(|_| Error::InvalidAccountSize as u32)?;
    validate_payload(payload)?;
    Ok(Registry {
        bump: d[9],
        program: bytes(d, 10),
        hash: bytes(d, 42),
        payload,
    })
}
pub fn encode_registry(r: &Registry<'_>, out: &mut [u8]) -> WireResult<()> {
    if out.len() != REGISTRY_LEN {
        return Err(Error::InvalidAccountSize as u32);
    }
    validate_payload(r.payload)?;
    out[..8].copy_from_slice(b"FLCREG01");
    out[8] = 1;
    out[9] = r.bump;
    out[10..42].copy_from_slice(&r.program);
    out[42..74].copy_from_slice(&r.hash);
    out[74..].copy_from_slice(r.payload);
    Ok(())
}
fn check_accounting(p: &Policy, a: &Accounting) -> WireResult<()> {
    let ceiling = p
        .target
        .checked_add(p.surplus)
        .ok_or(Reject::TargetSurplusOverflow as u32)?;
    if a.raised > ceiling
        || (a.raised >= p.target) != (a.lifecycle == Lifecycle::Completed)
        || (0..3).any(|i| a.spent[i] > p.caps[i])
    {
        return Err(Reject::InvalidAccounting as u32);
    }
    Ok(())
}
pub fn decode_mandate(d: &[u8]) -> WireResult<Mandate> {
    check_header(d, MANDATE_LEN, b"FLCMAND1")?;
    let policy = policy(&d[250..347], d[274])?;
    let lifecycle = match d[387] {
        0 => Lifecycle::Active,
        1 => Lifecycle::Completed,
        2 => Lifecycle::Cancelled,
        _ => return Err(Error::InvalidEnum as u32),
    };
    let accounting = Accounting {
        raised: read_u64(d, 347),
        spent: [read_u64(d, 355), read_u64(d, 363), read_u64(d, 371)],
        sequence: read_u64(d, 379),
        lifecycle,
    };
    check_accounting(&policy, &accounting)?;
    Ok(Mandate {
        bump: d[9],
        nonce: bytes(d, 10),
        program: bytes(d, 26),
        owner: bytes(d, 58),
        planner: bytes(d, 90),
        recipient: bytes(d, 122),
        recipient_ata: bytes(d, 154),
        registry: bytes(d, 186),
        registry_hash: bytes(d, 218),
        policy,
        accounting,
    })
}
pub fn encode_mandate(m: &Mandate, out: &mut [u8]) -> WireResult<()> {
    if out.len() != MANDATE_LEN {
        return Err(Error::InvalidAccountSize as u32);
    }
    check_terms(&m.policy)?;
    check_accounting(&m.policy, &m.accounting)?;
    out[..8].copy_from_slice(b"FLCMAND1");
    out[8] = 1;
    out[9] = m.bump;
    out[10..26].copy_from_slice(&m.nonce);
    for (c, key) in out[26..250].chunks_exact_mut(32).zip([
        &m.program,
        &m.owner,
        &m.planner,
        &m.recipient,
        &m.recipient_ata,
        &m.registry,
        &m.registry_hash,
    ]) {
        c.copy_from_slice(key)
    }
    write_policy(&mut out[250..347], &m.policy);
    out[274] = m.policy.mode as u8;
    put(out, 347, m.accounting.raised);
    for i in 0..3 {
        put(out, 355 + 8 * i, m.accounting.spent[i]);
    }
    put(out, 379, m.accounting.sequence);
    out[387] = m.accounting.lifecycle as u8;
    Ok(())
}
