//! Only for local SVM tests. The market accounts are synthetic, the CPI
//! executables are the pinned devnet CPMM and Mollusk's Token and ATA binaries.
#![allow(dead_code)]
use mandate_core::{AttemptHeader, AuthorizedLeg, ExecutionKind, Floor, Policy, PolicyMode};
use mandate_wire::{
    decode_mandate, encode_instruction, ids::*, Instruction as Wire, Mandate, PAYLOAD_LEN, ZERO_LEG,
};
use mollusk_svm::{
    program::{create_program_account_loader_v3, keyed_account_for_system_program, loader_keys},
    result::{InstructionResult, ProgramResult},
    Mollusk,
};
use mollusk_svm_programs_token::{associated_token, token as spl};
use solana_account::Account;
use solana_instruction::{AccountMeta, Instruction};
use solana_program_error::ProgramError;
use solana_pubkey::Pubkey;
use std::{collections::HashMap, env, fs};

pub const PROGRAM: Pubkey = pk(68);
pub const OWNER: Pubkey = pk(69);
pub const PLANNER: Pubkey = pk(70);
pub const RECIPIENT: Pubkey = pk(71);
pub const CASH: Pubkey = pk(90);
pub const SOURCES: [Pubkey; 3] = [pk(80), pk(95), pk(96)];
pub const TOKEN: Pubkey = Pubkey::new_from_array(TOKEN_PROGRAM);
pub const ATA: Pubkey = Pubkey::new_from_array(ATA_PROGRAM);
pub const DEX: Pubkey = Pubkey::new_from_array(CPMM_PROGRAM);
pub const AUTH: Pubkey = Pubkey::new_from_array(CPMM_AUTHORITY);
pub const SYSTEM: Pubkey = Pubkey::new_from_array(SYSTEM_PROGRAM);
pub const BOOTSTRAP: Pubkey =
    Pubkey::from_str_const("9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj");
pub const NONCE: [u8; 16] = [37; 16];
pub const UNIT: u64 = 1_000_000;
pub const SLOT: u64 = 500;
pub const NOW: i64 = 1777777777;
pub const RESERVES: [u64; 3] = [5_000_000 * UNIT, 1_000_000 * UNIT, 5_000 * UNIT];

pub const fn pk(byte: u8) -> Pubkey {
    Pubkey::new_from_array([byte; 32])
}
pub fn address(seeds: &[&[u8]], owner: Pubkey) -> Pubkey {
    Pubkey::find_program_address(seeds, &owner).0
}
pub fn ata(wallet: Pubkey, mint: Pubkey) -> Pubkey {
    address(&[wallet.as_ref(), TOKEN.as_ref(), mint.as_ref()], ATA)
}
pub fn registry() -> Pubkey {
    address(&[b"registry", &[1, 0]], PROGRAM)
}
pub fn mandate() -> Pubkey {
    address(&[b"mandate", OWNER.as_ref(), &NONCE], PROGRAM)
}
pub fn owner_ata(i: usize) -> Pubkey {
    ata(OWNER, SOURCES[i])
}
pub fn vault(i: usize) -> Pubkey {
    ata(mandate(), SOURCES[i])
}
pub fn payout() -> Pubkey {
    ata(RECIPIENT, CASH)
}
pub fn config() -> Pubkey {
    address(&[b"amm_config", &[0, 1]], DEX)
}
pub fn pool(i: usize) -> Pubkey {
    let (m0, m1) = if SOURCES[i] < CASH {
        (SOURCES[i], CASH)
    } else {
        (CASH, SOURCES[i])
    };
    address(&[b"pool", config().as_ref(), m0.as_ref(), m1.as_ref()], DEX)
}
pub fn reserve(i: usize, mint: Pubkey) -> Pubkey {
    address(&[b"pool_vault", pool(i).as_ref(), mint.as_ref()], DEX)
}
pub fn observation(i: usize) -> Pubkey {
    address(&[b"observation", pool(i).as_ref()], DEX)
}
pub fn nonce_policy(mode: PolicyMode) -> Policy {
    Policy {
        target: 750 * UNIT,
        surplus: 10 * UNIT,
        expires_at: NOW + 3600,
        mode,
        caps: [500 * UNIT; 3],
        floors: [Floor { num: 9, den: 10 }; 3],
    }
}
pub fn leg(i: u8, amount: u64) -> AuthorizedLeg {
    AuthorizedLeg {
        source_index: i,
        amount_in: amount,
        min_out: 0,
    }
}
pub fn amounts(account: &Account) -> u64 {
    u64::from_le_bytes(account.data[64..72].try_into().unwrap())
}
pub fn put(data: &mut [u8], i: usize, n: u64) {
    data[i..i + 8].copy_from_slice(&n.to_le_bytes());
}
pub fn put_key(data: &mut [u8], i: usize, key: Pubkey) {
    data[i..i + 32].copy_from_slice(key.as_ref());
}
pub fn sol(lamports: u64) -> Account {
    Account::new(lamports, 0, &SYSTEM)
}
pub fn token(mint: Pubkey, wallet: Pubkey, balance: u64) -> Account {
    let mut a = Account::new(3_000_000, 165, &TOKEN);
    put_key(&mut a.data, 0, mint);
    put_key(&mut a.data, 32, wallet);
    put(&mut a.data, 64, balance);
    a.data[108] = 1;
    a
}
fn mint(supply: u64) -> Account {
    let mut a = Account::new(2_000_000, 82, &TOKEN);
    put(&mut a.data, 36, supply);
    a.data[44] = 6;
    a.data[45] = 1;
    a
}
fn dex_state(len: usize, disc: [u8; 8]) -> Account {
    let mut a = Account::new(50_000_000, len, &DEX);
    a.data[..8].copy_from_slice(&disc);
    a
}

pub fn payload() -> [u8; PAYLOAD_LEN] {
    let mut d = [0; PAYLOAD_LEN];
    d[..4].copy_from_slice(&[1, 0, 1, 3]);
    for (i, key) in [TOKEN, ATA, DEX, AUTH, CASH].into_iter().enumerate() {
        put_key(&mut d, 4 + i * 32, key);
    }
    d[164] = 6;
    for (i, mint) in SOURCES.into_iter().enumerate() {
        let start = 165 + i * 194;
        put_key(&mut d, start, mint);
        d[start + 32] = 6;
        for (j, k) in [
            pool(i),
            config(),
            reserve(i, mint),
            reserve(i, CASH),
            observation(i),
        ]
        .into_iter()
        .enumerate()
        {
            put_key(&mut d, start + 33 + 32 * j, k);
        }
        d[start + 193] = u8::from(mint > CASH);
    }
    d
}

pub fn markets() -> HashMap<Pubkey, Account> {
    let mut map = HashMap::new();
    map.insert(CASH, mint(RESERVES.iter().sum()));
    let mut conf = dex_state(236, [218, 244, 33, 104, 203, 203, 43, 111]);
    conf.data[8] = Pubkey::find_program_address(&[b"amm_config", &[0, 1]], &DEX).1;
    conf.data[10] = 1;
    put(&mut conf.data, 12, 2_500);
    put(&mut conf.data, 20, 120_000);
    put(&mut conf.data, 28, 40_000);
    map.insert(config(), conf);
    for (i, source) in SOURCES.into_iter().enumerate() {
        let liquidity = RESERVES[i];
        let (m0, m1) = if source < CASH {
            (source, CASH)
        } else {
            (CASH, source)
        };
        map.insert(source, mint(liquidity + 500 * UNIT));
        map.insert(owner_ata(i), token(source, OWNER, 500 * UNIT));
        map.insert(vault(i), Account::default());
        map.insert(reserve(i, source), token(source, AUTH, liquidity));
        map.insert(reserve(i, CASH), token(CASH, AUTH, liquidity));
        let mut state = dex_state(637, [247, 237, 227, 245, 215, 195, 222, 70]);
        for (j, k) in [
            config(),
            BOOTSTRAP,
            reserve(i, m0),
            reserve(i, m1),
            address(&[b"pool_lp_mint", pool(i).as_ref()], DEX),
            m0,
            m1,
            TOKEN,
            TOKEN,
            observation(i),
        ]
        .into_iter()
        .enumerate()
        {
            put_key(&mut state.data, 8 + 32 * j, k);
        }
        state.data[328..333].copy_from_slice(&[255, 0, 9, 6, 6]);
        put(&mut state.data, 333, liquidity);
        map.insert(pool(i), state);
        let mut obs = dex_state(4075, [122, 174, 197, 53, 129, 9, 165, 132]);
        put_key(&mut obs.data, 11, pool(i));
        map.insert(observation(i), obs);
    }
    map
}

pub fn ro(k: Pubkey) -> AccountMeta {
    AccountMeta::new_readonly(k, false)
}
pub fn rw(k: Pubkey) -> AccountMeta {
    AccountMeta::new(k, false)
}
pub fn ix(wire: Wire, n: usize, metas: Vec<AccountMeta>) -> Instruction {
    let mut data = vec![0u8; n];
    encode_instruction(&wire, &mut data).unwrap();
    Instruction {
        program_id: PROGRAM,
        accounts: metas,
        data,
    }
}
pub fn init() -> Instruction {
    let mut metas = vec![
        AccountMeta::new(BOOTSTRAP, true),
        rw(registry()),
        ro(SYSTEM),
        ro(TOKEN),
        ro(ATA),
        ro(DEX),
        ro(AUTH),
        ro(CASH),
    ];
    for (i, source) in SOURCES.into_iter().enumerate() {
        metas.extend(
            [
                source,
                pool(i),
                config(),
                reserve(i, source),
                reserve(i, CASH),
                observation(i),
            ]
            .into_iter()
            .map(ro),
        );
    }
    ix(
        Wire::Initialize {
            payload: &payload(),
        },
        749,
        metas,
    )
}
pub fn create(policy: Policy) -> Instruction {
    let mut metas = vec![
        AccountMeta::new(OWNER, true),
        ro(PLANNER),
        ro(RECIPIENT),
        ro(registry()),
        rw(mandate()),
        ro(CASH),
        rw(payout()),
        ro(TOKEN),
        ro(ATA),
        ro(SYSTEM),
    ];
    for (i, source) in SOURCES.into_iter().enumerate() {
        metas.extend([ro(source), rw(owner_ata(i)), rw(vault(i))]);
    }
    ix(
        Wire::Create {
            nonce: NONCE,
            policy,
        },
        115,
        metas,
    )
}
pub fn cancel() -> Instruction {
    ix(
        Wire::Cancel,
        2,
        vec![AccountMeta::new_readonly(OWNER, true), rw(mandate())],
    )
}
pub fn recover(i: usize, close_empty: bool) -> Instruction {
    ix(
        Wire::Recover {
            source_index: i as u8,
            close_empty,
        },
        4,
        vec![
            AccountMeta::new(OWNER, true),
            ro(registry()),
            ro(mandate()),
            ro(SOURCES[i]),
            rw(vault(i)),
            rw(owner_ata(i)),
            ro(TOKEN),
            ro(ATA),
            ro(SYSTEM),
        ],
    )
}
pub fn execute(kind: ExecutionKind, sequence: u64, requests: &[AuthorizedLeg]) -> Instruction {
    let mut metas = vec![
        AccountMeta::new_readonly(PLANNER, true),
        ro(registry()),
        rw(mandate()),
        rw(payout()),
        ro(TOKEN),
        ro(DEX),
        ro(AUTH),
        ro(CASH),
    ];
    let mut legs = [ZERO_LEG; 3];
    for (j, l) in requests.iter().enumerate() {
        let i = l.source_index as usize;
        let source = SOURCES[i];
        legs[j] = *l;
        metas.extend([
            ro(source),
            rw(vault(i)),
            rw(pool(i)),
            ro(config()),
            rw(reserve(i, source)),
            rw(reserve(i, CASH)),
            rw(observation(i)),
        ]);
    }
    let header = AttemptHeader {
        expected_sequence: sequence,
        valid_until_slot: SLOT,
        kind,
        leg_count: requests.len() as u8,
    };
    ix(
        Wire::Execute { header, legs },
        20 + 17 * requests.len(),
        metas,
    )
}

pub struct Fixture {
    pub vm: Mollusk,
    pub accounts: HashMap<Pubkey, Account>,
}
impl Fixture {
    pub fn new() -> Self {
        let mut vm = Mollusk::new(&PROGRAM, "foliocash");
        vm.logger = Some(Default::default());
        vm.sysvars_mut().clock.unix_timestamp = NOW;
        vm.sysvars_mut().clock.slot = SLOT;
        vm.set_compute_unit_limit(1_400_000);
        spl::add_program(&mut vm);
        associated_token::add_program(&mut vm);
        let elf =
            fs::read(env::var("FOLIOCASH_CPMM_ELF").expect("Run bun run test:program")).unwrap();
        assert_eq!(
            hex::encode(solana_sha256_hasher::hash(&elf).to_bytes()),
            "30a9273dda17d7b3513889af1dab1185d9facc4756a6edf36c42f30ba228d8d1"
        );
        vm.add_program_with_loader_and_elf(&DEX, &loader_keys::LOADER_V3, &elf);
        let mut accounts = markets();
        accounts.extend([
            keyed_account_for_system_program(),
            spl::keyed_account(),
            associated_token::keyed_account(),
        ]);
        accounts.insert(DEX, create_program_account_loader_v3(&DEX));
        for k in [BOOTSTRAP, OWNER, PLANNER, RECIPIENT] {
            accounts.insert(k, sol(1_000_000_000));
        }
        for k in [AUTH, mandate(), registry(), payout()] {
            accounts.insert(k, Account::default());
        }
        Self { vm, accounts }
    }
    pub fn initialized() -> Self {
        let mut f = Self::new();
        f.ok(init());
        f
    }
    pub fn funded(p: Policy) -> Self {
        let mut f = Self::initialized();
        f.ok(create(p));
        f
    }
    pub fn state(&self) -> Mandate {
        decode_mandate(&self.accounts[&mandate()].data).unwrap()
    }
    pub fn amount(&self, key: Pubkey) -> u64 {
        amounts(&self.accounts[&key])
    }
    pub fn at(&mut self, key: Pubkey) -> &mut Account {
        self.accounts.get_mut(&key).unwrap()
    }
    pub fn set_amount(&mut self, key: Pubkey, n: u64) {
        put(&mut self.at(key).data, 64, n)
    }
    pub fn logs(&self) -> Vec<String> {
        self.vm.logger.as_ref().unwrap().borrow().messages.clone()
    }
    pub fn run(&mut self, ix: Instruction) -> InstructionResult {
        self.vm.logger = Some(Default::default());
        let mut acc = Vec::new();
        for m in &ix.accounts {
            if !acc.iter().any(|(k, _)| *k == m.pubkey) {
                acc.push((m.pubkey, self.accounts[&m.pubkey].clone()));
            }
        }
        let r = self.vm.process_instruction(&ix, &acc);
        if r.program_result.is_ok() {
            self.accounts.extend(r.resulting_accounts.iter().cloned());
        } else {
            assert_eq!(
                r.resulting_accounts, acc,
                "Mollusk must publish no state from a failed instruction"
            );
        }
        r
    }
    pub fn ok(&mut self, ix: Instruction) -> InstructionResult {
        let r = self.run(ix);
        assert_eq!(
            r.program_result,
            ProgramResult::Success,
            "{:?}",
            self.logs()
        );
        r
    }
    pub fn reject(&mut self, ix: Instruction, code: u32) -> InstructionResult {
        let r = self.run(ix);
        assert_eq!(
            r.program_result,
            ProgramResult::Failure(ProgramError::Custom(code)),
            "{:?}",
            self.logs()
        );
        r
    }
}
pub fn invocations(r: &InstructionResult, key: Pubkey) -> usize {
    let m = r.message.as_ref().unwrap();
    r.inner_instructions
        .iter()
        .filter(|ix| m.account_keys()[ix.instruction.program_id_index as usize] == key)
        .count()
}

pub fn receipt(logs: &[String]) -> Option<Vec<u8>> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let mut records = logs
        .iter()
        .filter_map(|l| l.strip_prefix("Program data: "))
        .map(|s| STANDARD.decode(s).unwrap())
        .filter(|b| b.starts_with(b"FLCRCP01"));
    let first = records.next();
    assert!(
        records.next().is_none(),
        "Only one execution receipt allowed"
    );
    first
}
pub fn exact_u64(d: &[u8], i: usize) -> u64 {
    u64::from_le_bytes(d[i..i + 8].try_into().unwrap())
}
pub fn cash_quote(i: usize, amount: u64) -> u64 {
    // Synthetic pools have no accrued fees. Compute the independent integer
    // oracle from their fixed 0.25% fee and initial equal reserves.
    let net = u128::from(amount) - (u128::from(amount) * 2500).div_ceil(1_000_000);
    let r = u128::from(RESERVES[i]);
    u64::try_from(net * r / (r + net)).unwrap()
}
