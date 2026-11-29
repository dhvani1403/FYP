/**
 * PM2.5 forecasting for any location with a gradient-boosted tree model.
 *
 * Pipeline (runs per request, ~1s):
 *   1. Fetch ~31 days of hourly PM2.5 (Open-Meteo Air Quality, CAMS) and hourly
 *      weather (Open-Meteo) for the location, plus the next 3 days of weather forecast.
 *   2. Build features: recent PM2.5 lags, 24h rolling mean, time of day, and weather.
 *   3. Backtest: train on everything except the last 48 observed hours, forecast
 *      those 48 hours recursively, and compare with naive baselines.
 *   4. Retrain on all observed hours and forecast the next 48 hours recursively
 *      (each predicted hour becomes a lag feature for the next one).
 *
 * Only past PM2.5 is used for training/inputs; the provider's own future PM2.5
 * forecast is never used, so the forecast comes from our model alone.
 */

import { GradientBoostingRegressor } from "./gradient-boosting";
import { pm25ToAqi, interpretAqi } from "@/lib/utils";

const PAST_DAYS = 31;
const BACKTEST_HOURS = 48;
const LAGS = [1, 2, 3, 6, 12, 24];
const MIN_HISTORY = 24; // need 24h of history to build lag features

const WEATHER_VARS = [
  "temperature_2m",
  "relative_humidity_2m",
  "wind_speed_10m",
  "wind_direction_10m",
  "surface_pressure",
  "precipitation",
  "boundary_layer_height",
] as const;

export const FEATURE_NAMES = [
  ...LAGS.map((l) => `PM2.5 ${l}h ago`),
  "PM2.5 24h mean",
  "Hour of day (sin)",
  "Hour of day (cos)",
  "Temperature",
  "Humidity",
  "Wind speed",
  "Wind east-west",
  "Wind north-south",
  "Pressure",
  "Precipitation",
  "Boundary layer height",
];

const MODEL_OPTS = { nEstimators: 200, learningRate: 0.05, maxDepth: 3, minSamplesLeaf: 8, subsample: 0.8 };

export interface ForecastPoint {
  time: string; // local time at the location, "YYYY-MM-DDTHH:00"
  pm25: number;
  aqi: number | null;
}

export interface Pm25Forecast {
  location: { lat: number; lon: number; timezone: string };
  generatedAt: string;
  lastObservedTime: string;
  history: { time: string; pm25: number }[]; // last 72 observed hours
  forecast: ForecastPoint[];
  peak: (ForecastPoint & { label: string; color: string }) | null;
  backtest: {
    hours: number;
    mae: number;
    rmse: number;
    baselines: { name: string; mae: number }[];
    points: { time: string; actual: number; predicted: number }[];
  };
  model: {
    type: string;
    trees: number;
    maxDepth: number;
    learningRate: number;
    trainingRows: number;
    trainingFrom: string;
    trainingTo: string;
    dataSource: string;
  };
  featureImportance: { feature: string; importance: number }[];
}

interface Series {
  time: string[];
  pm25: (number | null)[];
  weather: Record<(typeof WEATHER_VARS)[number], (number | null)[]>;
  utcOffsetSeconds: number;
  timezone: string;
}

async function fetchJson(url: string) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000), cache: "no-store" });
  if (!res.ok) throw new Error(`Open-Meteo request failed (${res.status})`);
  return res.json();
}

async function fetchSeries(lat: number, lon: number): Promise<Series> {
  const common = `latitude=${lat}&longitude=${lon}&past_days=${PAST_DAYS}&forecast_days=3&timezone=auto`;
  const [aq, wx] = await Promise.all([
    fetchJson(`https://air-quality-api.open-meteo.com/v1/air-quality?${common}&hourly=pm2_5`),
    fetchJson(`https://api.open-meteo.com/v1/forecast?${common}&hourly=${WEATHER_VARS.join(",")}`),
  ]);

  // Align weather to the air-quality timeline by timestamp
  const wxIndex = new Map<string, number>();
  (wx.hourly.time as string[]).forEach((t, i) => wxIndex.set(t, i));
  const time = aq.hourly.time as string[];
  const weather = {} as Series["weather"];
  for (const v of WEATHER_VARS) {
    weather[v] = time.map((t) => {
      const i = wxIndex.get(t);
      return i == null ? null : (wx.hourly[v][i] as number | null);
    });
  }

  return {
    time,
    pm25: aq.hourly.pm2_5 as (number | null)[],
    weather,
    utcOffsetSeconds: aq.utc_offset_seconds ?? 0,
    timezone: aq.timezone ?? "GMT",
  };
}

/** Feature vector for hour i, using `pm` for PM2.5 values (actual or predicted). */
function features(s: Series, pm: number[], i: number): number[] | null {
  const row: number[] = [];
  for (const l of LAGS) {
    const v = pm[i - l];
    if (v == null || !Number.isFinite(v)) return null;
    row.push(v);
  }
  let sum = 0;
  for (let k = 1; k <= 24; k++) sum += pm[i - k];
  row.push(sum / 24);

  const hour = Number(s.time[i].slice(11, 13));
  row.push(Math.sin((2 * Math.PI * hour) / 24), Math.cos((2 * Math.PI * hour) / 24));

  const w = (v: (typeof WEATHER_VARS)[number]) => s.weather[v][i];
  const temp = w("temperature_2m");
  const rh = w("relative_humidity_2m");
  const ws = w("wind_speed_10m");
  const wd = w("wind_direction_10m");
  const pres = w("surface_pressure");
  const precip = w("precipitation");
  const blh = w("boundary_layer_height");
  if ([temp, rh, ws, wd, pres, precip, blh].some((v) => v == null)) return null;

  const rad = ((wd as number) * Math.PI) / 180;
  row.push(
    temp as number,
    rh as number,
    ws as number,
    (ws as number) * Math.sin(rad),
    (ws as number) * Math.cos(rad),
    pres as number,
    precip as number,
    blh as number
  );
  return row;
}

function buildTrainingSet(s: Series, pm: number[], from: number, to: number) {
  const X: number[][] = [];
  const y: number[] = [];
  for (let i = Math.max(from, MIN_HISTORY); i <= to; i++) {
    const f = features(s, pm, i);
    if (f) {
      X.push(f);
      y.push(pm[i]);
    }
  }
  return { X, y };
}

/** Forecast hours (start..end] recursively, feeding predictions back in as lags. */
function recursiveForecast(
  model: GradientBoostingRegressor,
  s: Series,
  observed: number[],
  start: number,
  end: number
): number[] {
  const pm = observed.slice(0, start + 1);
  const out: number[] = [];
  for (let i = start + 1; i <= end; i++) {
    const f = features(s, pm, i);
    const p = f ? Math.max(0, model.predictOne(f)) : pm[i - 1];
    pm[i] = p;
    out.push(p);
  }
  return out;
}

const round1 = (v: number) => Math.round(v * 10) / 10;
const mae = (a: number[], b: number[]) => a.reduce((s, v, i) => s + Math.abs(v - b[i]), 0) / a.length;
const rmse = (a: number[], b: number[]) => Math.sqrt(a.reduce((s, v, i) => s + (v - b[i]) ** 2, 0) / a.length);

export async function forecastPm25(lat: number, lon: number, horizon = 48): Promise<Pm25Forecast> {
  const s = await fetchSeries(lat, lon);

  // Current hour at the location, in the same "YYYY-MM-DDTHH:00" format as the API
  const nowLocal = new Date(Date.now() + s.utcOffsetSeconds * 1000).toISOString().slice(0, 13) + ":00";
  let lastObs = -1;
  for (let i = 0; i < s.time.length; i++) {
    if (s.time[i] <= nowLocal && s.pm25[i] != null) lastObs = i;
  }
  if (lastObs < MIN_HISTORY + BACKTEST_HOURS + 72) {
    throw new Error("Not enough PM2.5 history for this location to train a model.");
  }

  // Observed series only (future PM2.5 from the provider is deliberately discarded).
  // Fill rare gaps with the previous value so lag features stay defined.
  const observed: number[] = [];
  for (let i = 0; i <= lastObs; i++) {
    const v = s.pm25[i];
    observed.push(v != null ? v : (observed[i - 1] ?? 0));
  }

  // ---- Backtest on the last 48 observed hours ----
  const cutoff = lastObs - BACKTEST_HOURS;
  const btTrain = buildTrainingSet(s, observed, 0, cutoff);
  const btModel = new GradientBoostingRegressor(MODEL_OPTS).fit(btTrain.X, btTrain.y);
  const btPred = recursiveForecast(btModel, s, observed, cutoff, lastObs);
  const btActual = observed.slice(cutoff + 1, lastObs + 1);
  const persistence = btActual.map(() => observed[cutoff]);
  const yesterday = btActual.map((_, k) => observed[cutoff - 23 + (k % 24)]);

  // ---- Final model on all observed hours, forecast the future ----
  const train = buildTrainingSet(s, observed, 0, lastObs);
  const model = new GradientBoostingRegressor(MODEL_OPTS).fit(train.X, train.y);
  const end = Math.min(lastObs + horizon, s.time.length - 1);
  const preds = recursiveForecast(model, s, observed, lastObs, end);

  const forecast: ForecastPoint[] = preds.map((p, k) => ({
    time: s.time[lastObs + 1 + k],
    pm25: round1(p),
    aqi: pm25ToAqi(p),
  }));

  const peakPoint = forecast.reduce<ForecastPoint | null>((best, p) => (!best || p.pm25 > best.pm25 ? p : best), null);
  const peakInfo = peakPoint ? interpretAqi(peakPoint.aqi) : null;

  const importance = model.featureImportance();
  const firstTrainIdx = s.time.findIndex((_, i) => i >= MIN_HISTORY);

  return {
    location: { lat, lon, timezone: s.timezone },
    generatedAt: new Date().toISOString(),
    lastObservedTime: s.time[lastObs],
    history: observed.slice(-72).map((v, k) => ({ time: s.time[lastObs - 71 + k], pm25: round1(v) })),
    forecast,
    peak: peakPoint && peakInfo ? { ...peakPoint, label: peakInfo.label, color: peakInfo.color } : null,
    backtest: {
      hours: BACKTEST_HOURS,
      mae: round1(mae(btPred, btActual)),
      rmse: round1(rmse(btPred, btActual)),
      baselines: [
        { name: "Same as last hour", mae: round1(mae(persistence, btActual)) },
        { name: "Same as yesterday", mae: round1(mae(yesterday, btActual)) },
      ],
      points: btActual.map((a, k) => ({ time: s.time[cutoff + 1 + k], actual: round1(a), predicted: round1(btPred[k]) })),
    },
    model: {
      type: "Gradient-boosted regression trees",
      trees: MODEL_OPTS.nEstimators,
      maxDepth: MODEL_OPTS.maxDepth,
      learningRate: MODEL_OPTS.learningRate,
      trainingRows: train.X.length,
      trainingFrom: s.time[firstTrainIdx],
      trainingTo: s.time[lastObs],
      dataSource: "Open-Meteo (CAMS hourly PM2.5 + weather)",
    },
    featureImportance: FEATURE_NAMES.map((feature, i) => ({ feature, importance: importance[i] }))
      .sort((a, b) => b.importance - a.importance),
  };
}
