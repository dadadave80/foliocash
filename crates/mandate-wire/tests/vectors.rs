use mandate_core::{ExecutionKind, Lifecycle, PolicyMode};
use mandate_wire::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use solana_address::Address;

fn corpus() -> Value {
    serde_json::from_str(include_str!("../../../test-vectors/wire/v1.json")).unwrap()
}
fn unpack(v: &Value) -> Vec<u8> {
    hex::decode(v.as_str().unwrap()).unwrap()
}
fn b58(k: &Key) -> String {
    bs58::encode(k).into_string()
}

#[test]
fn canonical_and_malformed() {
    let v = corpus();
    for (name, x) in v["instructions"].as_object().unwrap() {
        let data = unpack(x);
        let ix = decode_instruction(&data).unwrap();
        let mut out = vec![0; data.len()];
        encode_instruction(&ix, &mut out).unwrap();
        assert_eq!(out, data, "{name}");
        for end in 0..data.len() {
            assert!(decode_instruction(&data[..end]).is_err(), "{name} {end}")
        }
        out.push(0);
        assert!(decode_instruction(&out).is_err());
        match ix {
            Instruction::Create { policy: p, .. } => {
                assert_eq!(p.caps, [u64::MAX, 0, 88]);
                assert_eq!(p.floors[0].den, 3);
                if name == "create" {
                    assert_eq!(p.mode, PolicyMode::CompleteOnly);
                    assert_eq!(p.expires_at, i64::MAX)
                } else {
                    assert_eq!(p.expires_at, i64::MIN)
                }
            }
            Instruction::Execute { header: h, legs: l } => {
                assert_eq!(h.expected_sequence, u64::MAX);
                assert_eq!(h.valid_until_slot, u64::MAX - 1);
                assert_eq!(l[0].amount_in, u64::MAX);
                assert_eq!(h.kind == ExecutionKind::Complete, h.leg_count == 3);
            }
            _ => (),
        }
    }
    for (name, x) in v["invalid"].as_object().unwrap() {
        assert!(decode_instruction(&unpack(x)).is_err(), "{name}");
    }
}
#[test]
fn registry_and_pda() {
    let v = corpus();
    let d = unpack(&v["accounts"]["registry"]);
    let r = decode_registry(&d).unwrap();
    assert_eq!(b58(&r.program), v["program"]);
    assert_eq!(hex::encode(r.hash), v["registryHash"]);
    assert_eq!(Sha256::digest(r.payload).as_slice(), r.hash);
    let (registry, bump) =
        Address::find_program_address(&[b"registry", &[1, 0]], &Address::from(r.program));
    assert_eq!(b58(&registry.to_bytes()), v["registry"]);
    assert_eq!(bump, r.bump);
    let (authority, bump) = Address::find_program_address(
        &[b"vault_and_lp_mint_auth_seed"],
        &Address::from(ids::CPMM_PROGRAM),
    );
    assert_eq!(authority.to_bytes(), ids::CPMM_AUTHORITY);
    assert_eq!(bump, 255);
    let mut out = [0; 821];
    encode_registry(&r, &mut out).unwrap();
    assert_eq!(&out[..], d);
    let mut bad = out;
    bad[74 + 359..74 + 391].copy_from_slice(&out[74 + 165..74 + 197]);
    assert_eq!(decode_registry(&bad).unwrap_err(), 6027);
    assert_eq!(source(r.payload, 1).unwrap().source_token_index, 1);
}
#[test]
fn terminal_records_retain_nonce_and_address() {
    let v = corpus();
    for (name, state) in [
        ("active", Lifecycle::Active),
        ("cancelled", Lifecycle::Cancelled),
        ("completed", Lifecycle::Completed),
    ] {
        let d = unpack(&v["accounts"][name]);
        let m = decode_mandate(&d).unwrap();
        assert_eq!(m.accounting.lifecycle, state);
        assert_eq!(m.accounting.sequence, u64::MAX);
        let (address, bump) = Address::find_program_address(
            &[b"mandate", &m.owner, &m.nonce],
            &Address::from(m.program),
        );
        assert_eq!(b58(&address.to_bytes()), v["mandate"]);
        assert_eq!(bump, m.bump);
        let mut out = [0; 388];
        encode_mandate(&m, &mut out).unwrap();
        assert_eq!(&out[..], d);
        out[387] = 3;
        assert!(decode_mandate(&out).is_err());
        out[387] = 1;
        out[347] = 106;
        assert!(decode_mandate(&out).is_err());
    }
}
