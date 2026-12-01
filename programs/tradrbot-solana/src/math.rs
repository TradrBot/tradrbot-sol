//! PnL / liquidation math, a line-by-line port of the EVM `PnLMath` library. Prices and ratios are WAD (1e18);
//! sizes are collateral units (6 decimals). Intermediate products use 256 bits like Solidity's `mulDiv`.
use crate::constants::{BPS, WAD};
use crate::error::ErrorCode;
use crate::state::ImpactParams;
use anchor_lang::prelude::*;

#[allow(clippy::all)]
mod u256 {
    uint::construct_uint! {
        pub struct U256(4);
    }
}
use u256::U256;

/// The `10^6` constant from Papertrade's impact formula (term2 denominator).
const REF_NOTIONAL_DIVISOR: u128 = 1_000_000;

fn to_u128(v: U256) -> Result<u128> {
    if v > U256::from(u128::MAX) {
        return err!(ErrorCode::MathOverflow);
    }
    Ok(v.as_u128())
}

/// floor(a * b / d)
pub fn mul_div(a: u128, b: u128, d: u128) -> Result<u128> {
    require!(d != 0, ErrorCode::MathOverflow);
    to_u128(U256::from(a) * U256::from(b) / U256::from(d))
}

/// ceil(a * b / d)
pub fn mul_div_ceil(a: u128, b: u128, d: u128) -> Result<u128> {
    require!(d != 0, ErrorCode::MathOverflow);
    let p = U256::from(a) * U256::from(b);
    let d = U256::from(d);
    let q = p / d;
    to_u128(if p % d == U256::zero() { q } else { q + U256::one() })
}

/// Distance from entry to the liquidation trigger, in price units. Trigger = zero-equity price moved `buffer_bps`
/// towards entry. Requires leverage * buffer_bps < BPS.
pub fn liquidation_distance(entry_price: u128, leverage: u128, buffer_bps: u128) -> Result<u128> {
    let zero_equity = entry_price / leverage;
    let buffer = mul_div_ceil(entry_price, buffer_bps, BPS)?;
    Ok(zero_equity.saturating_sub(buffer))
}

pub fn is_liquidatable(entry_price: u128, leverage: u128, buffer_bps: u128, is_long: bool, price: u128) -> Result<bool> {
    let dist = liquidation_distance(entry_price, leverage, buffer_bps)?;
    Ok(if is_long { price.saturating_add(dist) <= entry_price } else { price >= entry_price.saturating_add(dist) })
}

/// Settlement amounts for a voluntary close (no liquidation).
/// Returns (gain before the win fee, loss rounded up and capped at margin), both in collateral units.
pub fn settle(
    margin: u64,
    leverage: u16,
    entry_price: u128,
    exit_price: u128,
    is_long: bool,
    deadband_divisor: u32,
    impact: &ImpactParams,
) -> Result<(u64, u64)> {
    if exit_price == entry_price {
        return Ok((0, 0));
    }
    let up = exit_price > entry_price;
    let diff = if up { exit_price - entry_price } else { entry_price - exit_price };
    let notional = margin as u128 * leverage as u128;
    if up == is_long {
        let gain = winning_gain(notional, entry_price, diff, deadband_divisor as u128, impact)?;
        Ok((u64::try_from(gain).map_err(|_| error!(ErrorCode::MathOverflow))?, 0))
    } else {
        let loss = mul_div_ceil(notional, diff, entry_price)?.min(margin as u128);
        Ok((0, loss as u64))
    }
}

/// Gain measured as if the exit were `entry / deadband_divisor` less favourable, then impact-scaled.
pub fn winning_gain(notional: u128, entry_price: u128, diff: u128, deadband_divisor: u128, impact: &ImpactParams) -> Result<u128> {
    let band = entry_price / deadband_divisor;
    if diff <= band {
        return Ok(0);
    }
    let eff_diff = diff - band;
    let raw_gain = mul_div(notional, eff_diff, entry_price)?;
    let scale = impact_scale(mul_div(eff_diff, WAD, entry_price)?, impact)?;
    mul_div(raw_gain, scale, WAD)
}

/// scale = (1 - baseRate) / (1 + 1/(move*rateMultiplier) + refNotional/(1e6*move*positionMultiplier))
pub fn impact_scale(mv: u128, p: &ImpactParams) -> Result<u128> {
    if mv == 0 {
        return Ok(0);
    }
    let d1 = mul_div(mv, p.rate_multiplier, WAD)?;
    let d2 = mul_div(mv, p.position_multiplier, WAD)?;
    if d1 == 0 || d2 == 0 {
        return Ok(0);
    }
    let term1 = mul_div(WAD, WAD, d1)?;
    let denom2 = d2.checked_mul(REF_NOTIONAL_DIVISOR).ok_or(error!(ErrorCode::MathOverflow))?;
    let term2 = mul_div(p.reference_notional, WAD, denom2)?;
    let denom = WAD.checked_add(term1).and_then(|v| v.checked_add(term2)).ok_or(error!(ErrorCode::MathOverflow))?;
    mul_div(WAD - p.base_rate, WAD, denom)
}

/// Buffer snapshotted at open, clamped so the trigger always sits strictly before zero equity.
pub fn liq_buffer(position_buffer: u16, market_buffer: u16, leverage: u16) -> u128 {
    let b = if position_buffer != 0 { position_buffer } else { market_buffer } as u128;
    b.min((BPS - 1) / leverage as u128)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn impact() -> ImpactParams {
        ImpactParams {
            base_rate: WAD / 10,
            rate_multiplier: 15_000 * WAD,
            position_multiplier: 814_598 * WAD / 1000,
            reference_notional: 100_000 * WAD,
        }
    }

    #[test]
    fn liquidation_at_100x() {
        let entry = 60_000 * WAD;
        // 1/100 of entry minus a 5 bps buffer = 600 - 30 = 570
        assert_eq!(liquidation_distance(entry, 100, 5).unwrap(), 570 * WAD);
        assert!(is_liquidatable(entry, 100, 5, true, entry - 570 * WAD).unwrap());
        assert!(!is_liquidatable(entry, 100, 5, true, entry - 569 * WAD).unwrap());
        assert!(is_liquidatable(entry, 100, 5, false, entry + 570 * WAD).unwrap());
    }

    #[test]
    fn loss_is_rounded_up_and_capped() {
        let entry = 60_000 * WAD;
        // 10 margin x 100 = 1000 notional, -1% => -10 (capped at margin)
        let (g, l) = settle(10_000_000, 100, entry, entry * 99 / 100, true, 50_000, &impact()).unwrap();
        assert_eq!((g, l), (0, 10_000_000));
        let (g, l) = settle(10_000_000, 100, entry, entry - WAD, true, 50_000, &impact()).unwrap();
        assert_eq!(g, 0);
        assert_eq!(l, 16_667); // 1000e6 * 1 / 60000 = 16666.67 -> 16667
    }

    #[test]
    fn gain_is_below_raw_pnl() {
        let entry = 60_000 * WAD;
        let (g, l) = settle(10_000_000, 100, entry, entry * 101 / 100, true, 50_000, &impact()).unwrap();
        assert_eq!(l, 0);
        assert!(g > 0 && g < 10_000_000, "gain {g}");
    }

    #[test]
    fn huge_reference_notional_does_not_overflow() {
        let s = impact_scale(WAD / 100, &impact()).unwrap();
        assert!(s > 0 && s < WAD);
    }
}
