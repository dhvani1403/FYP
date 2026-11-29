"use client";

import { useCallback, useEffect, useState } from "react";
import { Cloud, RefreshCw, AlertCircle, ExternalLink, Database } from "lucide-react";
import { formatDistanceToNow } from "date-fns";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";

/**
 * Sensor readings retrieved from the cloud (ThingSpeak), not from the device.
 * ESP32 → ThingSpeak (every 20s) → /api/cloud/sensor → this panel.
 * Keeps showing stored history even when the ESP32 is switched off.
 */

const REFRESH_MS = 20000;
const TABLE_ROWS = 8;

interface CloudReading {
  entryId: number;
  storedAt: string;
  pm25: number | null;
  pm10: number | null;
  pm01: number | null;
  no2_mv: number | null;
  temperature: number | null;
  humidity: number | null;
  pressure: number | null;
}

interface CloudResponse {
  provider: string;
  channel: { id: number; name: string; totalEntries: number; lastUpdated: string | null; publicUrl: string };
  readings: CloudReading[];
  latest: CloudReading | null;
  aqi: { value: number | null; label: string; color: string };
  fetchedAt: string;
}

function fmt(v: number | null | undefined, digits = 0): string {
  return v == null ? "—" : v.toFixed(digits);
}

export function CloudSensorSection() {
  const [data, setData] = useState<CloudResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [, setTick] = useState(0); // re-render so "x seconds ago" stays fresh

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/cloud/sensor?results=60", { cache: "no-store" });
      const json = await res.json();
      if (!res.ok) throw new Error(json.error ?? "Could not load cloud data");
      setData(json);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not load cloud data");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    load();
    const refresh = setInterval(load, REFRESH_MS);
    const tick = setInterval(() => setTick((t) => t + 1), 5000);
    return () => {
      clearInterval(refresh);
      clearInterval(tick);
    };
  }, [load]);

  const latest = data?.latest ?? null;
  const chartData = (data?.readings ?? []).map((r) => ({
    t: new Date(r.storedAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }),
    pm25: r.pm25,
    pm10: r.pm10,
  }));
  const recent = [...(data?.readings ?? [])].reverse().slice(0, TABLE_ROWS);

  return (
    <div className="rounded-xl bg-[hsl(var(--card))] border border-[hsl(var(--border))] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex items-center gap-2">
          <Cloud className="w-5 h-5 text-sky-400" />
          <span className="font-medium">Cloud Storage: ThingSpeak</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-2 text-xs px-2.5 py-1 rounded-full bg-sky-500/10 text-sky-300 border border-sky-500/30">
            <Database className="w-3.5 h-3.5" />
            Retrieved from cloud
          </span>
          <button
            type="button"
            onClick={load}
            className="p-1.5 rounded-lg hover:bg-[hsl(var(--muted))]"
            title="Refresh from cloud"
          >
            <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {error && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <AlertCircle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          <div>
            <p>{error}</p>
            <p className="text-xs text-muted-foreground mt-1">
              Set THINGSPEAK_CHANNEL_ID and THINGSPEAK_READ_API_KEY in .env, and
              THINGSPEAK_WRITE_KEY in the ESP32&apos;s secrets.h.
            </p>
          </div>
        </div>
      )}

      {loading && !data && <p className="text-sm text-muted-foreground">Loading from cloud…</p>}

      {data && (
        <>
          {/* Channel / storage facts */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-4 text-sm">
            <Fact label="Channel" value={`${data.channel.name} (#${data.channel.id})`} />
            <Fact label="Records stored" value={data.channel.totalEntries.toLocaleString()} />
            <Fact
              label="Last stored"
              value={
                data.channel.lastUpdated
                  ? formatDistanceToNow(new Date(data.channel.lastUpdated), { addSuffix: true })
                  : "—"
              }
            />
            <Fact label="Fetched from cloud" value={new Date(data.fetchedAt).toLocaleTimeString()} />
          </div>

          {/* Latest stored reading */}
          {latest ? (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
              <div
                className="p-3 rounded-lg border-2"
                style={{ borderColor: `${data.aqi.color}50`, backgroundColor: `${data.aqi.color}15` }}
              >
                <p className="text-xs text-muted-foreground">AQI (latest stored)</p>
                <p className="text-2xl font-bold" style={{ color: data.aqi.color }}>
                  {data.aqi.value ?? "—"}
                </p>
                <p className="text-xs mt-0.5">{data.aqi.label}</p>
              </div>
              <Metric label="PM2.5" value={fmt(latest.pm25)} unit="µg/m³" />
              <Metric label="PM10" value={fmt(latest.pm10)} unit="µg/m³" />
              <Metric label="PM1.0" value={fmt(latest.pm01)} unit="µg/m³" />
              <Metric label="NO₂ (raw)" value={fmt(latest.no2_mv)} unit="mV" />
              <Metric label="Temperature" value={fmt(latest.temperature, 1)} unit="°C" />
              <Metric label="Humidity" value={fmt(latest.humidity, 1)} unit="%" />
              <Metric label="Pressure" value={fmt(latest.pressure, 1)} unit="hPa" />
            </div>
          ) : (
            <p className="text-sm text-muted-foreground">
              The channel exists but has no records yet. Power on the ESP32 and wait ~20s.
            </p>
          )}

          {chartData.length > 1 && (
            <div className="mt-4 h-52">
              <ResponsiveContainer width="100%" height="100%">
                <LineChart data={chartData} margin={{ top: 8, right: 8, left: -16, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="hsl(var(--border))" />
                  <XAxis dataKey="t" tick={{ fontSize: 11 }} minTickGap={40} stroke="hsl(var(--muted-foreground))" />
                  <YAxis tick={{ fontSize: 11 }} stroke="hsl(var(--muted-foreground))" />
                  <Tooltip
                    contentStyle={{
                      background: "hsl(var(--card))",
                      border: "1px solid hsl(var(--border))",
                      borderRadius: 8,
                      fontSize: 12,
                    }}
                  />
                  <Line type="monotone" dataKey="pm25" name="PM2.5" stroke="#38bdf8" dot={false} strokeWidth={2} isAnimationActive={false} />
                  <Line type="monotone" dataKey="pm10" name="PM10" stroke="#a78bfa" dot={false} strokeWidth={1.5} isAnimationActive={false} />
                </LineChart>
              </ResponsiveContainer>
            </div>
          )}

          {/* Raw stored records, newest first */}
          {recent.length > 0 && (
            <div className="mt-4 overflow-x-auto">
              <table className="w-full text-xs">
                <thead className="text-muted-foreground">
                  <tr className="text-left border-b border-[hsl(var(--border))]">
                    <th className="py-1.5 pr-3 font-medium">Entry #</th>
                    <th className="py-1.5 pr-3 font-medium">Stored at (cloud)</th>
                    <th className="py-1.5 pr-3 font-medium">PM2.5</th>
                    <th className="py-1.5 pr-3 font-medium">PM10</th>
                    <th className="py-1.5 pr-3 font-medium">NO₂ mV</th>
                    <th className="py-1.5 pr-3 font-medium">Temp °C</th>
                    <th className="py-1.5 font-medium">RH %</th>
                  </tr>
                </thead>
                <tbody>
                  {recent.map((r) => (
                    <tr key={r.entryId} className="border-b border-[hsl(var(--border))]/50">
                      <td className="py-1.5 pr-3 font-mono">{r.entryId}</td>
                      <td className="py-1.5 pr-3">{new Date(r.storedAt).toLocaleString()}</td>
                      <td className="py-1.5 pr-3">{fmt(r.pm25)}</td>
                      <td className="py-1.5 pr-3">{fmt(r.pm10)}</td>
                      <td className="py-1.5 pr-3">{fmt(r.no2_mv)}</td>
                      <td className="py-1.5 pr-3">{fmt(r.temperature, 1)}</td>
                      <td className="py-1.5">{fmt(r.humidity, 1)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          <div className="flex flex-wrap items-center gap-3 mt-3 text-xs text-muted-foreground">
            <span>Flow: ESP32 → ThingSpeak cloud (every 20s) → AQInsights</span>
            <a
              href={data.channel.publicUrl}
              target="_blank"
              rel="noreferrer"
              className="ml-auto inline-flex items-center gap-1 text-sky-400 hover:underline"
            >
              View channel on ThingSpeak <ExternalLink className="w-3 h-3" />
            </a>
          </div>
        </>
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div className="p-2.5 rounded-lg border border-[hsl(var(--border))]">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="font-medium truncate" title={value}>{value}</p>
    </div>
  );
}

function Metric({ label, value, unit }: { label: string; value: string; unit: string }) {
  return (
    <div className="p-3 rounded-lg bg-[hsl(var(--muted))]">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="text-xl font-bold">
        {value}
        {value !== "—" && <span className="text-xs font-normal text-muted-foreground ml-1">{unit}</span>}
      </p>
    </div>
  );
}
