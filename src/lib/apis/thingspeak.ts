/**
 * Read stored ESP32 sensor readings back from the ThingSpeak cloud.
 *
 * The ESP32 firmware uploads every 20s to a ThingSpeak channel with this field layout:
 *   field1 = PM2.5 (µg/m³)   field2 = PM10 (µg/m³)   field3 = PM1.0 (µg/m³)
 *   field4 = NO2 (raw mV)    field5 = Temperature °C  field6 = Humidity %
 *   field7 = Pressure hPa
 *
 * Env:
 *   THINGSPEAK_CHANNEL_ID    numeric channel id
 *   THINGSPEAK_READ_API_KEY  read key (omit if the channel is public)
 */

const THINGSPEAK_API = "https://api.thingspeak.com";

export interface CloudReading {
  entryId: number;
  storedAt: string; // ISO time ThingSpeak stored the entry
  pm25: number | null;
  pm10: number | null;
  pm01: number | null;
  no2_mv: number | null;
  temperature: number | null;
  humidity: number | null;
  pressure: number | null;
}

export interface CloudFeed {
  provider: "ThingSpeak";
  channel: {
    id: number;
    name: string;
    totalEntries: number;
    lastUpdated: string | null;
    publicUrl: string;
  };
  readings: CloudReading[]; // oldest -> newest
  fetchedAt: string;
}

interface ThingSpeakFeedResponse {
  channel: {
    id: number;
    name: string;
    updated_at?: string;
    last_entry_id?: number | null;
  };
  feeds: Array<Record<string, string | number | null> & { created_at: string; entry_id: number }>;
}

function num(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export class CloudConfigError extends Error {}

export async function fetchCloudReadings(results = 50): Promise<CloudFeed> {
  const channelId = process.env.THINGSPEAK_CHANNEL_ID;
  const readKey = process.env.THINGSPEAK_READ_API_KEY;
  if (!channelId) {
    throw new CloudConfigError(
      "THINGSPEAK_CHANNEL_ID is not set. Add it (and THINGSPEAK_READ_API_KEY) to .env."
    );
  }

  const params = new URLSearchParams({ results: String(Math.min(Math.max(results, 1), 8000)) });
  if (readKey) params.set("api_key", readKey);

  const res = await fetch(`${THINGSPEAK_API}/channels/${encodeURIComponent(channelId)}/feeds.json?${params}`, {
    signal: AbortSignal.timeout(8000),
    cache: "no-store",
  });
  if (!res.ok) {
    throw new Error(`ThingSpeak responded ${res.status}. Check the channel id / read key.`);
  }
  const data = (await res.json()) as ThingSpeakFeedResponse | -1;
  // ThingSpeak returns the literal -1 for a private channel without a valid key
  if (data === -1 || !data?.channel) {
    throw new Error("ThingSpeak refused access. Check THINGSPEAK_READ_API_KEY.");
  }

  const readings: CloudReading[] = (data.feeds ?? []).map((f) => ({
    entryId: f.entry_id,
    storedAt: f.created_at,
    pm25: num(f.field1),
    pm10: num(f.field2),
    pm01: num(f.field3),
    no2_mv: num(f.field4),
    temperature: num(f.field5),
    humidity: num(f.field6),
    pressure: num(f.field7),
  }));

  return {
    provider: "ThingSpeak",
    channel: {
      id: data.channel.id,
      name: data.channel.name,
      totalEntries: data.channel.last_entry_id ?? readings.length,
      lastUpdated: readings.at(-1)?.storedAt ?? data.channel.updated_at ?? null,
      publicUrl: `https://thingspeak.com/channels/${data.channel.id}`,
    },
    readings,
    fetchedAt: new Date().toISOString(),
  };
}
