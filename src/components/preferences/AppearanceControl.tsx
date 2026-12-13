import { MaterialSymbol } from "@/components/ui/material-symbol";
import { appearances, selectAppearance, useAppearance } from "@/lib/appearance";
import { cn } from "@/lib/utils";

const choices = {
  system: { label: "System", icon: "brightness_auto" },
  light: { label: "Light", icon: "light_mode" },
  dark: { label: "Dark", icon: "dark_mode" },
} as const;

export function AppearanceControl() {
  const current = useAppearance();
  return (
    <div role="group" aria-label="Appearance" className="inline-flex w-full max-w-sm rounded-full border border-input">
      {appearances.map((mode) => {
        const { label, icon } = choices[mode];
        return (
          <button
            type="button" key={mode} aria-pressed={mode === current}
            className={cn("inline-flex min-h-10 flex-1 items-center justify-center gap-2 border-r border-input px-3 text-sm font-medium first:rounded-l-full last:rounded-r-full last:border-0 focus-visible:z-10",
              mode === current ? "bg-secondary text-secondary-foreground" : "hover:bg-muted text-foreground")}
            onClick={(event) => {
              const rect = event.currentTarget.getBoundingClientRect();
              selectAppearance(mode, event.detail ? event.clientX : rect.left + rect.width / 2,
                event.detail ? event.clientY : rect.top + rect.height / 2);
            }}
          >
            <MaterialSymbol name={icon} className="size-5 shrink-0" />{label}
          </button>
        );
      })}
    </div>
  );
}
