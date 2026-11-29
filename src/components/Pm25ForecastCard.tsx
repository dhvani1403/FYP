"use client";

import { useEffect, useState } from "react";
import { BrainCircuit, AlertCircle } from "lucide-react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
  ReferenceLine,
  Legend,
} from "recharts";
import type { Pm25Forecast } from "@/lib/ml/pm25-forecast";

/** ML PM2.5 forecast (next 48h) for the searched location. */
export function Pm25ForecastCard({ lat, lon }: { lat: number; lon: number }) {
  const [data, setData] = useState<Pm25Forecast | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    fetch(`/api/forecast?lat=${lat}&lon=${lon}`)
      .then(async (res) => {
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? "Forecast failed");
        if (!cancelled) setData(json);
      })
      .catch((e) => !cancelled && setError(e instanceof Error ? e.message : "Forecast failed"))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [lat, lon]);

  const label = (t: string) => `${t.slice(8, 10)}/${t.slice(5, 7)} ${t.slice(11, 16)}`;

  // One series for actual, one for forecast; they meet at the last observed hour
  const chartData = data
    ? [
        ...data.history.map((h) => ({ t: label(h.time), actual: h.pm25, forecast: null as number | null })),
        ...data.forecast.map((f) => ({ t: label(f.time), actual: null as number | null, forecast: f.pm25 })),
      ]
    : [];
  if (data && data.history.length) {
    chartData[data.history.length - 1].forecast = data.history[data.history.length - 1].pm25;
  }

  return (
    <div className="rounded-xl bg-[hsl(var(--card))] border border-[hsl(var(--border))] p-4">
      <div className="flex items-center gap-2 mb-1">
        <BrainCircuit className="w-5 h-5 text-violet-400" />
        <span className="font-medium">PM2.5 Forecast: next 48 hours (ML)</span>
      </div>
      <p className="text-xs text-muted-foreground mb-4">
        Gradient-boosted trees trained on the last month of hourly PM2.5 and weather for this location.
      </p>

      {loading && <p className="text-sm text-muted-foreground">Training model and forecasting…</p>}

      {error && (
        <p className="flex items-center gap-2 text-sm text-amber-500">
          <AlertCircle className="w-4 h-4" /> {error}
        </p>
      )}

      {data && !loading && (
        <>
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 mb-4 text-sm">
            {data.peak && (
              <div className="p-3 rounded-lg border-2" style={{ borderColor: `${data.peak.color}50` }}>
                <p className="text-xs text-muted-foreground">Predicted peak</p>
                <p className="text-xl font-bold" style={{ color: data.peak.color }}>
                  {data.peak.pm25} <span className="text-xs font-normal">µg/m³</span>
                </p>
                <p className="text-xs">{label(data.peak.time)} · AQI {data.peak.aqi}</p>
              </div>
            )}
            <div className="p-3 rounded-lg bg-[hsl(var(--muted))]">
              <p className="text-xs text-muted-foreground">Model error (last {data.backtest.hours}h test)</p>
              <p className="text-xl font-bold">
                ±{data.backtest.mae} <span className="text-xs font-normal">µg/m³</span>
              </p>
              <p className="text-xs text-muted-foreground">
                {data.backtest.baselines.map((b) => `${b.name}: ±${b.mae}`).join(" · ")}
              </p>
            </div>
            <div className="p-3 rounded-lg bg-[hsl(var(--muted))]">
              <p className="text-xs text-muted-foreground">Top factors</p>
              <p className="text-xs mt-1">
                {data.featureImportance
                  .slice(0, 3)
                  .map((f) => `${f.feature} (${Math.round(f.importance * 100)}%)`)
                  .join(", ")}
              </p>
            </div>
          </div>

          <div className="h-56">
            <ResponsiveContainer width="100%" height="100%">
              <LineChart data={chartData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                <XAxis dataKey="t" tick={{ fontSize: 11 }} minTickGap={50} stroke="hsl(var(--muted-foreground))" />
                <YAxis tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                <Tooltip
                  contentStyle={{
                    background: "hsl(var(--card))",
                    border: "1px solid hsl(var(--border))",
                    borderRadius: 8,
                    fontSize: 12,
                  }}
                />
                <Legend wrapperStyle={{ fontSize: 12 }} />
                <ReferenceLine
                  x={label(data.lastObservedTime)}
                  stroke="hsl(var(--muted-foreground))"
                  strokeDasharray="4 4"
                  label={{ value: "now", fontSize: 11, fill: "hsl(var(--muted-foreground))" }}
                />
                <Line type="monotone" dataKey="actual" name="Actual PM2.5" stroke="#22d3ee" dot={false} strokeWidth={2} isAnimationActive={false} />
                <Line type="monotone" dataKey="forecast" name="Forecast" stroke="#a78bfa" dot={false} strokeWidth={2} strokeDasharray="6 4" isAnimationActive={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </>
      )}
    </div>
  );
}
