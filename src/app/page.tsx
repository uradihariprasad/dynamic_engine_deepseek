import { getSessionView } from "@/lib/server/session";
import { AppShell } from "@/components/AppShell";
import type { TerminalSession } from "@/components/Terminal";

export const dynamic = "force-dynamic";

export default async function HomePage() {
  const view = await getSessionView();
  const initialSession: TerminalSession | null =
    view.authenticated && view.valid
      ? {
          authenticated: true,
          valid: true,
          profile: view.profile,
          createdAt: view.createdAt,
          lastValidatedAt: view.lastValidatedAt,
          expiresAt: view.expiresAt,
          tokenStorage: view.tokenStorage,
          reason: view.reason,
        }
      : null;
  return (
    <main className="min-h-screen">
      <AppShell initialSession={initialSession} />
    </main>
  );
}
