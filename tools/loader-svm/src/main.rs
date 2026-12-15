// Isolated host test of the System and Loader V3 instructions supplied by the
// upload builder. No RPC or signing. The transaction budget is checked separately.
use mollusk_svm::Mollusk;
use serde_json::Value;
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_loader_v3_interface::{get_program_data_address, instruction as loader};
use solana_pubkey::Pubkey;
use solana_sdk_ids::{bpf_loader_upgradeable, compute_budget, system_program};
use std::{fs, str::FromStr};

fn pk(v: &Value) -> Pubkey {
    Pubkey::from_str(v.as_str().unwrap()).unwrap()
}
fn ix(v: &Value) -> Instruction {
    let keys = v["keys"]
        .as_array()
        .unwrap()
        .iter()
        .map(|row| AccountMeta {
            pubkey: pk(&row["pubkey"]),
            is_signer: row["isSigner"].as_bool().unwrap(),
            is_writable: row["isWritable"].as_bool().unwrap(),
        })
        .collect();
    Instruction {
        program_id: pk(&v["programId"]),
        accounts: keys,
        data: hex::decode(v["data"].as_str().unwrap()).unwrap(),
    }
}
fn get<'a>(a: &'a [(Pubkey, Account)], k: &Pubkey) -> &'a Account {
    &a.iter().find(|(p, _)| p == k).unwrap().1
}
fn u32at(bytes: &[u8], i: usize) -> u32 {
    u32::from_le_bytes(bytes[i..i + 4].try_into().unwrap())
}
fn u64at(bytes: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(bytes[i..i + 8].try_into().unwrap())
}
fn main() {
    let groups: [Value; 2] = serde_json::from_reader(std::io::stdin().lock()).unwrap();
    for (json, rate) in groups.into_iter().zip([6960, 2575]) {
        run(json, rate);
    }
}
fn run(json: Value, rate: u64) {
    println!("Testing rent model {} lamports per byte", rate);
    let elf = fs::read("target/test-program/fixture/foliocash.so").unwrap();
    let payer = pk(&json["payer"]);
    let buffer = pk(&json["buffer"]);
    let program = pk(&json["program"]);
    let auth = pk(&json["authority"]);
    let programdata = get_program_data_address(&program);
    let loader_id = bpf_loader_upgradeable::id();
    assert_eq!(payer, auth);
    assert_ne!(payer, program);
    assert_ne!(payer, buffer);
    assert_ne!(program, buffer);
    let mut m = Mollusk::default();
    m.set_compute_unit_limit(1_400_000);
    // Match the slot of Mollusk's default ProgramCacheForTxBatch.
    m.warp_to_slot(1);
    m.sysvars_mut().rent = solana_rent::Rent::with_lamports_per_byte(rate);
    let rent = m.rent();
    let buffer_rent = rent.minimum_balance(37 + elf.len());
    let program_rent = rent.minimum_balance(36);
    let data_rent = rent.minimum_balance(45 + elf.len());
    let opening = 1_000_000_000;
    let mut accounts = vec![
        (payer, Account::new(opening, 0, &system_program::id())),
        (buffer, Account::default()),
        (program, Account::default()),
        (programdata, Account::default()),
        m.sysvars().keyed_account_for_clock_sysvar(),
        m.sysvars().keyed_account_for_rent_sysvar(),
        mollusk_svm::program::keyed_account_for_system_program(),
    ];
    let txs = json["transactions"].as_array().unwrap();
    assert_eq!(txs.len(), elf.len().div_ceil(960) + 2);
    let mut offset = 0;
    let mut n = 0;
    let mut peak = 0;
    for (i, tx) in txs.iter().enumerate() {
        let parsed: Vec<_> = tx.as_array().unwrap().iter().map(ix).collect();
        assert!(parsed.len() >= 3);
        for (j, data) in ["02c05c1500", "030000000000000000"].iter().enumerate() {
            assert_eq!(parsed[j].program_id, compute_budget::id());
            assert!(parsed[j].accounts.is_empty());
            assert_eq!(parsed[j].data, hex::decode(data).unwrap());
        }
        let body = &parsed[2..];
        let end = i + 1 == txs.len();
        let expected = if i == 0 {
            loader::create_buffer(&payer, &buffer, &auth, buffer_rent, elf.len()).unwrap()
        } else if end {
            assert_eq!(offset, elf.len());
            loader::deploy_with_max_program_len(
                &payer,
                &program,
                &buffer,
                &auth,
                program_rent,
                elf.len(),
            )
            .unwrap()
        } else {
            let stop = (offset + 960).min(elf.len());
            let write = loader::write(&buffer, &auth, offset as u32, elf[offset..stop].to_vec());
            offset = stop;
            vec![write]
        };
        assert_eq!(body.len(), expected.len());
        for (j, (observed, canonical)) in body.iter().zip(&expected).enumerate() {
            assert_eq!(
                observed.program_id, canonical.program_id,
                "program id tx {} ix {}",
                i, j
            );
            assert_eq!(
                observed.accounts, canonical.accounts,
                "accounts tx {} ix {}",
                i, j
            );
            assert!(
                observed.data == canonical.data,
                "data mismatch tx {} ix {}",
                i,
                j
            );
            n += 1;
        }
        if i == 1 {
            let mut overrun = body.to_vec();
            overrun[0].data[4..8].copy_from_slice(&(elf.len() as u32).to_le_bytes());
            let err = m.process_transaction_instructions(&overrun, &accounts, Some(&payer));
            assert!(err.program_result.is_err() && err.resulting_accounts == accounts);
            println!(
                "Out-of-bounds write rejected atomically: {:?}",
                err.program_result
            );
        }
        if end {
            println!("Verified {} canonical System and Loader instructions in {} groups, checked {} compute instructions",n,txs.len(),txs.len()*2);
            let mut short = body.to_vec();
            short[1].data[4..12].copy_from_slice(&((elf.len() - 1) as u64).to_le_bytes());
            let err = m.process_transaction_instructions(&short, &accounts, Some(&payer));
            assert!(err.program_result.is_err() && err.resulting_accounts == accounts);
            println!(
                "One byte too little max data rejected atomically: {:?}",
                err.program_result
            );
            let mut bad = accounts.clone();
            bad[1].1.data[5] ^= 1;
            let failure = m.process_transaction_instructions(body, &bad, Some(&payer));
            assert!(failure.program_result.is_err());
            assert_eq!(
                get(&failure.resulting_accounts, &program),
                get(&bad, &program)
            );
            assert_eq!(get(&failure.resulting_accounts, &payer), get(&bad, &payer));
            assert_eq!(
                get(&failure.resulting_accounts, &programdata),
                get(&bad, &programdata)
            );
            assert!(get(&failure.resulting_accounts, &buffer) == get(&bad, &buffer));
            println!(
                "Wrong buffer authority rejected, four unchanged accounts: {:?}",
                failure.program_result
            );
            let mut invalid = accounts.clone();
            invalid[1].1.data[37] = 0;
            let err = m.process_transaction_instructions(body, &invalid, Some(&payer));
            assert!(err.program_result.is_err());
            assert!(err.resulting_accounts == invalid);
            println!("Invalid ELF rejected atomically: {:?}", err.program_result);
        }
        let result = m.process_transaction_instructions(body, &accounts, Some(&payer));
        assert!(
            result.program_result.is_ok(),
            "transaction {i}: {:?}, {:?}",
            result.program_result,
            result.raw_result
        );
        peak = std::cmp::max(peak, result.compute_units_consumed);
        let after = result.resulting_accounts;
        let b = get(&after, &buffer);
        let p = get(&after, &program);
        let d = get(&after, &programdata);
        if !end {
            assert_eq!(b.owner, loader_id);
            assert_eq!(b.lamports, buffer_rent);
            assert!(!b.executable);
            assert_eq!(u32at(&b.data, 0), 1);
            assert_eq!(b.data[4], 1);
            assert_eq!(&b.data[5..37], auth.as_ref());
            assert_eq!(b.data.len(), 37 + elf.len());
            assert!(b.data[37..37 + offset] == elf[..offset]);
            assert!(b.data[37 + offset..].iter().all(|v| *v == 0));
            assert_eq!(get(&after, &payer).lamports, opening - buffer_rent);
            assert_eq!(p.lamports, 0);
            assert_eq!(d.lamports, 0);
        } else {
            assert_eq!(b.lamports, 0);
            let repeat = m.process_transaction_instructions(body, &after, Some(&payer));
            assert!(repeat.program_result.is_err() && repeat.resulting_accounts == after);
            println!(
                "Replayed creation rejected atomically: {:?}",
                repeat.program_result
            );
            println!("Synthetic rents: buffer {} program {} programdata {}, additional final step debit {}",buffer_rent,program_rent,data_rent,program_rent+data_rent-buffer_rent);
            assert!(p.executable);
            assert_eq!(p.owner, loader_id);
            assert_eq!(p.lamports, program_rent);
            assert_eq!(p.data.len(), 36);
            assert_eq!(u32at(&p.data, 0), 2);
            assert_eq!(&p.data[4..36], programdata.as_ref());
            assert!(!d.executable);
            assert_eq!(d.owner, loader_id);
            assert_eq!(d.lamports, data_rent);
            assert_eq!(d.data.len(), 45 + elf.len());
            assert_eq!(u32at(&d.data, 0), 3);
            assert_eq!(u64at(&d.data, 4), m.clock().slot);
            assert_eq!(d.data[12], 1);
            assert_eq!(&d.data[13..45], auth.as_ref());
            assert!(d.data[45..] == elf);
            assert_eq!(
                get(&after, &payer).lamports,
                opening - program_rent - data_rent
            );
            println!("Exact ELF {}, slot {}, authority, program, owner, state tags, payer debit {} and drained buffer verified. Peak CU excluding budget instructions: {}.",elf.len(),m.clock().slot,opening-get(&after,&payer).lamports,peak);
        }
        accounts = after;
    }
}
