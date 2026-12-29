"use client"

import * as React from "react"
import { Download } from "lucide-react"
import { Button } from "@/components/ui/button"
import { trackDownload } from "@/lib/analytics"
import { cn } from "@/lib/utils"

interface DownloadDropdownProps {
  source: "navbar" | "hero" | "cta" | "mobile-menu"
  variant?: "default" | "outline"
  size?: "default" | "sm" | "lg"
  className?: string
  showLabel?: boolean
  children?: React.ReactNode
}

export function DownloadDropdown({
  source,
  variant = "default",
  size = "lg",
  className,
  showLabel = true,
  children,
}: DownloadDropdownProps) {
  return (
    <Button
      asChild
      size={size}
      variant={variant}
      className={cn("rounded-lg", className)}
    >
      <a href="/download/mac" onClick={() => trackDownload(source)}>
        {children || (
          <>
            <Download className="mr-2 h-5 w-5" />
            {showLabel ? "Download for Apple Silicon" : "Download"}
          </>
        )}
      </a>
    </Button>
  )
}
