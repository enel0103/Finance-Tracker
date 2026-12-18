import { useEffect, useState, useReducer } from 'react'
import { supabase } from './supabase'
import { fetchAll } from './fetchAll'
import { fetchWallets, planRows } from './ledger'
import { budgetEntries } from './allocations'
import { mariSavings } from '../../supabase/functions/_shared/mari.ts'
import { markSynced, useRefresh } from './useRefresh'

const empty = { entries: [], paydays: [], transactions: [], transfers: [], wallets: [], rows: [], kinds: {}, rates: {}, settings: {} }

// Load related rows together. Do not publish partial figures before the
// inactive accounts, transfers and category definitions have been read.
export async function loadLedger(userId) {
  const read = table => fetchAll(() => {
    const query = supabase.from(table).select('*', { count: 'exact' })
      .eq('user_id', userId).order('date', { ascending: false })
    return table === 'transactions' ? query.order('created_at', { ascending: false }) : query
  })
  const [entries, transfers, wallets, prefs, voo, mariPrefs] = await Promise.all([
    read('transactions'), read('transfers'), fetchWallets(userId, { includeInactive: true }),
    supabase.from('settings').select('key,value').eq('user_id', userId)
      .in('key', ['category_kinds', 'fx_rates', 'emergency_fund_target', 'emergency_fund_current', 'paycheck_plan']),
    fetchAll(() => supabase.from('settings').select('id,key,value', {count: 'exact'})
      .eq('user_id', userId).like('key', 'voo:%')),
    fetchAll(() => supabase.from('settings').select('id,key,value', {count: 'exact'})
      .eq('user_id', userId).like('key', 'mari:%'))
  ])
  if (prefs.error) throw prefs.error
  const settings = Object.fromEntries(prefs.data.map(row => [row.key, row.value]))
  try { settings.paycheck_plan = JSON.parse(settings.paycheck_plan || '{}') || {} }
  catch { settings.paycheck_plan = {} }
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Manila' }).format(new Date())
  const paydays = []
  for (const row of voo) if (row.key.startsWith('voo:')) settings[row.key] = row.value
  for (const row of mariPrefs) if (row.key.startsWith('mari:')) settings[row.key] = row.value
  const transactions = budgetEntries(entries, transfers, wallets, today, settings, paydays)
  return {
    entries, paydays, today, transactions, transfers, wallets, settings, rows: planRows(transactions, wallets, transfers),
    mari: mariSavings(wallets, entries, transfers, today, settings),
    kinds: JSON.parse(settings.category_kinds || '{}') || {}, rates: JSON.parse(settings.fx_rates || '{}') || {}
  }
}

export function useLedger(userId) {
  const refresh = useRefresh()
  const [trigger, reload] = useReducer(n => n + 1, 0)
  const [state, setState] = useState({ ...empty, loading: true })
  useEffect(() => {
    let current = true
    setState(prev => ({ ...prev, refreshing: true }))
    loadLedger(userId).then(ledger => {
      if (!current) return
      setState(ledger)
      markSynced()
    }).catch(() => {
      if (current) setState(prev => ({...prev, loading: false, refreshing: false, error: true}))
    })
    return () => { current = false }
  }, [userId, refresh, trigger])
  return { ...state, reload }
}
