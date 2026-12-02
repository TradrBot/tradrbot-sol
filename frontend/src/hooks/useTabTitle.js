import { useEffect } from "react";
import { setTabPrice } from "@/lib/tabBot";

// The tab shows the watched market's price like a ticker. While hidden, tabBot blinks it with the bot's line.
export function useTabTitle(symbol, price) {
  const coin = symbol.replace("-PERP", "");

  useEffect(() => {
    if (!Number.isFinite(price)) {
      setTabPrice(coin, `${coin} · TradrBot`);
      return;
    }
    const digits = price < 1 ? 4 : 2;
    const formatted = price.toLocaleString("en-US", {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
    setTabPrice(coin, `${formatted} ${coin} · TradrBot`);
  }, [price, coin]);
}
