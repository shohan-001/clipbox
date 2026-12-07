import { Suspense } from "react";
import { notFound } from "next/navigation";
import { ClipboardApp } from "@/components/ClipboardApp";

async function LiveRoomContent({
  params,
}: {
  params: Promise<{ room: string }>;
}) {
  const { room } = await params;
  if (!/^\d{6}$/.test(room)) {
    notFound();
  }
  return <ClipboardApp initialTab="live" initialRoomCode={room} />;
}

export default function LiveRoomPage({ params }: PageProps<"/live/[room]">) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-surface text-sm text-ink-muted">
          Connecting to live room...
        </div>
      }
    >
      <LiveRoomContent params={params} />
    </Suspense>
  );
}
