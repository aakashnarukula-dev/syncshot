import { useState, useEffect } from "react";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { CircleUserRound, Loader2, LogOut, SunMoon } from "lucide-react";
import { toast } from "sonner";
import type { User } from "firebase/auth";
import { Button } from "@/components/ui/button";
import { AppearanceControl } from "./AppearanceControl";
import { KeyboardShortcutManager } from "./KeyboardShortcutManager";
import { hasGoogleProvider, logout, startBrowserSignIn, watchAuth } from "@/lib/sync/firebase";

export function PreferencesPage() {
  const [account, setAccount] = useState<User | null>(null);
  const [loggingOut, setLoggingOut] = useState(false);

  useEffect(() => watchAuth(setAccount), []);

  async function handleLogout() {
    setLoggingOut(true);
    try {
      await logout();
      await emitTo("main", "preferences-logged-out");
      await getCurrentWindow().close();
    } catch (error) {
      console.error("Failed to log out:", error);
      toast.error("Could not log out");
    } finally {
      setLoggingOut(false);
    }
  }

  return (
    <main className="min-h-0 flex-1 overflow-y-auto px-6 py-6 font-sans md:px-8">
      <h1 className="mb-6 text-3xl font-medium text-balance">Preferences</h1>

      <div className="grid items-start gap-4 md:grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)]">
        <div className="grid min-w-0 gap-4">
          <Section title="Appearance" icon={SunMoon} id="appearance">
            <AppearanceControl />
          </Section>

          {account && (
            <Section title="Account" icon={CircleUserRound} id="account">
              <div className="flex items-center justify-between gap-3">
                <p className="min-w-0 break-all text-sm text-muted-foreground">{account.email ?? account.phoneNumber ?? "Signed in"}</p>
                <Button type="button" variant="outline" size="sm" onClick={handleLogout} disabled={loggingOut}>
                  {loggingOut ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : <LogOut className="size-4" aria-hidden="true" />}
                  Log out
                </Button>
              </div>
              {!hasGoogleProvider(account) && (
                <Button type="button" variant="secondary" size="sm" onClick={async () => {
                  try {
                    setAccount(await startBrowserSignIn());
                    toast.success("Google account connected");
                  } catch (error) {
                    toast.error(error instanceof Error ? error.message : "Could not connect Google");
                  }
                }}>
                  Connect Google account
                </Button>
              )}
            </Section>
          )}
        </div>

        <KeyboardShortcutManager />
      </div>
    </main>
  );
}

function Section({
  title,
  icon: Icon,
  id,
  children,
}: {
  title: string;
  icon: typeof SunMoon;
  id: string;
  children: React.ReactNode;
}) {
  return (
    <section aria-labelledby={id} className="space-y-4 rounded-2xl border border-border bg-card p-5">
      <div className="flex items-center gap-3">
        <div className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary text-secondary-foreground">
          <Icon className="size-4" aria-hidden="true" />
        </div>
        <h2 id={id} className="text-base font-medium">{title}</h2>
      </div>
      {children}
    </section>
  );
}
