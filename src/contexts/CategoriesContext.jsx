import { createContext, useContext, useEffect, useState, useMemo, useCallback, useRef } from 'react'
import { supabase } from '../lib/supabase'
import {
  INCOME_CATEGORIES,
  EXPENSE_CATEGORIES,
  PROTECTED_CATEGORIES
} from '../lib/constants'
import {
  CATEGORY_KINDS,
  CATEGORY_KINDS_SETTING,
  RECONCILIATION_CATEGORY,
  kindOf as ledgerKindOf
} from '../lib/ledger'
import { useRefresh } from '../lib/useRefresh'
import { useAuth } from './AuthContext.jsx'

const CategoriesContext = createContext(null)
const CUSTOM_KEY = 'custom_categories'
const DELETED_KEY = 'deleted_default_categories'

// Reconciliation is a system category (like Loan or Buffer Carryover): never offered in pickers.
function isReconciliation(name) {
  return String(name || '').trim().toLowerCase() === RECONCILIATION_CATEGORY.toLowerCase()
}

export function CategoriesProvider({ children }) {
  const { user } = useAuth()
  const [custom, setCustom] = useState([])       // [{ name, type }] — user-added
  const [deleted, setDeleted] = useState([])     // string[] — hidden default names
  const [kinds, setKinds] = useState({})         // { [category name]: 'spending'|'savings'|'excluded' }
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const resume = useRefresh()
  const latestRead = useRef(0)
  const kindsRef = useRef({})

  const applyKinds = useCallback((next) => {
    const obj = next && typeof next === 'object' && !Array.isArray(next) ? next : {}
    kindsRef.current = obj
    setKinds(obj)
  }, [])

  const load = useCallback(async () => {
    const current = ++latestRead.current
    setLoading(true)
    try {
      const result = await supabase.from('settings').select('key, value')
        .in('key', [CUSTOM_KEY, DELETED_KEY, CATEGORY_KINDS_SETTING]).eq('user_id', user.id)
      if (current !== latestRead.current) return
      if (result.error) throw result.error
      const prefs = Object.fromEntries(result.data.map(r => [r.key, JSON.parse(r.value)]))
      const categories = prefs[CUSTOM_KEY] ?? []
      const hidden = prefs[DELETED_KEY] ?? []
      const mapping = prefs[CATEGORY_KINDS_SETTING] ?? {}
      if (!Array.isArray(categories) || !Array.isArray(hidden) ||
          typeof mapping !== 'object' || Array.isArray(mapping)) throw new Error('Invalid category settings')
      setCustom(categories)
      setDeleted(hidden)
      applyKinds(mapping)
      setError('')
    } catch {
      // Preserve the last complete mapping and block category-dependent writes.
      if (current === latestRead.current) setError('Could not sync categories.')
    } finally {
      if (current === latestRead.current) setLoading(false)
    }
  }, [user.id, applyKinds])

  useEffect(() => {
    load()
    return () => { ++latestRead.current }
  }, [load, resume])

  const persistCustom = async (next) => {
    const { error } = await supabase.from('settings').upsert(
      { key: CUSTOM_KEY, value: JSON.stringify(next), user_id: user.id },
      { onConflict: 'user_id,key' }
    )
    if (error) return { ok: false, error: error.message }
    setCustom(next)
    return { ok: true }
  }

  const persistDeleted = async (next) => {
    const { error } = await supabase.from('settings').upsert(
      { key: DELETED_KEY, value: JSON.stringify(next), user_id: user.id },
      { onConflict: 'user_id,key' }
    )
    if (error) return { ok: false, error: error.message }
    setDeleted(next)
    return { ok: true }
  }

  const setCategoryKind = useCallback(async (name, kind) => {
    if (!user) return { ok: false, error: 'Not signed in.' }
    if (!name || isReconciliation(name)) return { ok: false, error: 'Invalid category.' }
    if (!CATEGORY_KINDS.includes(kind)) return { ok: false, error: 'Invalid kind.' }
    const prev = kindsRef.current
    const next = { ...prev, [name]: kind }
    applyKinds(next)
    const { error } = await supabase.from('settings').upsert(
      { user_id: user.id, key: CATEGORY_KINDS_SETTING, value: JSON.stringify(next) },
      { onConflict: 'user_id,key' }
    )
    if (error) {
      applyKinds(prev)
      return { ok: false, error: error.message }
    }
    return { ok: true }
  }, [user, applyKinds])

  const addCategory = async (name, type, kind) => {
    const trimmed = name.trim()
    if (!trimmed) return { ok: false, error: 'Name is required.' }
    if (type !== 'income' && type !== 'expense') return { ok: false, error: 'Invalid type.' }
    if (['reconciliation', 'loan', 'buffer carryover', 'cash on hand'].includes(trimmed.toLowerCase())) {
      return { ok: false, error: 'That name is reserved.' }
    }
    const all = [...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES, ...custom.map((c) => c.name)]
    if (all.some((c) => c.toLowerCase() === trimmed.toLowerCase())) {
      return { ok: false, error: 'A category with that name already exists.' }
    }
    const saved = await persistCustom([...custom, { name: trimmed, type }])
    if (!saved.ok) return saved
    // Optional kind so a new expense category can be saved as spending/savings/excluded.
    // Callers that omit it keep the old behaviour (kindOf defaults to spending).
    if (type === 'expense' && kind !== undefined) {
      const kindRes = await setCategoryKind(trimmed, kind)
      if (!kindRes.ok) return { ok: false, added: true, error: kindRes.error }
    }
    return { ok: true }
  }

  const removeCategory = async (name) => {
    return persistCustom(custom.filter((c) => c.name !== name))
  }

  // Hide a default (non-protected) category
  const deleteDefault = async (name) => {
    if (PROTECTED_CATEGORIES.has(name)) return
    return persistDeleted([...deleted.filter((d) => d !== name), name])
  }

  // Bring a hidden default back
  const restoreDefault = async (name) => {
    return persistDeleted(deleted.filter((d) => d !== name))
  }

  const value = useMemo(() => {
    const activeIncome = INCOME_CATEGORIES.filter((c) => !deleted.includes(c) && !isReconciliation(c))
    const activeExpense = EXPENSE_CATEGORIES.filter((c) => !deleted.includes(c) && !isReconciliation(c))
    const customIncome = custom.filter((c) => c.type === 'income' && !isReconciliation(c.name)).map((c) => c.name)
    const customExpense = custom.filter((c) => c.type === 'expense' && !isReconciliation(c.name)).map((c) => c.name)

    return {
      loading,
      error,
      custom,
      deleted,
      kinds,
      kindOf: (name) => ledgerKindOf(name, kinds),
      allIncome: [...activeIncome, ...customIncome],
      allExpense: [...activeExpense, ...customExpense],
      addCategory,
      removeCategory,
      deleteDefault,
      restoreDefault,
      setCategoryKind,
      refresh: load
    }
  }, [custom, deleted, loading, error, load, kinds, setCategoryKind])

  return <CategoriesContext.Provider value={value}>{children}</CategoriesContext.Provider>
}

export function useCategories() {
  const ctx = useContext(CategoriesContext)
  if (!ctx) throw new Error('useCategories must be used within CategoriesProvider')
  return ctx
}
