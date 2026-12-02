import { useEffect, useRef, useState } from "react";
import { ChevronDown, Search, Star, X } from "lucide-react";
import { useTradingSession } from "@/hooks/useTradingSession";
import MarketIcon from "./MarketIcon";
import { previewPriceLabel } from "@/lib/pricesApi";
export default function MarketSelector() {
  const {
    markets,
    symbol,
    setSymbol,
    stats,
    livePrice,
    livePrices,
    favorites,
    toggleFavorite,
    marketStatus,
    ticks,
    quotes,
    dayStats = {},
  } = useTradingSession();
  const series = ticks[symbol] ?? [];
  const move = (series.at(-1)?.price ?? 0) - (series.at(-2)?.price ?? 0);
  // The 24h change shows once the price service has answered; never a placeholder figure.
  const showChange = stats.change24h != null;
  const status = marketStatus[symbol];
  const [open, setOpen] = useState(false);
  const root = useRef(null);
  const toggle = useRef(null);
  const market = markets.find((m) => m.symbol === symbol);
  useEffect(() => {
    if (!open) return;
    const dismiss = (e) => {
      if (e.type === "keydown") {
        if (e.key === "Escape") {
          setOpen(false);
          toggle.current?.focus();
        }
      } else if (!root.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [open]);
  return (
    <div className="hm-focus-market-strip pm-floating-market" ref={root}>
      <button
        ref={toggle}
        type="button"
        className="luna-btn pm-floating-market-toggle"
        aria-label={`Change market, ${symbol}`}
        aria-expanded={open}
        aria-controls="product-market-list"
        onClick={() => setOpen(!open)}
      >
        <span
          className="pm-floating-market-coin"
          style={{ color: market.color, background: market.color + "22" }}
        >
          <MarketIcon market={market} size={18} />
        </span>
        <span className="pm-floating-market-symbol">{symbol}</span>
        <strong
          key={livePrice}
          className={move > 0 ? "hm-flash-up" : move < 0 ? "hm-flash-down" : ""}
        >
          {Number.isFinite(livePrice)
            ? livePrice.toLocaleString("en-US", {
                minimumFractionDigits: livePrice < 1 ? 4 : 2,
                maximumFractionDigits: livePrice < 1 ? 4 : 2,
              })
            : "—"}
        </strong>
        {market.closed && (
          <span title={`Preview market: ${previewPriceLabel(quotes?.[symbol])}; not tradable`}>
            {status === "closed" ? "Market closed" : `Preview · ${previewPriceLabel(quotes?.[symbol])}`}
          </span>
        )}
        {showChange && (
          <span className={stats.change24h >= 0 ? "pm-up" : "pm-down"}>
            {stats.change24h >= 0 ? "+" : ""}
            {stats.change24h.toFixed(2)}%
          </span>
        )}
        <ChevronDown size={12} />
      </button>
      {open && (
        <MarketList
          markets={markets}
          symbol={symbol}
          livePrices={livePrices}
          dayStats={dayStats}
          quotes={quotes}
          marketStatus={marketStatus}
          favorites={favorites}
          toggleFavorite={toggleFavorite}
          onClose={() => {
            setOpen(false);
            toggle.current?.focus();
          }}
          onSelect={(next) => {
            setSymbol(next);
            setOpen(false);
            toggle.current?.focus();
          }}
        />
      )}
    </div>
  );
}

const fmtPrice = (p) =>
  !Number.isFinite(p)
    ? "—"
    : p.toLocaleString("en-US", { minimumFractionDigits: p < 1 ? 4 : 2, maximumFractionDigits: p < 1 ? 4 : 2 });

/** The market picker: search, All / Favorites, and one row per market (price, 24h change, state). Styles in tradrbot-app.css (.tb-mkt). */
function MarketList({ markets, symbol, livePrices, dayStats, quotes, marketStatus, favorites, toggleFavorite, onSelect, onClose }) {
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState("all");
  const q = search.trim().toLowerCase();
  const rows = markets
    .filter((m) => tab === "all" || favorites.includes(m.symbol))
    .filter((m) => !q || `${m.symbol} ${m.name}`.toLowerCase().includes(q))
    .toSorted((a, b) => Number(!!a.closed) - Number(!!b.closed));
  const stateOf = (m) => (!quotes?.[m.symbol] ? "soon" : marketStatus[m.symbol] === "closed" ? "closed" : m.closed ? "preview" : "live");
  const STATE = { live: "Live", preview: "Preview", closed: "Closed", soon: "Soon" };
  return (
    <div id="product-market-list" className="tb-mkt" role="region" aria-label="Choose a market">
      <div className="tb-mkt-top">
        <label className="tb-mkt-search">
          <Search size={15} />
          <input
            autoFocus
            aria-label="Search markets"
            placeholder="Search markets"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && rows[0] && onSelect(rows[0].symbol)}
          />
          {search && (
            <button type="button" aria-label="Clear search" onClick={() => setSearch("")}>
              <X size={13} />
            </button>
          )}
        </label>
        <button type="button" className="tb-mkt-close" aria-label="Close market selector" onClick={onClose}>
          <X size={16} />
        </button>
      </div>
      <div className="tb-mkt-tabs" role="tablist">
        {[["all", "All markets"], ["fav", "Favorites"]].map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} className={tab === k ? "is-on" : ""} onClick={() => setTab(k)}>
            {k === "fav" && <Star size={12} />}
            {label}
            <span>{k === "all" ? markets.length : favorites.length}</span>
          </button>
        ))}
      </div>
      <div className="tb-mkt-head">
        <span>Market</span>
        <span>Price / 24h</span>
      </div>
      <ul className="tb-mkt-list">
        {rows.map((m) => {
          const change = dayStats[m.symbol]?.change24h;
          const fav = favorites.includes(m.symbol);
          const state = stateOf(m);
          return (
            <li key={m.symbol} className={m.symbol === symbol ? "is-selected" : ""}>
              <button type="button" className="tb-mkt-row" aria-label={`Select ${m.symbol}`} onClick={() => onSelect(m.symbol)}>
                <span className="tb-mkt-coin" style={{ color: m.color, background: `${m.color}1f` }}>
                  <MarketIcon market={m} size={20} />
                </span>
                <span className="tb-mkt-name">
                  <strong>
                    {m.symbol.replace("-PERP", "")}
                    <small>-PERP</small>
                  </strong>
                  <span>
                    {m.name}
                    <em className={`tb-mkt-state is-${state}`}>{STATE[state]}</em>
                  </span>
                </span>
                <span className="tb-mkt-price">
                  <strong>{fmtPrice(livePrices[m.symbol])}</strong>
                  {change != null ? (
                    <span className={change >= 0 ? "is-up" : "is-down"}>
                      {change >= 0 ? "+" : ""}
                      {change.toFixed(2)}%
                    </span>
                  ) : (
                    <span>—</span>
                  )}
                </span>
              </button>
              <button
                type="button"
                className={`tb-mkt-fav ${fav ? "is-on" : ""}`}
                aria-label={`${fav ? "Remove" : "Add"} ${m.symbol} ${fav ? "from" : "to"} favorites`}
                aria-pressed={fav}
                onClick={() => toggleFavorite(m.symbol)}
              >
                <Star size={14} fill={fav ? "currentColor" : "none"} />
              </button>
            </li>
          );
        })}
      </ul>
      {rows.length === 0 && (
        <div className="tb-mkt-empty">{tab === "fav" && !q ? "Star a market to keep it here." : `No markets match “${search}”.`}</div>
      )}
    </div>
  );
}
