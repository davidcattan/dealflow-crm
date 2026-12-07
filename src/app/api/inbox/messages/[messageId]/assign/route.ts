import { NextResponse } from 'next/server'
import { createClient } from '@/lib/supabase/server'
import { assignInboxMessageToDeal, moveInboxMessageToDeal } from '@/lib/inbox/sync'

export const maxDuration = 120

// Files an email on a deal chosen by hand (no AI, free). `also`: keep it
// where it is and log it on this deal too (one email about two deals).
// `move`: it's on the wrong deal — take it (and what it brought) off that
// deal; `newDealName` makes a new deal from it instead of picking one.
export async function POST(request: Request, ctx: RouteContext<'/api/inbox/messages/[messageId]/assign'>) {
  const supabase = await createClient()
  const {
    data: { user },
  } = await supabase.auth.getUser()
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const { messageId } = await ctx.params
  const { dealId, also, move, newDealName } = (await request.json().catch(() => ({}))) as {
    dealId?: string
    also?: boolean
    move?: boolean
    newDealName?: string
  }
  if (!dealId && !newDealName?.trim()) return NextResponse.json({ error: 'Pick a deal' }, { status: 400 })
  try {
    if (move || newDealName)
      return NextResponse.json({
        ok: true,
        action: await moveInboxMessageToDeal(supabase, messageId, newDealName?.trim() ? { newDealName } : { dealId: dealId! }),
      })
    return NextResponse.json({ ok: true, action: await assignInboxMessageToDeal(supabase, messageId, dealId!, undefined, { also: Boolean(also) }) })
  } catch (err) {
    return NextResponse.json({ error: err instanceof Error ? err.message : 'Could not file the email' }, { status: 500 })
  }
}
