mod common;
use common::*;
use mandate_core::{ExecutionKind, PolicyMode, Reject};
use mandate_wire::Error;
use solana_pubkey::Pubkey;

#[test]
fn authentication_and_substitutions() {
    let mut f = Fixture::new();
    let mut wrong = init();
    wrong.accounts[0].pubkey = OWNER;
    f.reject(wrong, Error::InvalidBootstrapAuthority as u32);
    let mut unsigned = init();
    unsigned.accounts[0].is_signer = false;
    f.reject(unsigned, Error::MissingRequiredSignature as u32);
    let mut bad = init();
    bad.data[2 + 358] ^= 1;
    f.reject(bad, Error::PoolDirectionMismatch as u32);
    let mut aliased = init();
    put_key(&mut aliased.data, 2 + 165 + 97, CASH);
    f.reject(aliased, Error::ForbiddenAccountAlias as u32);
    f.ok(init());
    let p = nonce_policy(PolicyMode::Patient);
    for (pos, other, err) in [
        (1, CASH, Error::ForbiddenAccountAlias),
        (2, SOURCES[0], Error::ForbiddenAccountAlias),
        (4, vault(0), Error::InvalidPda),
        (6, vault(1), Error::ForbiddenAccountAlias),
        (9, ATA, Error::WrongSystemProgram),
        (8, TOKEN, Error::WrongAssociatedTokenProgram),
        (7, ATA, Error::WrongTokenProgram),
        (10, CASH, Error::InvalidMint),
    ] {
        let mut ix = create(p);
        ix.accounts[pos].pubkey = other;
        assert!(f.reject(ix, err as u32).inner_instructions.is_empty());
    }
    let mut unsigned = create(p);
    unsigned.accounts[0].is_signer = false;
    f.reject(unsigned, Error::MissingRequiredSignature as u32);
    let mut readonly = create(p);
    readonly.accounts[15].is_writable = false;
    f.reject(readonly, Error::AccountNotWritable as u32);
    f.ok(create(p));

    let make = || execute(ExecutionKind::Partial, 0, &[leg(0, 100 * UNIT)]);
    for (pos, other, err) in [
        (0, OWNER, Error::InvalidPlanner),
        (3, owner_ata(0), Error::InvalidRecipient),
        (4, ATA, Error::WrongTokenProgram),
        (5, ATA, Error::WrongExecutableProgram),
        (6, PLANNER, Error::InvalidPoolAuthority),
        (7, SOURCES[2], Error::InvalidMint),
        (8, SOURCES[1], Error::InvalidMint),
        (9, owner_ata(0), Error::InvalidPda),
        (10, pool(1), Error::PoolBindingMismatch),
        (11, pool(1), Error::PoolBindingMismatch),
        (12, reserve(0, CASH), Error::InvalidPoolVault),
        (13, reserve(1, CASH), Error::InvalidPoolVault),
        (14, observation(2), Error::PoolBindingMismatch),
    ] {
        let mut ix = make();
        ix.accounts[pos].pubkey = other;
        assert!(f.reject(ix, err as u32).inner_instructions.is_empty());
    }
    let mut ix = make();
    ix.accounts[0].is_signer = false;
    f.reject(ix, Error::MissingRequiredSignature as u32);
    let mut ix = make();
    ix.accounts[3].is_writable = false;
    f.reject(ix, Error::AccountNotWritable as u32);
    let mut ix = make();
    ix.accounts.pop();
    f.reject(ix, Error::InvalidAccountCount as u32);
    let mut ix = make();
    ix.data[18] = 2;
    f.reject(ix, Error::InvalidEnum as u32);
    let mut ix = execute(ExecutionKind::Partial, 0, &[leg(0, 1), leg(1, 1)]);
    ix.data[37] = 0;
    f.reject(ix, Reject::DuplicateSource as u32);

    let mut extra = execute(
        ExecutionKind::Complete,
        0,
        &[leg(0, 300 * UNIT), leg(1, 300 * UNIT), leg(2, 160 * UNIT)],
    );
    assert_eq!(extra.accounts.len(), 29);
    // The entrypoint must detect surplus accounts even beyond its decode limit.
    for _ in 0..2 {
        extra.accounts.push(ro(OWNER));
        let r = f.reject(extra.clone(), Error::InvalidAccountCount as u32);
        assert!(r.inner_instructions.is_empty());
    }
}

#[test]
fn token_and_pool_identity_are_checked_beyond_account_keys() {
    let mut f = Fixture::funded(nonce_policy(PolicyMode::Patient));
    let make = || execute(ExecutionKind::Partial, 0, &[leg(0, 100 * UNIT)]);
    for (k, offset, bad, code) in [
        (vault(0), 72, 1, Error::UnexpectedDelegate),
        (payout(), 129, 1, Error::UnexpectedCloseAuthority),
        (vault(0), 108, 2, Error::InvalidTokenAccount),
        (vault(0), 109, 1, Error::InvalidTokenAccount),
        (payout(), 32, 255, Error::InvalidTokenAuthority),
        (payout(), 0, 255, Error::InvalidMint),
        (SOURCES[0], 44, 9, Error::InvalidMintDecimals),
        (CASH, 46, 1, Error::MintHasFreezeAuthority),
        (reserve(0, CASH), 32, 255, Error::InvalidTokenAuthority),
        (pool(0), 8, 17, Error::PoolBindingMismatch),
        (pool(0), 168, 0, Error::PoolDirectionMismatch),
        (pool(0), 72, 0, Error::InvalidPoolVault),
        (pool(0), 232, 255, Error::WrongTokenProgram),
        (pool(0), 328, 1, Error::InvalidPoolAuthority),
        (config(), 0, 0, Error::PoolBindingMismatch),
        (observation(0), 11, 255, Error::InvalidObservationState),
        (observation(0), 9, 101, Error::InvalidObservationState),
        (registry(), 9, 0, Error::InvalidPda),
        (registry(), 42, 0, Error::RegistryHashMismatch),
        (mandate(), 9, 0, Error::InvalidPda),
        (mandate(), 26, 1, Error::WrongProgramOwner),
        (mandate(), 218, 0, Error::RegistryHashMismatch),
        (mandate(), 186, 0, Error::RegistryMismatch),
        (mandate(), 0, 255, Error::InvalidDiscriminator),
    ] {
        let original = f.at(k).data[offset];
        f.at(k).data[offset] = if original == bad { bad ^ 1 } else { bad };
        assert!(f.reject(make(), code as u32).inner_instructions.is_empty());
        f.at(k).data[offset] = original;
    }
    let token_2022 = Pubkey::from_str_const("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
    let mut ix = make();
    ix.accounts[4].pubkey = token_2022;
    f.accounts.insert(token_2022, f.accounts[&TOKEN].clone());
    f.reject(ix, Error::WrongTokenProgram as u32);
    for (k, err) in [
        (vault(0), Error::InvalidTokenAccount),
        (SOURCES[0], Error::InvalidMint),
        (mandate(), Error::WrongProgramOwner),
        (registry(), Error::WrongProgramOwner),
        (pool(0), Error::InvalidPoolState),
    ] {
        let saved = f.at(k).owner;
        f.at(k).owner = token_2022;
        f.reject(make(), err as u32);
        f.at(k).owner = saved;
    }
    f.at(DEX).executable = false;
    f.reject(make(), Error::WrongExecutableProgram as u32);
    f.at(DEX).executable = true;
    f.at(TOKEN).executable = false;
    f.reject(make(), Error::WrongExecutableProgram as u32);
}

#[test]
fn immutable_registry_rejects_forged_account_relationships() {
    let mut f = Fixture::new();
    for (k, offset, code) in [
        (config(), 8, Error::PoolBindingMismatch),
        (pool(2), 296, Error::InvalidObservationState),
        (observation(1), 11, Error::InvalidObservationState),
        (SOURCES[0], 45, Error::InvalidMint),
        (SOURCES[1], 46, Error::MintHasFreezeAuthority),
        (reserve(0, CASH), 129, Error::UnexpectedCloseAuthority),
    ] {
        f.at(k).data[offset] ^= 1;
        assert!(f.reject(init(), code as u32).inner_instructions.is_empty());
        f.at(k).data[offset] ^= 1;
    }
    let mut ix = init();
    ix.data[2 + 4] = 0;
    f.reject(ix, Error::WrongTokenProgram as u32);
    f.accounts.insert(registry(), sol(1_000_000));
    f.at(registry()).owner = TOKEN;
    f.reject(init(), Error::RegistryAlreadyInitialized as u32);
}
