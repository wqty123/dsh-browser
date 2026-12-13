import { CREDENTIALS_ROUTE } from '../../../assets/browser-policy.mjs'

/** Compact rolling TOTP display for the credentials settings list. */
export function createTotpCode({ h, useEffect, useState }) {
  return function TotpCode({ item }) {
    const [totp, setTotp] = useState(null)
    useEffect(() => {
      let stopped = false
      let refreshTimer = 0
      let countdownTimer = 0
      const load = () => {
        fetch(CREDENTIALS_ROUTE, {
          method: "POST",
          headers: { accept: "application/json", "content-type": "application/json" },
          body: JSON.stringify({ action: "totp", id: item.id }),
        }).then(async response => {
          const data = await response.json().catch(() => ({}))
          if (!response.ok || data.ok !== true) throw new Error(data.error || `HTTP ${response.status}`)
          if (stopped) return
          setTotp(data.totp)
          refreshTimer = window.setTimeout(load, Math.max(1, data.totp.remainingSeconds) * 1000)
        }).catch(() => { if (!stopped) setTotp(null) })
      }
      load()
      countdownTimer = window.setInterval(() => {
        setTotp(current => current === null || current.remainingSeconds <= 1 ? current : { ...current, remainingSeconds: current.remainingSeconds - 1 })
      }, 1000)
      return () => { stopped = true; window.clearTimeout(refreshTimer); window.clearInterval(countdownTimer) }
    }, [item.id])
    return h("span", { style: { fontFamily: "monospace", fontWeight: 600 } }, totp === null ? "······" : `${totp.code} · ${totp.remainingSeconds}s`)
  }
}
