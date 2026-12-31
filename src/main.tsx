import React from "react";
import ReactDOM from "react-dom/client";
import "./index.css";
import App from "./App";
import { Toaster } from "sonner";
import { CheckCircle2 } from "lucide-react";

import { initializeAppearance, useDarkAppearance } from "./lib/appearance";

initializeAppearance();

// A stalled/failed lazy-chunk preload would otherwise hang Suspense forever.
window.addEventListener("vite:preloadError", () => window.location.reload());

function AppToaster() {
  const dark = useDarkAppearance();
  return (
    <Toaster
      theme={dark ? "dark" : "light"}
      position="bottom-center"
      richColors={false}
      closeButton={false}
      icons={{
        success: (
          <div className="flex size-5 items-center justify-center rounded-full bg-green-500">
            <CheckCircle2 className="size-3 text-white" />
          </div>
        ),
      }}
      toastOptions={{
        className: "font-sans bg-card text-card-foreground shadow-lg rounded-full px-4 py-2 border border-border",
      }}
    />
  );
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <App />
    <div className="bs-window-notices"><AppToaster /></div>
  </React.StrictMode>,
);
