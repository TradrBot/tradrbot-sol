// Display metadata for the TradrBot markets (crypto only for now) (ticker, name, logo, colors, decimals). Prices, open interest, limits
// and volume come from the backend; nothing here is market data.
import { MARKET_IDS } from "./pricesApi.js";

const MARKETS = [
  { symbol: "BTC-PERP", name: "Bitcoin", glyph: "₿", coingeckoId: "bitcoin", color: "#F7931A", decimals: 2 },
  { symbol: "ETH-PERP", name: "Ethereum", glyph: "Ξ", coingeckoId: "ethereum", color: "#627EEA", decimals: 2 },
  { symbol: "SOL-PERP", name: "Solana", glyph: "◎", coingeckoId: "solana", color: "#9945FF", decimals: 2 },
].map((m) => ({ ...m, instrumentId: MARKET_IDS[m.symbol] }));

export function getMarkets() {
  return MARKETS;
}

export const marketBySymbol = (symbol) => MARKETS.find((m) => m.symbol === symbol);
export const instrumentIdFor = (symbol) => MARKET_IDS[symbol];
