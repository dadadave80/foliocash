use crate::{
    error::rejected,
    state::{mandate, store},
    validation::{exact, signer, writable},
};
use mandate_wire::Error;
use pinocchio::{AccountView, Address, ProgramResult};

pub fn run(id: &Address, a: &mut [AccountView]) -> ProgramResult {
    signer(&a[0])?;
    writable(&a[1])?;
    let mut m = mandate(id, &a[1])?;
    exact(&a[0], &m.owner, Error::InvalidOwner)?;
    m.accounting = mandate_core::cancel(&m.accounting).map_err(rejected)?;
    store(&mut a[1], &m)
}
