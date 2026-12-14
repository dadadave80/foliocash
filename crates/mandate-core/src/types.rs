pub const SOURCE_COUNT: usize = 3;
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Floor {
    pub num: u64,
    pub den: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PolicyMode {
    Patient,
    CompleteOnly,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ExecutionKind {
    Partial,
    Complete,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Lifecycle {
    Active,
    Completed,
    Cancelled,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Policy {
    pub target: u64,
    pub surplus: u64,
    pub expires_at: i64,
    pub mode: PolicyMode,
    pub caps: [u64; 3],
    pub floors: [Floor; 3],
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Accounting {
    pub raised: u64,
    pub spent: [u64; 3],
    pub sequence: u64,
    pub lifecycle: Lifecycle,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AttemptHeader {
    pub expected_sequence: u64,
    pub valid_until_slot: u64,
    pub kind: ExecutionKind,
    pub leg_count: u8,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ClockInput {
    pub unix_timestamp: i64,
    pub slot: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AuthorizedLeg {
    pub source_index: u8,
    pub amount_in: u64,
    pub min_out: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ObservedLeg {
    pub source_index: u8,
    pub debit: u64,
    pub credit: u64,
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[repr(u32)]
pub enum Reject {
    ZeroTarget = 6100,
    NoPermittedInventory = 6101,
    InvalidFloorDenominator = 6102,
    InvalidEligibleFloor = 6103,
    NoncanonicalProtectedFloor = 6104,
    TargetSurplusOverflow = 6105,
    PolicyExpired = 6106,
    Inactive = 6107,
    InvalidAccounting = 6108,
    TargetAlreadyReached = 6109,
    StaleSequence = 6110,
    AttemptExpired = 6111,
    InvalidLegCount = 6112,
    PartialNotAllowed = 6113,
    InvalidSourceIndex = 6114,
    SourceIndexMismatch = 6115,
    DuplicateSource = 6116,
    TooManyLegs = 6117,
    ZeroEffect = 6118,
    DebitMismatch = 6119,
    MinimumOutputNotMet = 6120,
    SpentOverflow = 6121,
    CapExceeded = 6122,
    FloorNotMet = 6123,
    RaisedOverflow = 6124,
    SurplusExceeded = 6125,
    NoLegsExecuted = 6126,
    IncompleteBatch = 6127,
    CompleteTargetNotMet = 6128,
    SequenceOverflow = 6129,
}
