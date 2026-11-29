import { useState, useEffect, useCallback } from "react";
import { Store } from "@tauri-apps/plugin-store";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Loader2, LogOut } from "lucide-react";
import { toast } from "sonner";
import { nativeListeners } from "@/lib/nativeListeners";
import { Switch } from "@/components/ui/switch";
import { KeyboardShortcutManager } from "./KeyboardShortcutManager";
import type { KeyboardShortcut } from "./KeyboardShortcutManager";
import { signOutDevice } from "@/lib/sync/engine";
import { useAccountEmail, useAuthState } from "@/stores/syncStore";

interface PreferencesPageProps {
  onBack: () => void;
  onSettingsChange?: () => void;
  // Called after a successful logout so the app can route back to sign-in.
  onLoggedOut?: () => void;
}

interface GeneralSettings {
  copyToClipboard: boolean;
}

export function PreferencesPage({ onBack, onSettingsChange, onLoggedOut }: PreferencesPageProps) {
  const [settings, setSettings] = useState<GeneralSettings>({
    copyToClipboard: true,
  });
  const [isLoading, setIsLoading] = useState(true);
  const [savingSetting, setSavingSetting] = useState(false);
  const authState = useAuthState();
  const account = useAccountEmail();
  const [loggingOut, setLoggingOut] = useState(false);

  const handleLogout = useCallback(async () => {
    setLoggingOut(true);
    try {
      await signOutDevice();
      onLoggedOut?.();
    } catch (err) {
      console.error("logout failed:", err);
      toast.error("Failed to log out");
    } finally {
      setLoggingOut(false);
    }
  }, [onLoggedOut]);

  useEffect(() => {
    const listeners = nativeListeners();
    void listeners.add(getCurrentWindow().onCloseRequested(event => {
      event.preventDefault();
      onBack();
    })).catch(console.error);
    return listeners.dispose;
  }, [onBack]);

  useEffect(() => {
    const loadSettings = async () => {
      try {
        const store = await Store.load("settings.json");
        const copyToClip = await store.get<boolean>("copyToClipboard");
        setSettings({
          copyToClipboard: copyToClip ?? true,
        });
      } catch (err) {
        console.error("Failed to load settings:", err);
      } finally {
        setIsLoading(false);
      }
    };
    loadSettings();
  }, []);

  const updateSetting = useCallback(async <K extends keyof GeneralSettings>(
    key: K,
    value: GeneralSettings[K]
  ) => {
    setSavingSetting(true);
    try {
      const store = await Store.load("settings.json");
      await store.set(key, value);
      await store.save();
      setSettings(prev => ({ ...prev, [key]: value }));
      onSettingsChange?.();
    } catch (err) {
      console.error(`Failed to save ${key}:`, err);
      toast.error("Failed to save setting");
    } finally {
      setSavingSetting(false);
    }
  }, [onSettingsChange]);

  const handleShortcutsChange = useCallback((_shortcuts: KeyboardShortcut[]) => {
    onSettingsChange?.();
  }, [onSettingsChange]);

  if (isLoading) {
    return (
      <main className="min-h-dvh bg-black text-zinc-400 flex items-center justify-center font-sans text-sm">
        Loading preferences…
      </main>
    );
  }

  return (
    <main className="min-h-dvh bg-black text-zinc-200 font-sans selection:bg-white selection:text-black">
      <div className="max-w-2xl mx-auto px-8 pt-10 pb-16 space-y-10">
        <header className="space-y-1">
          <h1 className="text-xl text-white font-semibold">Preferences</h1>
        </header>

        <Section label="General">
          <Row
            label="Copy screenshots to clipboard"
            hint="Paste a screenshot immediately after capturing it."
          >
            <Switch
              aria-label="Copy screenshots to clipboard"
              disabled={savingSetting}
              checked={settings.copyToClipboard}
              onCheckedChange={(checked) => updateSetting("copyToClipboard", checked)}
            />
          </Row>
        </Section>

        <Section label="Keyboard shortcuts">
          <KeyboardShortcutManager onShortcutsChange={handleShortcutsChange} />
        </Section>

        {authState === "signedIn" && (
          <Section label="Account">
            <Row
              label={account ?? "signed in"}
              hint="Use the same Google account on every device. Existing phone accounts can connect Google without losing their library."
            >
              <button
                onClick={handleLogout}
                disabled={loggingOut}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-white/10 text-zinc-300 hover:text-white hover:border-white/20 focus:outline-none focus:border-emerald-500/40 disabled:opacity-50 transition-colors text-xs"
              >
                {loggingOut ? (
                  <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <LogOut className="size-3.5" aria-hidden="true" />
                )}
                Log out
              </button>
            </Row>
            <button type="button" className="rounded-md border border-white/20 px-3 py-2 text-sm" onClick={async () => {
              try {
                const { startBrowserSignIn } = await import("@/lib/sync/firebase");
                await startBrowserSignIn();
                toast.success("Google account connected");
              } catch (error) { toast.error(error instanceof Error ? error.message : "Could not connect Google"); }
            }}>Connect Google account</button>
          </Section>
        )}
      </div>
    </main>
  );
}

function Section({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <section className="space-y-4">
      <h2 className="text-sm font-semibold text-zinc-200">{label}</h2>
      <div className="space-y-5 border-t border-white/5 pt-4">{children}</div>
    </section>
  );
}

function Hint({ children }: { children: React.ReactNode }) {
  return <p className="text-sm text-zinc-400">{children}</p>;
}

function Row({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-start justify-between gap-6 py-1">
      <div className="space-y-1">
        <div className="text-sm text-zinc-200">{label}</div>
        {hint && <Hint>{hint}</Hint>}
      </div>
      <div>{children}</div>
    </div>
  );
}
