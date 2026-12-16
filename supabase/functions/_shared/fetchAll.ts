// PostgREST caps responses even when no limit was requested. Append the primary
// key to make ties deterministic. Use a new query builder for each page.
export async function fetchAll(makeQuery: () => any): Promise<any[]> {
  const rows: any[] = []
  const size = 500
  let expected: number | null = null
  const ids = new Set<string>()
  for (;;) {
    const { data, error, count } = await makeQuery().order('id').range(rows.length, rows.length + size - 1)
    if (error) throw error
    if (!Array.isArray(data)) throw new Error('Ledger data is unavailable.')
    if (count != null) expected ??= count
    if (expected != null && count !== expected) throw new Error('Ledger changed while loading. Refresh to try again.')
    for (const row of data) {
      if (row.id && ids.has(row.id)) throw new Error('Ledger changed while loading. Refresh to try again.')
      if (row.id) ids.add(row.id)
      rows.push(row)
    }
    if (expected != null && rows.length === expected) return rows
    if (expected == null && data.length < size) return rows
    if (!data.length || (expected != null && rows.length > expected)) {
      throw new Error('Ledger data was incomplete. Refresh to try again.')
    }
  }
}
