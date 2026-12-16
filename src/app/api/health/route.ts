import { NextResponse, connection } from "next/server";
import { CLIPBOARD_CONFIG } from "@/lib/config";
import { getStorageStatus } from "@/lib/storage";

export async function GET() {
  await connection();
  return NextResponse.json(
    {
      ok: true,
      serverTime: Date.now(),
      storage: getStorageStatus(),
      config: {
        appName: CLIPBOARD_CONFIG.appName,
        defaultTtlSeconds: CLIPBOARD_CONFIG.defaultTtlSeconds,
        ttlOptions: CLIPBOARD_CONFIG.ttlOptions,
        limits: CLIPBOARD_CONFIG.limits,
        antiAbuse: {
          enablePow: CLIPBOARD_CONFIG.antiAbuse.enablePow,
          powLeadingZeros: CLIPBOARD_CONFIG.antiAbuse.powLeadingZeros,
          enableVdf: CLIPBOARD_CONFIG.antiAbuse.enableVdf,
          vdfIterations: CLIPBOARD_CONFIG.antiAbuse.vdfIterations,
        },
      },
    },
    {
      headers: {
        "Cache-Control": "no-store",
      },
    }
  );
}
