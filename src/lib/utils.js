export function formatPeso(n) {
  const num = Number(n) || 0
  return '₱' + num.toLocaleString('en-PH', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2
  })
}

export function formatPesoShort(n) {
  const num = Number(n) || 0
  return '₱' + num.toLocaleString('en-PH', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0
  })
}

// Local calendar date as YYYY-MM-DD. Never toISOString(): local midnight in
// UTC+8 is still the previous day in UTC, which shifts the date back one day.
function localISODate(year, monthIndex, day) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${year}-${pad(monthIndex + 1)}-${pad(day)}`
}

// month is 0-based. end is the first day of the next month (December rolls to January).
export function monthRange(year, month) {
  const endYear = month === 11 ? year + 1 : year
  const endMonth = month === 11 ? 0 : month + 1
  return {
    start: localISODate(year, month, 1),
    end: localISODate(endYear, endMonth, 1)
  }
}

export function monthLabel(year, month) {
  return new Date(year, month, 1).toLocaleString('en-US', {
    month: 'long',
    year: 'numeric'
  })
}

export function shortMonthLabel(year, month) {
  return new Date(year, month, 1).toLocaleString('en-US', {
    month: 'short',
    year: 'numeric'
  })
}

export function todayISO() {
  const d = new Date()
  return localISODate(d.getFullYear(), d.getMonth(), d.getDate())
}

export function classNames(...arr) {
  return arr.filter(Boolean).join(' ')
}
