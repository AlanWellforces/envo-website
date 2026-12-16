'use client'

import { useEffect, useSyncExternalStore } from 'react'
import Script from 'next/script'

// GA4 measurement IDs are public (they ship in every page's HTML). The
// fallback means production works without a host env change; set
// NEXT_PUBLIC_GA_ID at build time to override.
const GA_ID = process.env.NEXT_PUBLIC_GA_ID || 'G-9VSR1JSK1H'

const OPTOUT_KEY = 'envo-analytics-optout'
const OPTOUT_EVENT = 'envo-optout-change' // dispatched by /exclude-me's toggle

// Opt-out flag read as an external store (same pattern as ExcludeToggle) —
// avoids setState-in-effect and keeps hydration safe: the server snapshot is
// "opted out", so SSR and the first client render both emit nothing.
function subscribe(cb: () => void) {
  window.addEventListener('storage', cb)
  window.addEventListener(OPTOUT_EVENT, cb)
  return () => {
    window.removeEventListener('storage', cb)
    window.removeEventListener(OPTOUT_EVENT, cb)
  }
}
function getSnapshot(): boolean {
  try {
    return localStorage.getItem(OPTOUT_KEY) === '1'
  } catch {
    return false // storage blocked — count normally
  }
}

/**
 * Loads Google Analytics 4 (gtag.js). Production only. Client-side route
 * changes are picked up by GA4's enhanced measurement (history events), so
 * no manual page_view is sent here. Skipped for self-excluded browsers (team
 * member flagged via /exclude-me).
 */
export function GoogleAnalytics() {
  const optedOut = useSyncExternalStore(subscribe, getSnapshot, () => true)
  // If the flag is set after gtag.js already loaded this session, the script
  // can't be unloaded — GA's documented kill switch stops further hits.
  useEffect(() => {
    ;(window as unknown as Record<string, unknown>)[`ga-disable-${GA_ID}`] = optedOut
  }, [optedOut])
  if (process.env.NODE_ENV !== 'production' || optedOut) return null
  return (
    <>
      <Script
        src={`https://www.googletagmanager.com/gtag/js?id=${GA_ID}`}
        strategy="afterInteractive"
      />
      <Script id="ga4-init" strategy="afterInteractive">
        {`window.dataLayer = window.dataLayer || [];
function gtag(){dataLayer.push(arguments);}
gtag('js', new Date());
gtag('config', '${GA_ID}');`}
      </Script>
    </>
  )
}
