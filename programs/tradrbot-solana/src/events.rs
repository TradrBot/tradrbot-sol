use anchor_lang::prelude::*;
use anchor_lang::solana_program::{instruction::{AccountMeta, Instruction}, program::invoke_signed};

/// Emits events as self-CPIs (like `emit_cpi!`): they land in inner instructions, which can't be truncated or
/// pushed out of the logs by other instructions in the same transaction, so the indexer never misses one.
#[derive(Clone)]
pub struct Events<'info>(pub AccountInfo<'info>);

impl<'info> Events<'info> {
    pub fn emit<E: anchor_lang::Event>(&self, event: E) -> Result<()> {
        let data = [anchor_lang::event::EVENT_IX_TAG_LE, &event.data()].concat();
        let ix = Instruction::new_with_bytes(crate::ID, &data, vec![AccountMeta::new_readonly(*self.0.key, true)]);
        invoke_signed(&ix, &[self.0.clone()], &[&[b"__event_authority", &[crate::EVENT_AUTHORITY_AND_BUMP.1]]])?;
        Ok(())
    }
}

#[event]
pub struct Deposited {
    pub user: Pubkey,
    pub amount: u64,
    pub activation_fee: u64,
}

#[event]
pub struct Withdrawn {
    pub user: Pubkey,
    pub to: Pubkey,
    pub amount: u64,
}

#[event]
pub struct PositionOpened {
    pub position_id: u64,
    pub position: Pubkey, // the position's account (what closes and liquidations reference)
    pub user: Pubkey,
    pub market: u32,
    pub is_long: bool,
    pub margin: u64,
    pub leverage: u16,
    pub entry_price: u128,
    pub liq_buffer_bps: u16, // snapshotted at open: the trigger never moves with later config changes
    pub agent: bool,
}

#[event]
pub struct PositionClosed {
    pub position_id: u64,
    pub user: Pubkey,
    pub exit_price: u128,
    pub payout: u64,
    pub loss: u64,
    pub fee: u64,
}

#[event]
pub struct PositionLiquidated {
    pub position_id: u64,
    pub user: Pubkey,
    pub price: u128,
    pub margin: u64,
    pub fee: u64,
}

#[event]
pub struct HoldFeeCharged {
    pub position_id: u64,
    pub amount: u64,
}

#[event]
pub struct PayoutQueued {
    pub index: u64,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct DevFeeQueued {
    pub position_id: u64,
    pub amount: u64,
}

#[event]
pub struct QueuePaid {
    pub index: u64,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct PoolFunded {
    pub from: Pubkey,
    pub amount: u64,
}

#[event]
pub struct FeesClaimed {
    pub to: Pubkey,
    pub amount: u64,
    pub dev: bool,
    pub lp_excess: u64,
}

#[event]
pub struct SessionRegistered {
    pub user: Pubkey,
    pub key: Pubkey,
    pub expiry: i64,
}

#[event]
pub struct SessionRevoked {
    pub user: Pubkey,
    pub key: Pubkey,
}

#[event]
pub struct AllSessionsRevoked {
    pub user: Pubkey,
    pub epoch: u64,
}

#[event]
pub struct AgentKeySet {
    pub user: Pubkey,
    pub key: Pubkey,
    pub is_agent: bool,
}

#[event]
pub struct MarketListed {
    pub market: u32,
}

#[event]
pub struct MarketUpdated {
    pub market: u32,
}

#[event]
pub struct MarketRetired {
    pub market: u32,
    pub frozen_price: u128,
}

#[event]
pub struct ConfigUpdated {}

#[event]
pub struct Heartbeat {
    pub timestamp: i64,
}

#[event]
pub struct RewardsPushed {
    pub total: u64,
    pub to_points: u64,
    pub lp_excess: u64,
}

#[event]
pub struct RoundOpened {
    pub round: u64,
    pub window_start: i64,
    pub window_end: i64,
    pub budget: u64,
}

#[event]
pub struct RewardPaid {
    pub round: u64,
    pub user: Pubkey,
    pub amount: u64,
}

#[event]
pub struct RoundClosed {
    pub round: u64,
    pub paid: u64,
    pub returned: u64,
}
