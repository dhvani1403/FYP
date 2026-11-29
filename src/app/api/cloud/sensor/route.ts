import { NextRequest, NextResponse } from "next/server";
import { fetchCloudReadings, CloudConfigError } from "@/lib/apis/thingspeak";
import { pm25ToAqi, interpretAqi } from "@/lib/utils";

export const dynamic = "force-dynamic";

/** GET /api/cloud/sensor?results=50 → sensor readings stored in the ThingSpeak cloud. */
export async function GET(req: NextRequest) {
  const results = Number(req.nextUrl.searchParams.get("results") ?? 50) || 50;
  try {
    const feed = await fetchCloudReadings(results);
    const latest = feed.readings.at(-1) ?? null;
    const aqiValue = pm25ToAqi(latest?.pm25);
    const aqi = interpretAqi(aqiValue);
    return NextResponse.json({
      ...feed,
      latest,
      aqi: { value: aqiValue, label: aqi.label, color: aqi.color },
    });
  } catch (err) {
    const status = err instanceof CloudConfigError ? 501 : 502;
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Cloud fetch failed" },
      { status }
    );
  }
}
