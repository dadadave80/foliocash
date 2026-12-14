//! Raydium CP Swap 3d69122790e97cd6aff24e8ba95940793773f58c.
//! Packed offsets include the eight-byte Anchor discriminator.
use crate::{
    error::require,
    validation::{exact, pda, program, token},
};
use mandate_core::AuthorizedLeg;
use mandate_wire::{ids::*, Error, Key, Source};
use pinocchio::{
    cpi::{invoke_signed, Signer},
    instruction::{InstructionAccount as Meta, InstructionView},
    AccountView, Address, ProgramResult,
};

const ID: Address = Address::new_from_array(CPMM_PROGRAM);
const POOL: [u8; 8] = [247, 237, 227, 245, 215, 195, 222, 70];
const CONFIG: [u8; 8] = [218, 244, 33, 104, 203, 203, 43, 111];
const OBSERVATION: [u8; 8] = [122, 174, 197, 53, 129, 9, 165, 132];
const SWAP_BASE_INPUT: [u8; 8] = [143, 190, 90, 218, 196, 30, 51, 222];

pub fn identity(cpmm: &AccountView, authority: &AccountView) -> ProgramResult {
    program(cpmm, &CPMM_PROGRAM, Error::WrongExecutableProgram)?;
    exact(authority, &CPMM_AUTHORITY, Error::InvalidPoolAuthority)?;
    require(!authority.executable(), Error::InvalidPoolAuthority)
}

fn bound(a: &AccountView, expected: &Key, len: usize, e: Error) -> ProgramResult {
    exact(a, expected, Error::PoolBindingMismatch)?;
    require(!a.executable() && a.owned_by(&ID) && a.data_len() == len, e)
}

pub struct Market<'a> {
    pub pool: &'a AccountView,
    pub config: &'a AccountView,
    pub source_vault: &'a AccountView,
    pub settlement_vault: &'a AccountView,
    pub observation: &'a AccountView,
}

impl<'a> Market<'a> {
    pub fn from_group(group: &'a [AccountView]) -> Self {
        Self {
            pool: &group[0],
            config: &group[1],
            source_vault: &group[2],
            settlement_vault: &group[3],
            observation: &group[4],
        }
    }

    #[inline(never)]
    pub fn validate(&self, s: &Source, cash: &Key, bootstrap: bool) -> ProgramResult {
        bound(self.pool, &s.pool, 637, Error::InvalidPoolState)?;
        bound(self.config, &s.amm_config, 236, Error::PoolBindingMismatch)?;
        bound(
            self.observation,
            &s.observation,
            4075,
            Error::InvalidObservationState,
        )?;
        exact(self.source_vault, &s.source_vault, Error::InvalidPoolVault)?;
        exact(
            self.settlement_vault,
            &s.settlement_vault,
            Error::InvalidPoolVault,
        )?;
        token(self.source_vault, &s.mint, &CPMM_AUTHORITY)?;
        token(self.settlement_vault, cash, &CPMM_AUTHORITY)?;

        let p = self.pool.try_borrow()?;
        let c = self.config.try_borrow()?;
        let o = self.observation.try_borrow()?;
        require(
            p[..8] == POOL && p[331..333] == [6, 6] && p[389] <= 2 && p[390] <= 1,
            Error::InvalidPoolState,
        )?;
        require(
            c[..8] == CONFIG && c[9] <= 1 && p[8..40] == s.amm_config,
            Error::PoolBindingMismatch,
        )?;
        require(
            o[..8] == OBSERVATION
                && o[8] <= 1
                && u16::from_le_bytes([o[9], o[10]]) < 100
                && p[296..328] == s.observation
                && o[11..43] == s.pool,
            Error::InvalidObservationState,
        )?;
        require(p[328] == 255, Error::InvalidPoolAuthority)?;
        require(
            p[232..264] == TOKEN_PROGRAM && p[264..296] == TOKEN_PROGRAM,
            Error::WrongTokenProgram,
        )?;
        let (mint0, mint1, vault0, vault1) = if s.source_token_index == 0 {
            (&s.mint, cash, &s.source_vault, &s.settlement_vault)
        } else {
            (cash, &s.mint, &s.settlement_vault, &s.source_vault)
        };
        require(
            mint0 < mint1 && &p[168..200] == mint0 && &p[200..232] == mint1,
            Error::PoolDirectionMismatch,
        )?;
        require(
            &p[72..104] == vault0 && &p[104..136] == vault1,
            Error::InvalidPoolVault,
        )?;
        // Immutable addresses are pinned once, then compared against their
        // actual account owners and relationships on every execution.
        if bootstrap {
            let (config, bump) = pda(&[b"amm_config", &[c[11], c[10]]], &ID)?;
            require(
                config == *self.config.address() && bump == c[8],
                Error::PoolBindingMismatch,
            )?;
            require(
                pda(&[b"observation", &s.pool], &ID)?.0 == *self.observation.address(),
                Error::InvalidObservationState,
            )?;
            for (mint, vault) in [(mint0, vault0), (mint1, vault1)] {
                require(
                    pda(&[b"pool_vault", &s.pool, mint], &ID)?.0.as_array() == vault,
                    Error::InvalidPoolVault,
                )?;
            }
        }
        Ok(())
    }
}

/// Signed by the mandate PDA only. No user-selected program, accounts, or
/// instruction bytes are forwarded. Both token positions are legacy Tokenkeg.
#[inline(never)]
pub fn swap(
    base: &[AccountView],
    group: &[AccountView],
    leg: &AuthorizedLeg,
    signers: &[Signer],
) -> ProgramResult {
    let market = Market::from_group(&group[2..]);
    let views = [
        &base[2],
        &base[6],
        market.config,
        market.pool,
        &group[1],
        &base[3],
        market.source_vault,
        market.settlement_vault,
        &base[4],
        &base[4],
        &group[0],
        &base[7],
        market.observation,
    ];
    let accounts = [
        Meta::readonly_signer(views[0].address()),
        Meta::readonly(views[1].address()),
        Meta::readonly(views[2].address()),
        Meta::writable(views[3].address()),
        Meta::writable(views[4].address()),
        Meta::writable(views[5].address()),
        Meta::writable(views[6].address()),
        Meta::writable(views[7].address()),
        Meta::readonly(views[8].address()),
        Meta::readonly(views[9].address()),
        Meta::readonly(views[10].address()),
        Meta::readonly(views[11].address()),
        Meta::writable(views[12].address()),
    ];
    let mut data = [0u8; 24];
    data[..8].copy_from_slice(&SWAP_BASE_INPUT);
    data[8..16].copy_from_slice(&leg.amount_in.to_le_bytes());
    data[16..24].copy_from_slice(&leg.min_out.to_le_bytes());
    invoke_signed(
        &InstructionView {
            program_id: &self::ID,
            accounts: &accounts,
            data: &data,
        },
        &views,
        signers,
    )
}
