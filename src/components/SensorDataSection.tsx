"use client";

import { useEffect, useRef, useState } from "react";
import { Cpu, RefreshCw, AlertCircle } from "lucide-react";
import {
  LineChart,
  Line,
  XAxis,
  YAxis,
  Tooltip,
  ResponsiveContainer,
  CartesianGrid,
} from "recharts";
import { pm25ToAqi, interpretAqi } from "@/lib/utils";

/**
 * Live data from the ESP32 node (firmware/esp32_air_quality).
 *
 * 1. Browser opens a WebSocket straight to ws://<sensor-ip>:81 → updates every ~1s.
 * 2. If that fails (sensor down, or this page is served over HTTPS where browsers
 *    block ws:// as mixed content), it falls back to polling /api/sensor, which
 *    fetches http://<sensor-ip>/data from the Next.js server.
 */

const DEFAULT_SENSOR_URL = process.env.NEXT_PUBLIC_SENSOR_URL ?? "http://172.20.10.2";
const WS_PORT = Number(process.env.NEXT_PUBLIC_SENSOR_WS_PORT ?? 81);
const POLL_MS = 5000;
const RECONNECT_MS = 5000;
const MAX_POINTS = 180; // ~3 min of 1s WebSocket samples
const STORAGE_KEY = "aqinsights.sensorUrl";

type Mode = "connecting" | "live" | "polling" | "offline";

interface Reading {
  pm01: number | null;
  pm25: number | null;
  pm10: number | null;
  no2_mv: number | null;
  pressure: number | null;
  temperature: number | null;
  humidity: number | null;
  receivedAt: number;
}

function num(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/** Accepts both the raw ESP32 WebSocket payload and the /api/sensor `sensor` object. */
function normalize(d: Record<string, unknown>): Reading {
  return {
    pm01: num(d.pm01),
    pm25: num(d.pm25),
    pm10: num(d.pm10),
    no2_mv: num(d.no2_mv),
    pressure: num(d.pressure ?? d.pres),
    temperature: num(d.temperature),
    humidity: num(d.humidity),
    receivedAt: Date.now(),
  };
}

function hostFromUrl(url: string): string | null {
  try {
    const withScheme = /^[a-z]+:\/\//i.test(url) ? url : `http://${url}`;
    return new URL(withScheme).hostname || null;
  } catch {
    return null;
  }
}

function fmt(v: number | null, digits = 0, unit = ""): string {
  return v == null ? "—" : `${v.toFixed(digits)}${unit}`;
}

const MODE_BADGE: Record<Mode, { label: string; dot: string }> = {
  connecting: { label: "Connecting…", dot: "bg-gray-400" },
  live: { label: "Live (WebSocket)", dot: "bg-emerald-500 animate-pulse" },
  polling: { label: "Polling via server", dot: "bg-amber-400" },
  offline: { label: "Offline", dot: "bg-red-500" },
};

export function SensorDataSection() {
  const [sensorUrl, setSensorUrl] = useState(DEFAULT_SENSOR_URL);
  const [draftUrl, setDraftUrl] = useState(DEFAULT_SENSOR_URL);
  const [reloadKey, setReloadKey] = useState(0);
  const [mode, setMode] = useState<Mode>("connecting");
  const [error, setError] = useState<string | null>(null);
  const [latest, setLatest] = useState<Reading | null>(null);
  const [history, setHistory] = useState<Reading[]>([]);
  const modeRef = useRef<Mode>("connecting");

  // Restore the last-used sensor address
  useEffect(() => {
    try {
      const saved = localStorage.getItem(STORAGE_KEY);
      if (saved) {
        setSensorUrl(saved);
        setDraftUrl(saved);
      }
    } catch {}
  }, []);

  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let pollInFlight = false;

    const updateMode = (m: Mode) => {
      modeRef.current = m;
      setMode(m);
    };

    const push = (r: Reading) => {
      setLatest(r);
      setHistory((h) => {
        const next = [...h, r];
        return next.length > MAX_POINTS ? next.slice(next.length - MAX_POINTS) : next;
      });
    };

    const poll = async () => {
      if (pollInFlight) return;
      pollInFlight = true;
      try {
        const res = await fetch(`/api/sensor?url=${encodeURIComponent(sensorUrl)}`, {
          cache: "no-store",
        });
        const json = await res.json();
        if (!res.ok) throw new Error(json.error ?? "Sensor unavailable");
        if (cancelled || modeRef.current === "live") return;
        push(normalize(json.sensor));
        updateMode("polling");
        setError(null);
      } catch (e) {
        if (cancelled || modeRef.current === "live") return;
        updateMode("offline");
        setError(e instanceof Error ? e.message : "Could not reach sensor");
      } finally {
        pollInFlight = false;
      }
    };

    const startPolling = () => {
      if (pollTimer) return;
      poll();
      pollTimer = setInterval(poll, POLL_MS);
    };
    const stopPolling = () => {
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = null;
    };

    const host = hostFromUrl(sensorUrl);

    const connect = () => {
      if (cancelled || !host) return;
      try {
        ws = new WebSocket(`ws://${host}:${WS_PORT}/`);
      } catch {
        startPolling();
        return;
      }
      ws.onopen = () => {
        if (cancelled) return;
        stopPolling();
        updateMode("live");
        setError(null);
      };
      ws.onmessage = (ev) => {
        try {
          push(normalize(JSON.parse(ev.data as string)));
        } catch {
          /* ignore malformed frames */
        }
      };
      // onerror is always followed by onclose, so reconnect logic lives here
      ws.onclose = () => {
        if (cancelled) return;
        ws = null;
        if (modeRef.current === "live") updateMode("connecting");
        startPolling();
        reconnectTimer = setTimeout(connect, RECONNECT_MS);
      };
    };

    updateMode("connecting");
    setError(null);
    setHistory([]);
    setLatest(null);

    // Poll once right away so data appears even while the WebSocket handshake is pending
    startPolling();
    // Browsers block ws:// from https:// pages; only the server proxy works there
    if (window.location.protocol !== "https:") connect();

    return () => {
      cancelled = true;
      stopPolling();
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (ws) {
        ws.onclose = null;
        ws.close();
      }
    };
  }, [sensorUrl, reloadKey]);

  const applyUrl = () => {
    const url = draftUrl.trim();
    if (!url) return;
    try {
      localStorage.setItem(STORAGE_KEY, url);
    } catch {}
    if (url === sensorUrl) setReloadKey((k) => k + 1);
    else setSensorUrl(url);
  };

  const aqiValue = pm25ToAqi(latest?.pm25);
  const aqi = interpretAqi(aqiValue);
  const badge = MODE_BADGE[mode];

  const chartData = history.map((r) => ({
    t: new Date(r.receivedAt).toLocaleTimeString([], { minute: "2-digit", second: "2-digit" }),
    pm25: r.pm25,
    pm10: r.pm10,
  }));

  return (
    <div className="rounded-xl bg-[hsl(var(--card))] border border-[hsl(var(--border))] p-4">
      <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
        <div className="flex items-center gap-2">
          <Cpu className="w-5 h-5 text-cyan-500" />
          <span className="font-medium">Live Sensor Data (ESP32)</span>
        </div>
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-2 text-xs px-2.5 py-1 rounded-full bg-[hsl(var(--muted))]">
            <span className={`w-2 h-2 rounded-full ${badge.dot}`} />
            {badge.label}
          </span>
          <button
            type="button"
            onClick={() => setReloadKey((k) => k + 1)}
            className="p-1.5 rounded-lg hover:bg-[hsl(var(--muted))]"
            title="Reconnect"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
        </div>
      </div>

      {error && !latest && (
        <div className="mb-4 flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 p-3 text-sm">
          <AlertCircle className="w-4 h-4 mt-0.5 text-amber-500 shrink-0" />
          <div>
            <p>{error}</p>
            <p className="text-xs text-muted-foreground mt-1">
              Check the ESP32 is powered, on the same Wi-Fi as this computer, and that the IP below
              matches the one printed on its Serial Monitor.
            </p>
          </div>
        </div>
      )}

      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        <div
          className="p-3 rounded-lg border-2"
          style={{ borderColor: `${aqi.color}50`, backgroundColor: `${aqi.color}15` }}
        >
          <p className="text-xs text-muted-foreground">AQI (from PM2.5)</p>
          <p className="text-2xl font-bold" style={{ color: aqi.color }}>
            {aqiValue ?? "—"}
          </p>
          <p className="text-xs mt-0.5">{aqi.label}</p>
        </div>
        <Metric label="PM2.5" value={fmt(latest?.pm25 ?? null)} unit="µg/m³" />
        <Metric label="PM10" value={fmt(latest?.pm10 ?? null)} unit="µg/m³" />
        <Metric label="PM1.0" value={fmt(latest?.pm01 ?? null)} unit="µg/m³" />
        <Metric label="NO₂ (raw)" value={fmt(latest?.no2_mv ?? null)} unit="mV" />
        <Metric label="Temperature" value={fmt(latest?.temperature ?? null, 1)} unit="°C" />
        <Metric label="Humidity" value={fmt(latest?.humidity ?? null, 1)} unit="%" />
        <Metric label="Pressure" value={fmt(latest?.pressure ?? null, 1)} unit="hPa" />
      </div>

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
              <Line type="monotone" dataKey="pm25" name="PM2.5" stroke="#22d3ee" dot={false} strokeWidth={2} isAnimationActive={false} />
              <Line type="monotone" dataKey="pm10" name="PM10" stroke="#a78bfa" dot={false} strokeWidth={1.5} isAnimationActive={false} />
            </LineChart>
          </ResponsiveContainer>
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 mt-4 text-xs text-muted-foreground">
        <label htmlFor="sensor-url">Sensor address</label>
        <input
          id="sensor-url"
          type="text"
          value={draftUrl}
          onChange={(e) => setDraftUrl(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && applyUrl()}
          placeholder="http://192.168.1.50"
          className="w-48 px-2 py-1 rounded border border-[hsl(var(--border))] bg-[hsl(var(--background))] text-[hsl(var(--foreground))]"
        />
        <button
          type="button"
          onClick={applyUrl}
          className="px-2.5 py-1 rounded bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))]"
        >
          Connect
        </button>
        {latest && (
          <span className="ml-auto">Updated: {new Date(latest.receivedAt).toLocaleTimeString()}</span>
        )}
      </div>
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
