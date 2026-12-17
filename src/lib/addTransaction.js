// This ID belongs to the draft and survives a reload. A second purchase
// gets a fresh ID even if its amount, wallet, date and notes are identical.
export function newTransactionId() {
  if (crypto.randomUUID) return crypto.randomUUID()
  // Local previews over HTTP still provide getRandomValues.
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-')
}

function matchesDraft(saved, draft) {
  return ['id', 'user_id', 'date', 'category', 'notes', 'account_id', 'from_account_id', 'currency']
    .every(key => (saved[key] ?? null) === (draft[key] ?? null)) &&
    ['income', 'expense', 'original_amount'].every(key => Number(saved[key]) === Number(draft[key])) &&
    Number(saved.fx_rate).toFixed(6) === Number(draft.fx_rate).toFixed(6)
}

// For amount edits the database compares the unmodified source row, so a
// concurrent bot correction cannot be lost. A rate and its entry commit together.
export function writeTransaction(db, row, previous = null) {
  const rates = row.currency === 'PHP' ? {} : { [row.currency]: { date: row.date, rate: row.fx_rate } }
  return db.rpc('write_ledger_entries', {
    p_user_id: row.user_id, p_entries: [row], p_previous: previous, p_transfer: null, p_rates: rates
  })
}

// An insert can commit but lose its response. Never upsert over an existing
// entry. On a collision or uncertain response, check exactly this user's ID.
export async function insertOnce(db, row) {
  const { error, status } = row.currency === 'PHP'
    ? await db.from('transactions').insert(row)
    : await writeTransaction(db, row)
  if (!error) return null
  if (status >= 400 && status < 500 && error.code !== '23505' && status !== 408) {
    return error.message || 'Could not save this transaction.'
  }
  const { data } = await db.from('transactions').select('*')
    .eq('id', row.id).eq('user_id', row.user_id).maybeSingle()
  if (!data) return 'Save unconfirmed. Keep this draft and retry it when you are online.'
  if (!matchesDraft(data, row)) {
    return 'An earlier version of this draft is already saved. Review it in Transactions before editing.'
  }
  return null
}
