import { useState } from "react";
import { AppearanceControl } from "./preferences/AppearanceControl";
import { openUrl } from "@tauri-apps/plugin-opener";
import { loadLicenseStatus, type LicenseStatus } from "@/lib/license";

interface PaywallProps { reason: "expired" | "manual"; onActivated: (status: LicenseStatus) => void; onClose?: () => void; }
export function Paywall({ reason, onActivated, onClose }: PaywallProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return <main className="flex h-dvh overflow-y-auto bg-background px-8 py-6 text-foreground">
    <div className="m-auto w-full max-w-md space-y-5">
      <h1 className="text-balance text-3xl font-semibold">{reason === "expired" ? "Your trial has ended" : "Your SyncShot access"}</h1>
      <p className="text-pretty text-muted-foreground">One account for your Mac and Android phone. ₹999 in India or $9 internationally, paid once.</p>
      <p className="rounded-xl bg-card p-4 text-sm">Checkout is currently a demo. No payment is collected and demo checkout does not activate lifetime access.</p>
      <button className="w-full rounded-full bg-primary px-4 py-3 text-primary-foreground" onClick={() => {
        void openUrl("https://syncshot-app.web.app/#pricing").catch(() => setError("Could not open the website. Visit syncshot-app.web.app in your browser."));
      }}>View purchase options</button>
      <button disabled={busy} className="w-full rounded-full border border-input px-4 py-3 disabled:opacity-50" onClick={async () => {
        setBusy(true); setError(null);
        try {
          const access = await loadLicenseStatus();
          if (access.state === "licensed" || access.state === "trial") onActivated(access);
          else setError(access.state === "unavailable" ? "Could not verify access. Sign in and check your connection, then retry." : "No active access on this account. Demo checkout does not grant a license.");
        } finally { setBusy(false); }
      }}>{busy ? "Checking account…" : "Refresh account access"}</button>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <AppearanceControl />
      {onClose && <button onClick={onClose} className="block rounded-md px-4 py-2 underline">Back to SyncShot</button>}
    </div>
  </main>;
}
