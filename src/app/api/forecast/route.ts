import { NextRequest, NextResponse } from "next/server";
import { forecastPm25, type Pm25Forecast } from "@/lib/ml/pm25-forecast";
import { getCached, setCache, buildCacheKey } from "@/lib/api-cache";

export const dynamic = "force-dynamic";

const CACHE_TTL_MS = 30 * 60 * 1000; // data is hourly; retrain at most every 30 min per place

/** GET /api/forecast?lat=19.07&lon=72.88&hours=48 → ML PM2.5 forecast for that location. */
export async function GET(req: NextRequest) {
  const lat = Number(req.nextUrl.searchParams.get("lat"));
  const lon = Number(req.nextUrl.searchParams.get("lon"));
  const hours = Math.min(Math.max(Number(req.nextUrl.searchParams.get("hours") ?? 48) || 48, 6), 48);

  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) {
    return NextResponse.json({ error: "Valid lat and lon are required" }, { status: 400 });
  }

  // ~1km grid so nearby searches share a trained model
  const key = buildCacheKey("pm25-forecast", { lat: lat.toFixed(2), lon: lon.toFixed(2), hours });
  const cached = getCached<Pm25Forecast>(key);
  if (cached) return NextResponse.json({ ...cached, cached: true });

  try {
    const result = await forecastPm25(Number(lat.toFixed(2)), Number(lon.toFixed(2)), hours);
    setCache(key, result, CACHE_TTL_MS);
    return NextResponse.json(result);
  } catch (err) {
    console.error("Forecast error:", err);
    return NextResponse.json(
      { error: err instanceof Error ? err.message : "Forecast failed" },
      { status: 502 }
    );
  }
}
