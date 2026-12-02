use anchor_lang::prelude::*;

#[error_code]
pub enum ErrorCode {
    #[msg("Not the executor (relayer)")]
    NotExecutor,
    #[msg("Not the admin")]
    NotAdmin,
    #[msg("Not the guardian")]
    NotGuardian,
    #[msg("Not the market keeper")]
    NotMarketKeeper,
    #[msg("Not the agent registrar")]
    NotAgentRegistrar,
    #[msg("Not the fee recipient")]
    NotFeeRecipient,
    #[msg("Invalid configuration")]
    InvalidConfig,
    #[msg("Signer is neither the user nor a valid session key")]
    InvalidSigner,
    #[msg("Intent expired or signed in the future")]
    IntentExpired,
    #[msg("Below the minimum")]
    BelowMinimum,
    #[msg("Insufficient balance")]
    InsufficientBalance,
    #[msg("Trading is paused")]
    TradingIsPaused,
    #[msg("Market not listed")]
    MarketNotListed,
    #[msg("Market is retired")]
    MarketIsRetired,
    #[msg("Invalid leverage")]
    InvalidLeverage,
    #[msg("Invalid size")]
    InvalidSize,
    #[msg("Open interest cap exceeded")]
    OiCapExceeded,
    #[msg("Price published before the intent was signed")]
    PriceTooOld,
    #[msg("Price is stale")]
    StalePrice,
    #[msg("Price confidence too wide")]
    PriceUncertain,
    #[msg("Price jumped too far since the last trade")]
    PriceJump,
    #[msg("Price limit exceeded")]
    PriceLimitExceeded,
    #[msg("Not the position owner")]
    NotPositionOwner,
    #[msg("Position is past its liquidation trigger")]
    PositionLiquidatable,
    #[msg("Position is not liquidatable")]
    NotLiquidatable,
    #[msg("Escape hatch not active")]
    EscapeNotActive,
    #[msg("Invalid price account")]
    InvalidPriceAccount,
    #[msg("Price feed does not match the market")]
    WrongPriceFeed,
    #[msg("Invalid session expiry")]
    InvalidExpiry,
    #[msg("Queue accounts do not match")]
    BadQueueAccounts,
    #[msg("Rewards round is not in the right state")]
    RoundState,
    #[msg("Already paid this round")]
    AlreadyPaid,
    #[msg("Over the round budget")]
    OverBudget,
    #[msg("Deposit first: the account is not activated")]
    NotActivated,
    #[msg("Session is still live")]
    SessionLive,
    #[msg("Math overflow")]
    MathOverflow,
    #[msg("Fair oracle signer not set")]
    OracleSignerNotSet,
    #[msg("Missing or invalid ed25519 signature of the price")]
    BadPriceSignature,
    #[msg("Price is dated in the future")]
    PriceFromFuture,
}
