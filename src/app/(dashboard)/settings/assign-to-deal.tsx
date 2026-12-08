'use client'

import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'
import { readJsonResponse } from '@/lib/fetch-json'

// "Add to deal" for an email the inbox couldn't place (free). With `also`,
// "+ Also on…" logs an already-filed email on a second deal too. With
// `move`, "Move" takes an email off the wrong deal and puts it on the
// right one. Typing a name that isn't a deal offers to make a new deal.
export function AssignToDeal({
  messageId,
  deals,
  also = false,
  move = false,
}: {
  messageId: string
  deals: { id: string; name: string }[]
  also?: boolean
  move?: boolean
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const q = query.trim().toLowerCase()
  // Every deal (active first), scrollable; typing just narrows it down.
  const results = useMemo(() => (q ? deals.filter((d) => d.name.toLowerCase().includes(q)) : deals), [q, deals])

  const exact = deals.some((d) => d.name.trim().toLowerCase() === q)

  async function assign(dealId: string | null, newDealName?: string) {
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(`/api/inbox/messages/${messageId}/assign`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dealId, also, move, newDealName }),
      })
      const parsed = await readJsonResponse(res)
      if (!parsed.ok) throw new Error(parsed.message)
      setOpen(false)
      router.refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not file the email')
    } finally {
      setBusy(false)
    }
  }

  if (!open) {
    return (
      <button
        type="button"
        onClick={() => setOpen(true)}
        // Fixing a filed email is rare: a quiet link. Filing an unfiled one
        // is the point of the row: a button.
        className={
          also || move
            ? 'text-xs text-slate-400 hover:text-slate-800 hover:underline'
            : 'rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-50'
        }
        title={
          also
            ? 'This email is about another deal too — log it there as well'
            : move
              ? 'Filed on the wrong deal — move it (with its notes and files) to the right one'
              : undefined
        }
      >
        {also ? '+ Also on…' : move ? 'Move' : 'Add to deal'}
      </button>
    )
  }
  return (
    <div className="mt-1 w-64 rounded-md border border-slate-200 bg-white p-2 shadow-sm">
      <input
        autoFocus
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        placeholder={also ? 'Scroll or type to search…' : 'Search, or type a new deal name…'}
        className="w-full rounded border border-slate-300 px-2 py-1 text-xs"
      />
      {!also && q && !exact && (
        <button
          type="button"
          disabled={busy}
          onClick={() => assign(null, query.trim())}
          className="mt-1 block w-full truncate rounded bg-slate-50 px-2 py-1 text-left text-xs font-medium text-slate-800 hover:bg-slate-100 disabled:opacity-50"
        >
          + New deal “{query.trim()}”
        </button>
      )}
      <ul className="mt-1 max-h-64 overflow-y-auto overscroll-contain">
        {results.map((d) => (
          <li key={d.id}>
            <button
              type="button"
              disabled={busy}
              onClick={() => assign(d.id)}
              className="block w-full truncate rounded px-2 py-1 text-left text-xs text-slate-700 hover:bg-slate-100 disabled:opacity-50"
            >
              {d.name}
            </button>
          </li>
        ))}
      </ul>
      <div className="mt-1 flex items-center justify-between">
        {busy ? <span className="text-xs text-slate-500">{move ? 'Moving…' : 'Filing…'}</span> : <span />}
        <button type="button" onClick={() => setOpen(false)} className="text-xs text-slate-500 hover:underline">
          Cancel
        </button>
      </div>
      {error && <p className="mt-1 text-xs text-red-600">{error}</p>}
    </div>
  )
}

// For a lender reply already on a deal but not tied to a lender: recognize
// the lender from the sender and add it to the deal's "Lenders sent to".
export function LinkLender({ messageId, dealId }: { messageId: string; dealId: string }) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<string | null>(null)
  return (
    <span className="mt-1 block">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          setNote(null)
          try {
            const res = await fetch(`/api/inbox/messages/${messageId}/assign`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ dealId }),
            })
            const parsed = await readJsonResponse<{ action: string }>(res)
            if (!parsed.ok) throw new Error(parsed.message)
            if (!/added to/.test(parsed.body.action)) setNote("Couldn't tell which lender — add it on the deal with + Add lenders.")
            router.refresh()
          } catch (err) {
            setNote(err instanceof Error ? err.message : 'Failed')
          } finally {
            setBusy(false)
          }
        }}
        className="rounded border border-slate-300 bg-white px-2 py-0.5 text-xs text-slate-700 hover:bg-slate-50 disabled:opacity-50"
      >
        {busy ? 'Linking…' : 'Link lender'}
      </button>
      {note && <span className="ml-2 text-xs text-amber-700">{note}</span>}
    </span>
  )
}

// "Needs filing" emails someone checked that don't belong on any deal: one
// link per email, or one button for the whole list. They stop counting.
export function NotADeal({ ids, all = false }: { ids: string[]; all?: boolean }) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  if (!ids.length) return null
  return (
    <span className="inline-flex items-center gap-2">
      <button
        type="button"
        disabled={busy}
        onClick={async () => {
          setBusy(true)
          setError(null)
          try {
            const res = await fetch('/api/inbox/messages/not-a-deal', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ ids }),
            })
            const parsed = await readJsonResponse(res)
            if (!parsed.ok) throw new Error(parsed.message)
            router.refresh()
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Failed')
          } finally {
            setBusy(false)
          }
        }}
        className={
          all
            ? 'rounded border border-slate-300 bg-white px-2.5 py-1 text-xs font-medium text-slate-700 hover:bg-slate-50 disabled:opacity-50'
            : 'text-xs text-slate-500 hover:text-slate-800 hover:underline disabled:opacity-50'
        }
      >
        {busy ? 'Saving…' : all ? `None of these go on a deal (${ids.length})` : 'Not a deal'}
      </button>
      {error && <span className="text-xs text-red-600">{error}</span>}
    </span>
  )
}
