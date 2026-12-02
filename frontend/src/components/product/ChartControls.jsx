import { useEffect, useId, useRef, useState } from "react";
import { ChevronDown, Settings2 } from "lucide-react";

// Tick is the live view; the rest are the candle intervals the backend serves.
const TIMEFRAMES = ["tick", "1m", "5m", "15m", "1h", "4h", "1d"];
const timeframeLabel = (tf) => (tf === "tick" ? "Live" : tf);

export default function ChartControls({
  timeframe,
  onTimeframe,
  chartType,
  onChartType,
  volume,
  onVolume,
  rsi,
  onRsi,
  details,
  onDetails,
  children,
}) {
  const [open, setOpen] = useState(null);
  const root = useRef(null);
  const toolsButton = useRef(null);
  useEffect(() => {
    if (!open) return;
    const dismiss = (event) => {
      if (event.type === "keydown") {
        if (event.key !== "Escape") return;
        setOpen(null);
        toolsButton.current?.focus();
      } else if (!root.current?.contains(event.target)) setOpen(null);
    };
    document.addEventListener("pointerdown", dismiss);
    document.addEventListener("keydown", dismiss);
    return () => {
      document.removeEventListener("pointerdown", dismiss);
      document.removeEventListener("keydown", dismiss);
    };
  }, [open]);
  return (
    <div className="pm-chart-controls" ref={root}>
      {onTimeframe && (
        <div className="tb-tf" role="group" aria-label="Timeframe">
          {TIMEFRAMES.map((tf) => (
            <button key={tf} type="button" aria-pressed={tf === timeframe} onClick={() => onTimeframe(tf)}>
              {timeframeLabel(tf)}
            </button>
          ))}
        </div>
      )}
      <div className="pm-chart-control">
        <button
          ref={toolsButton}
          type="button"
          className="luna-btn pm-chart-control-toggle"
          aria-label="Chart settings"
          aria-expanded={open === "tools"}
          aria-controls="trade-chart-tools"
          onClick={() => setOpen(open === "tools" ? null : "tools")}
        >
          <Settings2 size={11} /> <span className="tb-chart-label">Chart</span> <ChevronDown size={11} />
        </button>
        {open === "tools" && (
          <div
            id="trade-chart-tools"
            className="pm-chart-menu pm-tools-menu"
            role="region"
            aria-label="Chart tools"
          >
            {onChartType && (
            <fieldset>
              <legend>Chart</legend>
              <div className="pm-chart-type-options" role="group" aria-label="Chart type">
                {[
                  ["candles", "Candles"],
                  ["line", "Line"],
                ].map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={chartType === value}
                    className={`luna-btn ${chartType === value ? "luna-btn-active" : ""}`}
                    onClick={() => onChartType(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <ToolOption
                label="Price details"
                description="Open, high, low and close of the candle under the cursor"
                checked={details}
                onChange={onDetails}
              />
              {onVolume && (
                <ToolOption
                  label="Volume"
                  description="TradrBot volume per candle: USDG notional opened"
                  checked={volume}
                  onChange={onVolume}
                />
              )}
              <ToolOption
                label="RSI (14)"
                description="Momentum from 0 to 100; above 70 is stretched, below 30 is washed out"
                checked={rsi}
                onChange={onRsi}
              />
            </fieldset>
            )}
            {children}
          </div>
        )}
      </div>
    </div>
  );
}

export function ToolOption({ label, description, checked, onChange }) {
  const id = useId();
  return (
    <label className="pm-chart-tool-option">
      <input
        type="checkbox"
        checked={checked}
        aria-describedby={description ? id : undefined}
        onChange={(event) => onChange(event.target.checked)}
      />
      <span>
        <b>{label}</b>
        {description && <small id={id}>{description}</small>}
      </span>
    </label>
  );
}
