"use client";

import { useCallback, useEffect, useState } from "react";
import { AuthGate } from "@/components/AuthGate";
import { Terminal, type TerminalSession } from "@/components/Terminal";
import { apiJson, getSessionHandle, setSessionHandle } from "@/lib/ui/apiClient";

type SessionPayload = { ok: boolean; session?: TerminalSession };

/**
 * Client shell that decides between the connect gate and the terminal.
 *
 * Session resolution order:
 *  1. a server-rendered cookie session (when the browser accepts the cookie), or
 *  2. an in-memory opaque handle issued at connect time (works where cookies are blocked).
 */
export function AppShell({ initialSession }: { initialSession: TerminalSession | null }) {
  const [session, setSession] = useState<TerminalSession | null>(initialSession);
  const [booting, setBooting] = useState(false);
  const [bootError, setBootError] = useState<string | null>(null);

  const refreshSession = useCallback(async () => {
    if (!getSessionHandle()) return;
    setBooting(true);
    try {
      const payload = await apiJson<SessionPayload>("/api/auth/session");
      if (payload.session?.authenticated && payload.session.valid) {
        setSession(payload.session);
        setBootError(null);
      } else {
        setSessionHandle(null);
        setSession(null);
      }
    } catch (error) {
      setBootError(error instanceof Error ? error.message : "Session could not be verified.");
    } finally {
      setBooting(false);
    }
  }, []);

  useEffect(() => {
    if (!session && getSessionHandle()) void refreshSession();
  }, [session, refreshSession]);

  const handleAuthenticated = useCallback(
    async (handle: string, view: TerminalSession) => {
      if (handle) setSessionHandle(handle);
      setSession(view);
    },
    [],
  );

  const handleDisconnect = useCallback(() => {
    setSessionHandle(null);
    setSession(null);
  }, []);

  if (session) {
    return <Terminal session={session} onDisconnect={handleDisconnect} />;
  }

  if (booting) {
    return (
      <main className="flex min-h-screen items-center justify-center">
        <div className="panel px-6 py-4 text-[12px] text-mist">Verifying engine session…</div>
      </main>
    );
  }

  return (
    <main className="min-h-screen py-4">
      {bootError ? (
        <div className="mx-auto mb-4 max-w-[1500px] px-4 text-[11px] text-resistance">{bootError}</div>
      ) : null}
      <AuthGate onAuthenticated={handleAuthenticated} />
    </main>
  );
}
