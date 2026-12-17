const manila = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' })
const dayMs = 86_400_000

export function manilaDate(now = new Date()) {
  return manila.format(now)
}

// UTC is used only for arithmetic on calendar dates, never to select today's date.
export function billDue(day: number, today = manilaDate()) {
  const [year, month] = today.split('-').map(Number)
  const start = Date.parse(today)
  const due = (m: number) => Math.min(Date.UTC(year, m - 1, day), Date.UTC(year, m, 0))
  const current = due(month)
  const next = current >= start ? current : due(month + 1)
  return { date: new Date(next).toISOString().slice(0, 10), days: (next - start) / dayMs }
}

export function loanReminder(lent: string, interval: number, today = manilaDate()) {
  const days = (Date.parse(today) - Date.parse(lent)) / dayMs
  return { days, due: days > 0 && interval > 0 && days % interval === 0 }
}
