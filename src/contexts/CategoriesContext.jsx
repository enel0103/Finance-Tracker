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
  fetchCategoryKinds,
  kindOf as ledgerKindOf
} from '../lib/ledger'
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
  const kindsRef = useRef({})

  const applyKinds = useCallback((next) => {
    const obj = next && typeof next === 'object' && !Array.isArray(next) ? next : {}
    kindsRef.current = obj
    setKinds(obj)
  }, [])

  const load = useCallback(async () => {
    if (!user) return
    const [settingsRes, kindsObj] = await Promise.all([
      supabase
        .from('settings')
        .select('key, value')
        .in('key', [CUSTOM_KEY, DELETED_KEY])
        .eq('user_id', user.id),
      fetchCategoryKinds(user.id).catch(() => ({}))
    ])

    for (const row of settingsRes.data || []) {
      try {
        const parsed = JSON.parse(row.value)
        if (row.key === CUSTOM_KEY && Array.isArray(parsed)) setCustom(parsed)
        if (row.key === DELETED_KEY && Array.isArray(parsed)) setDeleted(parsed)
      } catch { /* ignore */ }
    }
    applyKinds(kindsObj)
    setLoading(false)
  }, [user, applyKinds])

  useEffect(() => { load() }, [load])

  const persistCustom = async (next) => {
    setCustom(next)
    await supabase.from('settings').upsert(
      { key: CUSTOM_KEY, value: JSON.stringify(next), user_id: user.id },
      { onConflict: 'user_id,key' }
    )
  }

  const persistDeleted = async (next) => {
    setDeleted(next)
    await supabase.from('settings').upsert(
      { key: DELETED_KEY, value: JSON.stringify(next), user_id: user.id },
      { onConflict: 'user_id,key' }
    )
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
    if (isReconciliation(trimmed)) return { ok: false, error: 'That name is reserved.' }
    const all = [...INCOME_CATEGORIES, ...EXPENSE_CATEGORIES, ...custom.map((c) => c.name)]
    if (all.some((c) => c.toLowerCase() === trimmed.toLowerCase())) {
      return { ok: false, error: 'A category with that name already exists.' }
    }
    await persistCustom([...custom, { name: trimmed, type }])
    // Optional kind so a new expense category can be saved as spending/savings/excluded.
    // Callers that omit it keep the old behaviour (kindOf defaults to spending).
    if (type === 'expense' && kind !== undefined) {
      const kindRes = await setCategoryKind(trimmed, kind)
      if (!kindRes.ok) return { ok: false, added: true, error: kindRes.error }
    }
    return { ok: true }
  }

  const removeCategory = async (name) => {
    await persistCustom(custom.filter((c) => c.name !== name))
  }

  // Hide a default (non-protected) category
  const deleteDefault = async (name) => {
    if (PROTECTED_CATEGORIES.has(name)) return
    await persistDeleted([...deleted.filter((d) => d !== name), name])
  }

  // Bring a hidden default back
  const restoreDefault = async (name) => {
    await persistDeleted(deleted.filter((d) => d !== name))
  }

  const value = useMemo(() => {
    const activeIncome = INCOME_CATEGORIES.filter((c) => !deleted.includes(c) && !isReconciliation(c))
    const activeExpense = EXPENSE_CATEGORIES.filter((c) => !deleted.includes(c) && !isReconciliation(c))
    const customIncome = custom.filter((c) => c.type === 'income' && !isReconciliation(c.name)).map((c) => c.name)
    const customExpense = custom.filter((c) => c.type === 'expense' && !isReconciliation(c.name)).map((c) => c.name)

    return {
      loading,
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
  }, [custom, deleted, loading, load, kinds, setCategoryKind])

  return <CategoriesContext.Provider value={value}>{children}</CategoriesContext.Provider>
}

export function useCategories() {
  const ctx = useContext(CategoriesContext)
  if (!ctx) throw new Error('useCategories must be used within CategoriesProvider')
  return ctx
}
