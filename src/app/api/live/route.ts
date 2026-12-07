import { NextResponse } from "next/server";
import { createLiveRoom } from "@/lib/live-signaling";

export async function POST(request: Request) {
  try {
    const body = (await request.json().catch(() => ({}))) as {
      hostName?: string;
    };
    const created = await createLiveRoom(
      typeof body?.hostName === "string" ? body.hostName : undefined
    );
    return NextResponse.json(created, {
      status: 201,
      headers: {
        "Cache-Control": "no-store",
      },
    });
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Could not start live room.";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
