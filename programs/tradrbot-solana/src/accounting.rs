//! Settlement and the payout queue: the same rules as the EVM Exchange (`_payWin`, `_settleLoss`, `_enqueue`,
//! `_accrueFee`), over the `Config` buckets. Queue entries are PDAs ["queue", index] the caller passes in.
use crate::constants::{BPS, SEED_QUEUE};
use crate::error::ErrorCode;
use crate::events::*;
use crate::state::{Config, QueueEntry, UserAccount};
use anchor_lang::prelude::*;
use anchor_lang::system_program::{self, create_account, CreateAccount};
use anchor_lang::Discriminator;

pub fn add(a: u64, b: u64) -> Result<u64> {
    a.checked_add(b).ok_or(error!(ErrorCode::MathOverflow))
}
pub fn sub(a: u64, b: u64) -> Result<u64> {
    a.checked_sub(b).ok_or(error!(ErrorCode::MathOverflow))
}
fn as_i64(v: u64) -> Result<i64> {
    i64::try_from(v).map_err(|_| error!(ErrorCode::MathOverflow))
}

pub fn fee_of(amount: u64, bps: u16) -> u64 {
    (amount as u128 * bps as u128 / BPS) as u64
}

/// Half to stakers (rewards), half to the team.
pub fn accrue_fee(cfg: &mut Config, fee: u64) -> Result<()> {
    if fee == 0 {
        return Ok(());
    }
    let half = fee / 2;
    cfg.staker_fee_accrued = add(cfg.staker_fee_accrued, half)?;
    cfg.dev_fee_accrued = add(cfg.dev_fee_accrued, fee - half)?;
    Ok(())
}

pub fn credit(cfg: &mut Config, user: &mut UserAccount, amount: u64) -> Result<()> {
    if amount == 0 {
        return Ok(());
    }
    user.balance = add(user.balance, amount)?;
    cfg.total_balances = add(cfg.total_balances, amount)?;
    Ok(())
}

/// Where a close's queue entries go: up to two PDAs ["queue", position id, 0|1], created on demand (rent from `payer`).
pub struct QueueSlots<'a, 'info> {
    pub events: Events<'info>,
    pub position_id: u64,
    pub slots: Vec<&'a AccountInfo<'info>>,
    pub payer: &'a AccountInfo<'info>,
    pub system_program: &'a AccountInfo<'info>,
    pub program_id: &'a Pubkey,
    pub used: usize,
}

impl<'a, 'info> QueueSlots<'a, 'info> {
    fn enqueue(&mut self, cfg: &mut Config, user: Pubkey, amount: u64, queued_of_user: Option<&mut UserAccount>) -> Result<()> {
        let index = cfg.queue_tail;
        let k = [self.used as u8];
        let slot = *self.slots.get(self.used).ok_or(error!(ErrorCode::BadQueueAccounts))?;
        self.used += 1;
        let pid = self.position_id.to_le_bytes();
        let (expected, bump) = Pubkey::find_program_address(&[SEED_QUEUE, &pid, &k], self.program_id);
        require_keys_eq!(slot.key(), expected, ErrorCode::BadQueueAccounts);
        require!(slot.data_is_empty() && *slot.owner == system_program::ID, ErrorCode::BadQueueAccounts);

        let space = 8 + QueueEntry::INIT_SPACE;
        let rent = Rent::get()?.minimum_balance(space);
        let seeds: &[&[u8]] = &[SEED_QUEUE, &pid, &k, &[bump]];
        let signer: &[&[&[u8]]] = &[seeds];
        let sys = self.system_program.key();
        if slot.lamports() == 0 {
            create_account(CpiContext::new_with_signer(sys, CreateAccount { from: self.payer.clone(), to: slot.clone() }, signer), rent, space as u64, self.program_id)?;
        } else {
            // Someone sent lamports to the next slot's address to block the queue: top it up, then allocate + assign.
            let top_up = rent.saturating_sub(slot.lamports());
            if top_up > 0 {
                system_program::transfer(CpiContext::new(sys, system_program::Transfer { from: self.payer.clone(), to: slot.clone() }), top_up)?;
            }
            system_program::allocate(CpiContext::new_with_signer(sys, system_program::Allocate { account_to_allocate: slot.clone() }, signer), space as u64)?;
            system_program::assign(CpiContext::new_with_signer(sys, system_program::Assign { account_to_assign: slot.clone() }, signer), self.program_id)?;
        }
        let entry = QueueEntry { index, user, amount, rent_payer: self.payer.key(), bump };
        let mut data = slot.try_borrow_mut_data()?;
        data[..8].copy_from_slice(QueueEntry::DISCRIMINATOR);
        entry.serialize(&mut &mut data[8..])?;

        cfg.queue_tail = add(cfg.queue_tail, 1)?;
        cfg.total_queued = add(cfg.total_queued, amount)?;
        if let Some(u) = queued_of_user {
            u.queued = add(u.queued, amount)?;
        }
        self.events.emit(PayoutQueued { index, user, amount })?;
        Ok(())
    }
}

/// The pool can't pay a win in full: the team's half of its fee joins the line too.
fn queue_dev_fee(cfg: &mut Config, slots: &mut QueueSlots, position_id: u64, fee: u64) -> Result<()> {
    let dev_share = fee - fee / 2;
    if dev_share == 0 {
        return Ok(());
    }
    cfg.tracked_lp = cfg.tracked_lp.checked_sub(as_i64(dev_share)?).ok_or(error!(ErrorCode::MathOverflow))?;
    let dev = cfg.dev_fee_recipient;
    slots.enqueue(cfg, dev, dev_share, None)?;
    slots.events.emit(DevFeeQueued { position_id, amount: dev_share })?;
    Ok(())
}

/// Win fee comes off the gain. Paid from free LP cash only when the queue is empty; the rest is queued.
/// Returns (payout, fee paid).
pub fn pay_win(cfg: &mut Config, user: &mut UserAccount, slots: &mut QueueSlots, position_id: u64, gain: u64, fee_bps: u16) -> Result<(u64, u64)> {
    let fee = fee_of(gain, fee_bps);
    let payout = gain - fee;
    if payout == 0 {
        return Ok((0, 0));
    }
    cfg.tracked_lp = cfg.tracked_lp.checked_sub(as_i64(payout)?).ok_or(error!(ErrorCode::MathOverflow))?;
    let owner = user.owner;
    let mut fee_paid = 0;
    if cfg.queue_empty() {
        let mut cash = cfg.lp_cash;
        let paid = payout.min(cash);
        cash -= paid;
        credit(cfg, user, paid)?;
        let rem = payout - paid;
        if rem > 0 {
            cfg.lp_cash = cash;
            slots.enqueue(cfg, owner, rem, Some(user))?;
            queue_dev_fee(cfg, slots, position_id, fee)?;
            return Ok((payout, 0));
        } else if fee > 0 {
            fee_paid = cash.min(fee);
            cash -= fee_paid;
            cfg.tracked_lp = cfg.tracked_lp.checked_sub(as_i64(fee_paid)?).ok_or(error!(ErrorCode::MathOverflow))?;
            accrue_fee(cfg, fee_paid)?;
            cfg.lp_cash = cash;
            if fee_paid < fee {
                queue_dev_fee(cfg, slots, position_id, fee - fee_paid)?;
            }
            return Ok((payout, fee_paid));
        }
        cfg.lp_cash = cash;
    } else {
        slots.enqueue(cfg, owner, payout, Some(user))?;
        queue_dev_fee(cfg, slots, position_id, fee)?;
    }
    Ok((payout, fee_paid))
}

/// Loss / liquidation settlement. The refund (margin - loss) goes back; the loss minus its fee goes to the pool,
/// or to the side bucket for queued winners while the queue is active. Returns the fee.
pub fn settle_loss(cfg: &mut Config, user: &mut UserAccount, margin: u64, loss: u64, fee_bps: u16) -> Result<u64> {
    credit(cfg, user, sub(margin, loss)?)?;
    let fee = fee_of(loss, fee_bps);
    let advance = loss - fee;
    accrue_fee(cfg, fee)?;
    if cfg.queue_empty() {
        cfg.lp_cash = add(cfg.lp_cash, advance)?;
    } else {
        cfg.side_bucket = add(cfg.side_bucket, advance)?;
    }
    cfg.tracked_lp = cfg.tracked_lp.checked_add(as_i64(advance)?).ok_or(error!(ErrorCode::MathOverflow))?;
    Ok(fee)
}
