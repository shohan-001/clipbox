import { Suspense } from "react";
import { notFound } from "next/navigation";
import { ClipboardApp } from "@/components/ClipboardApp";

async function CodePageContent({
  params,
}: {
  params: Promise<{ code: string }>;
}) {
  const { code } = await params;
  if (!/^\d{6}$/.test(code)) {
    notFound();
  }
  return <ClipboardApp initialTab="retrieve" initialCode={code} />;
}

export default function CodePage({ params }: PageProps<"/[code]">) {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-surface text-sm text-ink-muted">
          Loading retrieval view...
        </div>
      }
    >
      <CodePageContent params={params} />
    </Suspense>
  );
}
