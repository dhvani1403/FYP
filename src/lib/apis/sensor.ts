/**
 * Fetch sensor data from the local IoT device (ESP32 air quality node).
 *
 * The ESP32 firmware (firmware/esp32_air_quality) exposes:
 *   GET /data  -> {"pm01","pm25","pm10","no2_mv","pres","temperature","humidity","ts"}
 *   WS  :81    -> same JSON pushed every second (used directly by the browser)
 *
 * This server-side fetcher is the fallback path used by /api/sensor and is
 * tolerant of other JSON shapes / HTML pages from different firmware.
 */

const SENSOR_BASE = process.env.SENSOR_URL ?? "http://172.20.10.2";

export interface SensorData {
  pm01: number | null;
  pm25: number | null;
  pm10: number | null;
  no2_mv: number | null;
  pressure: number | null;
  temperature: number | null;
  humidity: number | null;
  gas: number | null;
  lat: number | null;
  lon: number | null;
  raw: Record<string, unknown>;
  timestamp: string;
}

function extractNumber(val: unknown): number | null {
  if (val == null) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/** First finite number found among the given keys. */
function pick(obj: Record<string, unknown>, ...keys: string[]): number | null {
  for (const k of keys) {
    const n = extractNumber(obj[k]);
    if (n != null) return n;
  }
  return null;
}

function fromJson(obj: Record<string, unknown>): SensorData {
  // Device ts is epoch seconds once NTP syncs, else 0 -> use server time
  const ts = extractNumber(obj.ts);
  return {
    pm01: pick(obj, "pm01", "pm1", "pm1_0", "PM1_0"),
    pm25: pick(obj, "pm25", "pm2_5", "PM2_5", "pm2"),
    pm10: pick(obj, "pm10", "PM10"),
    no2_mv: pick(obj, "no2_mv", "no2"),
    pressure: pick(obj, "pressure", "pres", "Pressure"),
    temperature: pick(obj, "temperature", "temp", "Temperature", "Temp"),
    humidity: pick(obj, "humidity", "Humidity", "hum", "h"),
    gas: pick(obj, "gas", "Gas", "co2"),
    lat: pick(obj, "lat", "latitude"),
    lon: pick(obj, "lon", "longitude"),
    raw: obj,
    timestamp: (ts != null && ts > 1e9 ? new Date(ts * 1000) : new Date()).toISOString(),
  };
}

function scrapeFromHtml(html: string): SensorData | null {
  const num = (pattern: string): number | null => {
    const re = new RegExp(pattern + "\\s*[:=]\\s*([0-9.]+)", "i");
    const m = html.match(re);
    if (!m) return null;
    const n = parseFloat(m[1]);
    return Number.isFinite(n) ? n : null;
  };
  const pm25 = num("(?:pm2\\.?5|pm25|PM2_5)") ?? num("PM2.5");
  const temp = num("(?:temp(?:erature)?)");
  const hum = num("humidity");
  if (pm25 == null && temp == null && hum == null) return null;
  return {
    pm01: null,
    pm25,
    pm10: num("pm10"),
    no2_mv: null,
    pressure: num("pressure"),
    temperature: temp,
    humidity: hum,
    gas: num("gas"),
    lat: null,
    lon: null,
    raw: {},
    timestamp: new Date().toISOString(),
  };
}

const FALLBACK_BASES = ["http://127.0.0.1", "http://localhost"];
// /data first: that's the JSON endpoint on our ESP32 firmware. "/" serves HTML there.
const PATHS = ["/data", "/json", "/sensor", "/"];
const TIMEOUT_MS = 4000;

const UNREACHABLE = Symbol("unreachable");

export async function fetchSensorData(
  baseUrl: string = SENSOR_BASE
): Promise<SensorData | null> {
  const bases = Array.from(new Set([baseUrl.replace(/\/+$/, ""), ...FALLBACK_BASES]));
  for (const base of bases) {
    for (const path of PATHS) {
      const result = await tryFetch(`${base}${path}`);
      if (result === UNREACHABLE) break; // host is down: skip its other paths
      if (result) return result;
    }
  }
  return null;
}

async function tryFetch(url: string): Promise<SensorData | null | typeof UNREACHABLE> {
  let res: Response;
  try {
    res = await fetch(url, {
      signal: AbortSignal.timeout(TIMEOUT_MS),
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
  } catch {
    return UNREACHABLE;
  }
  if (!res.ok) return null;

  try {
    const text = await res.text();
    try {
      // Parse regardless of Content-Type (many microcontrollers don't set it)
      return fromJson(JSON.parse(text) as Record<string, unknown>);
    } catch {
      return scrapeFromHtml(text);
    }
  } catch {
    return null;
  }
}
