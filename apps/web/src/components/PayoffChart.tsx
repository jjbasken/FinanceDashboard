import { addMonths, formatCents, formatMonth, type Payoff } from "@fd/shared";
import { CartesianGrid, ComposedChart, Line, ResponsiveContainer, Tooltip, XAxis, YAxis } from "recharts";
import { compact, NEUTRAL, SERIES } from "./InvestmentCharts";

const LINES = [
  { key: "normal", label: "Normal payoff", color: NEUTRAL, dash: "4 4" },
  { key: "current", label: "What you pay now", color: SERIES[0], dash: undefined },
  { key: "whatIf", label: "What if", color: SERIES[1], dash: undefined },
] as const;

type Key = (typeof LINES)[number]["key"];
type Point = { month: string } & Partial<Record<Key, number>>;

function PayoffTooltip(props: { active?: boolean; payload?: { payload: Point }[] }) {
  const p = props.payload?.[0]?.payload;
  if (!props.active || !p) return null;
  return (
    <div className="viz-tooltip">
      <div className="viz-tooltip-title">{formatMonth(p.month)}</div>
      {LINES.filter((l) => p[l.key] !== undefined).map((l) => (
        <div key={l.key} className="viz-tooltip-row">
          <span
            className={l.dash ? "swatch dashed" : "swatch"}
            style={l.dash ? undefined : { background: l.color }}
          />
          <span>{l.label}</span>
          <strong>{formatCents(p[l.key]! * 100)}</strong>
        </div>
      ))}
    </div>
  );
}

/** What's owed each month until payoff. A payment that never pays the loan off has no line. */
export function PayoffChart(props: { month: string } & Record<Key, Payoff | null>) {
  const shown = LINES.filter((l) => props[l.key]);
  const length = Math.max(0, ...shown.map((l) => props[l.key]!.balances.length));
  if (length < 2) return null;
  const data: Point[] = Array.from({ length }, (_, i) => {
    const point: Point = { month: addMonths(props.month, i) };
    for (const l of shown) {
      const balance = props[l.key]!.balances[i];
      if (balance !== undefined) point[l.key] = balance / 100;
    }
    return point;
  });
  // Long loans get a label each January, thinned to fit; short ones label months.
  const years = length > 48 ? data.filter((p) => p.month.endsWith("-01")).map((p) => p.month) : undefined;
  return (
    <figure className="viz" aria-label="Balance owed each month until payoff">
      <div className="viz-legend payoff-legend" aria-hidden>
        {shown.map((l) => (
          <span key={l.key}>
            <span
              className={l.dash ? "swatch dashed" : "swatch"}
              style={l.dash ? undefined : { background: l.color }}
            />{" "}
            {l.label}
          </span>
        ))}
      </div>
      <div className="viz-plot">
        <ResponsiveContainer width="100%" height={280}>
          <ComposedChart data={data} margin={{ top: 8, right: 12, bottom: 0, left: 0 }}>
            <CartesianGrid vertical={false} stroke="var(--viz-grid)" />
            <XAxis
              dataKey="month"
              ticks={years}
              tickFormatter={(m: string) => (years ? m.slice(0, 4) : formatMonth(m).replace(/^(\w{3})\w*/, "$1"))}
              stroke="var(--viz-axis)"
              tick={{ fill: "var(--viz-muted)", fontSize: 12 }}
              tickLine={false}
              minTickGap={40}
            />
            <YAxis
              tickFormatter={(v: number) => compact.format(v)}
              tick={{ fill: "var(--viz-muted)", fontSize: 12 }}
              axisLine={false}
              tickLine={false}
              width={64}
            />
            <Tooltip content={<PayoffTooltip />} cursor={{ stroke: "var(--viz-axis)" }} isAnimationActive={false} />
            {shown.map((l) => (
              <Line
                key={l.key}
                type="linear"
                dataKey={l.key}
                stroke={l.color}
                strokeWidth={2}
                strokeDasharray={l.dash}
                dot={false}
                activeDot={{ r: 4, strokeWidth: 2, stroke: "var(--surface)" }}
                isAnimationActive={false}
              />
            ))}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
    </figure>
  );
}
