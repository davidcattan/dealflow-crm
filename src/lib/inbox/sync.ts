import 'server-only'
import { autofillDeal } from '@/lib/deals/autofill'
import { buildKeyFacts } from '@/lib/deals/key-facts'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  getValidAccessToken,
  listConnections,
  listInboxMessagesSince,
  listSentMessagesSince,
  type SentMessage,
  getInboxMessage,
  getInboxStatus,
  getMessageAttachments,
  getAttachmentNames,
  listJunkMessagesSince,
  moveMessageToInbox,
  type InboxMessage,
  type JunkMessage,
} from '@/lib/outlook/graph'
import { classifyEmail, isAutomatedSender } from './classify'
import { OUTCOME_LABELS, type EmailClassification } from './classify-schema'
import { recordSubmission } from '@/lib/deals/submissions'
import { judgeLenderStandingSafe } from '@/lib/deals/lender-standing'
import { detectSentDrafts } from '@/lib/outlook/sent-tracking'
import { notify } from '@/lib/notifications'
import { addresses } from '@/lib/deals/duplicates'
import { loadLatestPitch, refreshDraftsFromLatestPitch } from '@/lib/matching/copy-sent'
import { ownText } from '@/lib/outlook/own-text'
import { mailboxLabel, mailboxOwner } from '@/lib/outlook/mailbox-label'
import { isNotBorrowerEmail, isNotBorrowerPhone, isOutreachEmail, isTeamName, referralOnlyPartnerFor, referralPartnerFor } from './partners'
import { companyDomain, type Prospect } from '@/lib/prospects/types'
import { readProspectReply } from '@/lib/prospects/reply'
import type { Snapshot } from '@/lib/snapshot/schema'
import { SUBMISSION_LABELS, type SubmissionStatus } from '@/lib/deals/submission-status'
import { lenderMaterialNames, saveLenderMaterials } from '@/lib/lenders/lender-materials'
import { fileFindings, learnFromSignature } from './findings'
import { AUTO_NAME_MARK, autoAddLender, baseSubject, buildNonLenderDomains, couldBeNewLender, emailDomain, isLenderPitch, isServiceSender, personBehindService } from './new-lenders'

// Deal-worthy attachment types; everything else (calendar invites, vCards,
// signature images that aren't marked inline) is ignored.
const KEEP_EXT = /\.(pdf|xlsx|xls|csv|docx|doc|png|jpe?g|txt|eml)$/i
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024
const FIRST_RUN_LOOKBACK_DAYS = 3
// A lender replying means the deal went out — including deals that had been
// shelved as Old (the first real run showed lenders still working those).
const ADVANCE_ON_LENDER_REPLY = ['new', 'in_review', 'underwritten', 'matched', 'old']
// What a lender's reply means for that lender's status on the deal.
const OUTCOME_TO_SUBMISSION: Record<string, SubmissionStatus | undefined> = {
  interested: 'interested',
  needs_more_info: 'needs_more_info',
  term_sheet: 'term_sheet',
  declined: 'declined',
  other: undefined,
}

export type SyncSummary = {
  processed: number
  newDeals: number
  dealUpdates: number
  lenderReplies: number
  other: number
  errors: number
  moreWaiting: boolean
}

type Counter = 'newDeals' | 'dealUpdates' | 'lenderReplies' | 'other' | 'errors'
type Deal = { id: string; company_name: string; contact_name: string | null; status: string; hints?: string[] }

const INACTIVE = ['dead', 'closed', 'old']

// Other names a deal goes by — property addresses, the companies/trusts in
// its snapshot, the contact's email — so an email that mentions any of
// them can be tied to the deal even if it never says the deal's name.
function dealHints(d: {
  status: string
  contact_email?: string | null
  description?: string | null
  notes?: string | null
  deal_type?: string | null
  snapshot?: unknown
}): string[] {
  if (INACTIVE.includes(d.status)) return []
  const snap = d.snapshot as Snapshot | null | undefined
  const entityNames = (snap?.entities ?? [])
    .map((e) => e.name.split(/\s+[—–(]|\s+-\s+/)[0].trim())
    .filter((n) => n.length >= 5 && !/personal|guarantor|^subject property/i.test(n))
  const text = [d.description, d.notes, d.deal_type, ...(snap?.entities ?? []).map((e) => e.name)].join(' ')
  // A referral partner's address would match every deal they send — skip it.
  const contactHint = d.contact_email && !isNotBorrowerEmail(d.contact_email) ? d.contact_email : ''
  // Code names the team pitches a deal under ("Project Air" for APD), noted
  // on the deal so lender emails that only use the code name still file here.
  const codeNames = text.match(/\bProject [A-Z][A-Za-z0-9]+(?: [A-Z][A-Za-z0-9]+)?/g) ?? []
  // Other names written in the notes: "Also called: Silverline Homecare."
  const aliases = [...text.matchAll(/\b(?:also called|also known as|aka|a\.k\.a\.)[:\s]+([A-Z][A-Za-z0-9&' -]{3,40}?)(?=[.,;\n]|$)/gi)].map((m) => m[1].trim())
  const hints = [...codeNames, ...aliases, ...addresses(text), ...entityNames, contactHint].filter(Boolean)
  return [...new Set(hints)].slice(0, 6)
}

// Distinctive words of a deal name ("2nd Round Pick Holdings" → 2nd,
// round, pick). Generic words don't count.
const NAME_FILLER = new Set(['inc', 'llc', 'ltd', 'co', 'corp', 'company', 'holdings', 'group', 'the', 'and', 'of', 'services', 'solutions', 'capital', 'partners', 'enterprises', 'international', 'usa', 'america'])
function nameTokens(name: string) {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !NAME_FILLER.has(t) && (t.length >= 3 || /\d/.test(t)))
}

// Free backup when the AI can't place an email: a deal whose address,
// related company names, or own name (all its distinctive words, in any
// order — "Alchemist Dealer" finds "Dealer Alchemist") appears in the
// email. Only a single clear match counts.
function findDealByText(deals: (Deal & { ref: string })[], text: string): (Deal & { ref: string }) | null {
  const hits = findDealsByText(deals, text)
  return hits.length === 1 ? hits[0] : null
}

// Every deal the email names (an email can pitch two deals at once).
function findDealsByText(deals: (Deal & { ref: string })[], text: string): (Deal & { ref: string })[] {
  const lower = text.toLowerCase()
  // The subject is the first line: a deal named there counts even when it's
  // written differently ("Aldo Ray" for AldoRay, "APD:" for APD (…), "Orbit").
  const subject = text.split('\n')[0] ?? ''
  const subjectCompact = subject.toLowerCase().replace(/[^a-z0-9]/g, '')
  const subjectWords = new Set(subject.split(/[^A-Za-z0-9]+/).filter(Boolean))
  const words = new Set(lower.split(/[^a-z0-9]+/).filter(Boolean))
  const emailAddresses = addresses(text)
  const hits = deals.filter((d) => {
    const byHint = (d.hints ?? []).some((h) => {
      const hint = h.toLowerCase()
      if (/^\d/.test(hint)) return emailAddresses.has(hint)
      return hint.length >= 8 && lower.includes(hint)
    })
    if (byHint) return true
    if (INACTIVE.includes(d.status)) return false
    const tokens = nameTokens(d.company_name)
    if (tokens.length >= 2) return tokens.every((t) => words.has(t)) || subjectMatch(d.company_name)
    // One word left after dropping "Partners"/"Capital"/… is often an
    // everyday word ("Inventory Partners" → "inventory", which any email about
    // inventory contains), so such a name must appear whole ("Inventory
    // Partners"). A name that is one word on its own ("Veritone Inc") still
    // matches by that word.
    if (tokens.length === 1 && hasDescriptiveFiller(d.company_name)) {
      const whole = d.company_name.toLowerCase().replace(LEGAL_SUFFIX, ' ').replace(/[^a-z0-9]/g, '')
      return whole.length >= 8 && lower.replace(/[^a-z0-9]/g, '').includes(whole)
    }
    if (tokens.length === 1 && tokens[0].length >= 7 && words.has(tokens[0])) return true
    return subjectMatch(d.company_name)
  })
  return hits

  function subjectMatch(name: string) {
    // Subject only: the deal's first name word, run together or as written.
    const first = name.split(/[^A-Za-z0-9]+/).filter(Boolean)[0] ?? ''
    if (first.length >= 7 && subjectCompact.includes(first.toLowerCase())) return true
    if (first.length >= 5 && !NAME_FILLER.has(first.toLowerCase()) && [...subjectWords].some((w) => w.toLowerCase() === first.toLowerCase())) return true
    // An acronym name ("APD (Aircraft Parts Distribution)") in capitals.
    return /^[A-Z0-9]{3,6}$/.test(first) && subjectWords.has(first)
  }
}

// Legal-form words, which don't change what a name means ("Veritone Inc").
const LEGAL_SUFFIX = /\b(inc|llc|ltd|co|corp|company|the|and|of)\b/g
// Filler that's part of the business's name ("Inventory Partners").
function hasDescriptiveFiller(name: string) {
  return name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .some((t) => NAME_FILLER.has(t) && !/^(inc|llc|ltd|co|corp|company|the|and|of)$/.test(t))
}
type Lender = { id: string; name: string; contact_email: string | null; mandate_notes: string | null; website?: string | null }

// Words that don't identify a lender ("Fairview Commercial Lending" → "fairview").
const LENDER_FILLER = /\b(the|commercial|lending|lender|lenders|capital|funding|finance|financial|credit|partners|group|holdings|bank|llc|inc|co|corp|company|business|advisors?)\b/g

function lenderCore(text: string) {
  return text.toLowerCase().replace(/&/g, ' and ').replace(LENDER_FILLER, ' ').replace(/[^a-z0-9]/g, '')
}

function domainOf(emailOrUrl: string | null | undefined) {
  if (!emailOrUrl) return null
  const host = emailOrUrl.includes('@') ? emailOrUrl.split('@')[1] : emailOrUrl.replace(/^https?:\/\//i, '').split('/')[0]
  return host?.toLowerCase().replace(/^www\./, '') || null
}

// Which lender sent this email when the address isn't a saved contact:
// same email/website domain as a lender, or the domain's name matches the
// lender's name ("fairviewlending.com" → "Fairview Commercial Lending").
// Only a single clear match counts.
export function findLenderBySender(
  lenders: Lender[],
  contacts: { lender_id: string; email: string | null }[],
  sender: string
): string | null {
  const domain = domainOf(sender)
  if (!domain || GENERIC_DOMAINS.has(domain) || isServiceSender(sender)) return null
  const byDomain = new Set<string>()
  for (const l of lenders) {
    if (domainOf(l.contact_email) === domain || domainOf(l.website) === domain) byDomain.add(l.id)
  }
  for (const c of contacts) if (domainOf(c.email) === domain) byDomain.add(c.lender_id)
  if (byDomain.size === 1) return [...byDomain][0]
  if (byDomain.size > 1) {
    // A merged duplicate keeps its old address; the surviving record wins.
    const live = [...byDomain].filter((id) => !lenders.find((l) => l.id === id)?.name.startsWith('(Duplicate'))
    return live.length === 1 ? live[0] : null
  }
  const core = lenderCore(domain.split('.')[0])
  if (core.length < 4) return null
  // "fairviewcommercial" ↔ "Fairview" is a match; "bridgewayalliance" ↔
  // "Bridge Business Credit" is not (only lender-ish words may be left over).
  const SUFFIX = /^(capital|funding|finance|financial|lending|lender|credit|group|partners|llc|inc|co|usa|us|bank|commercial|business|loans?|cap|fin|corp|source|sources)*$/
  const byName = lenders.filter((l) => {
    const c = lenderCore(l.name)
    if (c.length < 4) return false
    if (c === core) return true
    if (core.startsWith(c)) return SUFFIX.test(core.slice(c.length))
    if (c.startsWith(core)) return SUFFIX.test(c.slice(core.length))
    return false
  })
  return byName.length === 1 ? byName[0].id : null
}

// What a lender's reply means for its status on the deal, from the stored
// "Outcome: summary" text (or plain wording for older records).
export function statusFromReplySummary(summary: string | null): SubmissionStatus | undefined {
  const s = (summary ?? '').toLowerCase()
  if (s.startsWith('term sheet')) return 'term_sheet'
  if (s.startsWith('declined') || /not (a loan|a fit|interested|something)|\bpass(ing)? on\b|\bdeclin|won'?t be able|unable to/.test(s)) return 'declined'
  if (s.startsWith('needs more info')) return 'needs_more_info'
  if (s.startsWith('interested')) return 'interested'
  return undefined
}

type Context = {
  accessToken: string
  accountEmail: string
  deals: (Deal & { ref: string })[]
  dealByRef: Map<string, Deal & { ref: string }>
  dealById: Map<string, Deal>
  lenderById: Map<string, Lender>
  lenderByEmail: Map<string, string>
  lenders: Lender[]
  contacts: { lender_id: string; email: string | null }[]
  threadByConversation: Map<string, { dealId: string; lenderId: string }>
  dealByConversation: Map<string, string>
  // Deal threads that drifted into general talk with a lender (the latest
  // lender email in them was filed as not about a deal): what follows in
  // them goes on the lender's page, not the deal.
  generalThreads: Set<string>
  dealByContactEmail: Map<string, string>
  // Outreach prospects (empty until migration 043 is run).
  prospectByEmail: Map<string, Prospect>
  prospectsByDomain: Map<string, Prospect[]>
  // For adding new lenders on their own (see new-lenders.ts): subjects
  // already pitched to known lenders, per deal, and domains that are never
  // a lender (borrowers, partners, prospects, "not a lender" firms).
  pitchedSubjectsByDeal: Map<string, Set<string>>
  nonLenderDomains: Set<string>
  // Firms that referred a deal to us (from "Referred by …" notes): never a
  // lender, even if one was added as a lender by mistake before.
  referrerDomains: Set<string>
}

function isBillingError(err: unknown) {
  const text = err instanceof Error ? err.message.toLowerCase() : ''
  return text.includes('credit balance') || text.includes('usage limit') || text.includes('spend limit')
}

// Free-mail domains never mean "same firm".
const GENERIC_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'protonmail.com', 'proton.me', 'msn.com', 'comcast.net', 'verizon.net', 'att.net', 'optonline.net', 'mac.com', 'ymail.com', 'rocketmail.com'])

function firmDomain(sender: string, accountEmail: string): string | null {
  const domain = accountEmail.split('@')[1]
  if (!domain || GENERIC_DOMAINS.has(domain)) return null
  return sender.endsWith(`@${domain}`) ? domain : null
}

// A person's lender: by email domain, or by a firm name that matches exactly
// one lender.
// A lender contact with exactly this name (e.g. the person behind a
// Docusign envelope). Only a single clear match counts.
async function lenderByPersonName(supabase: SupabaseClient, name: string | null) {
  if (!name || name.split(/\s+/).length < 2) return null
  const { data } = await supabase.from('lender_contacts').select('lender_id').ilike('name', name.replace(/[\\%_]/g, '\\$&'))
  const ids = [...new Set((data ?? []).map((r) => r.lender_id as string))]
  return ids.length === 1 ? ids[0] : null
}

function matchLender(ctx: Context, email: string | null, firm: string | null) {
  const byEmail = email ? findLenderBySender(ctx.lenders, ctx.contacts, email) : null
  if (byEmail) return byEmail
  const core = firm ? lenderCore(firm) : ''
  if (core.length < 4) return null
  const hits = ctx.lenders.filter((l) => lenderCore(l.name) === core)
  return hits.length === 1 ? hits[0].id : null
}

// An email with a lender that names no deal ("Follow Up", "Bank <> JED"),
// when that lender is working on exactly one live deal, is about that deal.
async function onlyLiveDealFor(supabase: SupabaseClient, ctx: Context, lenderId: string) {
  const { data } = await supabase.from('deal_submissions').select('deal_id').eq('lender_id', lenderId)
  const live = [...new Set((data ?? []).map((r) => r.deal_id as string))].filter((id) => {
    const deal = ctx.dealById.get(id)
    return deal && !INACTIVE.includes(deal.status)
  })
  return live.length === 1 ? live[0] : null
}

// A forwarded email (FW:/Fwd: subject, or Gmail's forwarded-message marker).
function isForward(message: InboxMessage) {
  return /^\s*(fw|fwd)\s*:/i.test(message.subject) || message.bodyText.includes('---------- Forwarded message')
}

// A colleague's email that went only to people at the firm (e.g. Eli to
// David) — nothing for the CRM to file, unless it forwards someone else's
// email (a borrower's docs, a new deal).
function isTeamOnly(message: InboxMessage, accountEmail: string) {
  const firm = firmDomain(message.from, accountEmail)
  return Boolean(firm) && message.to.every((r) => r.email.endsWith(`@${firm}`)) && !isForward(message)
}

// Sent emails in a thread that were saved before the thread was tied to a
// deal: file them on it, with the usual "Email sent to …" line.
async function fileEarlierSentInThread(supabase: SupabaseClient, conversationId: string, dealId: string, lenderId: string, lenderName: string) {
  if (!conversationId) return 0
  const { data: rows } = await supabase
    .from('inbox_messages')
    .select('id, subject, received_at')
    .eq('conversation_id', conversationId)
    .eq('classification', 'sent')
    .is('deal_id', null)
  for (const r of rows ?? []) {
    await supabase.from('inbox_messages').update({ deal_id: dealId, lender_id: lenderId, action_taken: 'Logged on deal (filed once the thread was matched)' }).eq('id', r.id)
    await supabase.from('deal_updates').insert({
      deal_id: dealId,
      lender_id: lenderId,
      entry_date: String(r.received_at).slice(0, 10),
      note: `Email sent to ${lenderName}: "${r.subject ?? ''}".`,
      source: 'email',
    })
  }
  return rows?.length ?? 0
}

const FREE_MAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com', 'outlook.com', 'hotmail.com', 'live.com', 'yahoo.com', 'icloud.com', 'me.com', 'aol.com', 'protonmail.com', 'proton.me', 'msn.com'])

// Firms on deals' "Referred by …" lines that aren't also real lenders. A
// lender someone added by hand (VFI, which also passes deals along) stays a
// lender; one the inbox added automatically from a referrer's email doesn't.
function referrerOnlyDomains(
  deals: { notes?: unknown }[],
  lenders: Lender[],
  contacts: { lender_id: string; email: string | null }[]
) {
  const byHand = new Set(lenders.filter((l) => !(l.mandate_notes ?? '').includes('Added automatically')).map((l) => l.id))
  const lenderDomains = new Set(
    [
      ...lenders.filter((l) => byHand.has(l.id)).map((l) => emailDomain(l.contact_email)),
      ...contacts.filter((c) => byHand.has(c.lender_id)).map((c) => emailDomain(c.email)),
    ].filter(Boolean)
  )
  return new Set(
    deals
      .flatMap((d) => referrerEmails(d.notes as string | null))
      .map((e) => emailDomain(e))
      .filter((d) => d && !FREE_MAIL_DOMAINS.has(d) && !lenderDomains.has(d))
  )
}

// Email addresses on a deal's "Referred by …" note lines.
function referrerEmails(notes: string | null) {
  return (notes ?? '')
    .split('\n')
    .filter((line) => /referred by/i.test(line))
    .flatMap((line) => line.match(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g) ?? [])
}

// Outlook often shows a recipient's address as their name ("Ryan.Vilnius@53.com"):
// that's not a name.
function personName(name: string | null | undefined) {
  const n = name?.trim()
  return n && !n.includes('@') ? n : null
}

function today() {
  return new Date().toISOString().slice(0, 10)
}

// Everything the classifier and the actions need, loaded once per run.
// Includes every deal (not just active ones), so replies and follow-ups on
// deals marked Old still land on the right deal.
async function loadContext(supabase: SupabaseClient, connectionId?: string | null): Promise<Context> {
  const { accessToken, accountEmail } = await getValidAccessToken(supabase, connectionId)
  const [{ data: deals }, { data: lenderRows }, { data: contactRows }, { data: matchThreads }, { data: submissionThreads }] =
    await Promise.all([
      supabase
        .from('deals')
        .select('id, company_name, contact_name, contact_email, status, description, notes, deal_type, snapshot')
        .order('created_at', { ascending: false }),
      supabase.from('lenders').select('*'),
      supabase.from('lender_contacts').select('lender_id, email'),
      supabase
        .from('deal_matches')
        .select('deal_id, lender_id, outlook_conversation_id')
        .not('outlook_conversation_id', 'is', null),
      supabase
        .from('deal_submissions')
        .select('deal_id, lender_id, outlook_conversation_id')
        .not('outlook_conversation_id', 'is', null),
    ])
  // Firms marked "not a lender" (migration 047) aren't recognized as lenders.
  const { lenders, contacts } = realLenders(lenderRows, contactRows)
  const threads = [...(matchThreads ?? []), ...(submissionThreads ?? [])]
  const { data: prospectRows } = await supabase.from('prospects').select('*')
  const prospectByEmail = new Map<string, Prospect>()
  const prospectsByDomain = new Map<string, Prospect[]>()
  for (const p of (prospectRows ?? []) as Prospect[]) {
    prospectByEmail.set(p.email.toLowerCase(), p)
    if (p.domain) prospectsByDomain.set(p.domain, [...(prospectsByDomain.get(p.domain) ?? []), p])
  }
  // The other people on each deal (e.g. a treasurer next to the CFO) —
  // empty until migration 042 is run.
  const { data: dealContacts } = await supabase.from('deal_contacts').select('deal_id, email').not('email', 'is', null)
  const extraEmails = new Map<string, string[]>()
  for (const c of dealContacts ?? []) {
    const email = String(c.email).toLowerCase()
    if (isNotBorrowerEmail(email)) continue
    extraEmails.set(c.deal_id as string, [...(extraEmails.get(c.deal_id as string) ?? []), email])
  }
  // The latest incoming email of each thread: a lender's general news ends
  // a thread's tie to its deal.
  const { data: latestInbound } = await supabase
    .from('inbox_messages')
    .select('conversation_id, deal_id, action_taken')
    .neq('classification', 'sent')
    .not('conversation_id', 'is', null)
    .order('received_at', { ascending: false })
    .limit(3000)
  const generalThreads = new Set<string>()
  const seenThreads = new Set<string>()
  for (const r of latestInbound ?? []) {
    const c = r.conversation_id as string
    if (seenThreads.has(c)) continue
    seenThreads.add(c)
    if (!r.deal_id && /^Not about a deal/.test(String(r.action_taken ?? ''))) generalThreads.add(c)
  }
  // Threads whose emails were already filed on a deal (inbound or sent).
  const { data: filedThreads } = await supabase
    .from('inbox_messages')
    .select('conversation_id, deal_id')
    .not('deal_id', 'is', null)
    .not('conversation_id', 'is', null)
    .order('received_at', { ascending: false })
    .limit(3000)

  const refDeals = (deals ?? []).map((d, i) => ({
    id: d.id as string,
    company_name: d.company_name as string,
    contact_name: d.contact_name as string | null,
    status: d.status as string,
    hints: INACTIVE.includes(d.status as string) ? [] : [...new Set([...dealHints(d), ...(extraEmails.get(d.id as string) ?? [])])],
    ref: `D${i + 1}`,
  }))
  const lenderByEmail = new Map<string, string>()
  for (const l of lenders ?? []) if (l.contact_email) lenderByEmail.set(l.contact_email.toLowerCase(), l.id)
  for (const c of contacts ?? []) if (c.email) lenderByEmail.set(c.email.toLowerCase(), c.lender_id)

  // Subjects already pitched to known lenders on each deal.
  const { data: pitchRows } = await supabase
    .from('inbox_messages')
    .select('deal_id, subject')
    .eq('classification', 'sent')
    .not('deal_id', 'is', null)
    .not('lender_id', 'is', null)
    .order('received_at', { ascending: false })
    .limit(3000)
  const pitchedSubjectsByDeal = new Map<string, Set<string>>()
  for (const r of pitchRows ?? []) {
    const base = baseSubject(r.subject as string | null)
    if (!base) continue
    const set = pitchedSubjectsByDeal.get(r.deal_id as string) ?? new Set<string>()
    set.add(base)
    pitchedSubjectsByDeal.set(r.deal_id as string, set)
  }
  const notLenderIds = new Set((lenderRows ?? []).filter((l) => l.is_lender === false).map((l) => l.id as string))
  const nonLenderDomains = buildNonLenderDomains({
    firmDomain: emailDomain(accountEmail),
    dealContactEmails: [
      ...(deals ?? []).map((d) => (isNotBorrowerEmail(d.contact_email as string | null) ? null : (d.contact_email as string | null))),
      ...(dealContacts ?? []).map((c) => (isNotBorrowerEmail(c.email as string) ? null : (c.email as string))),
      // Whoever referred a deal ("Referred by Michael Helmreich, Fortune
      // Capital Group — mhelmreich@fortunecgr.com") is a referral source,
      // not a lender — even when the team later writes to them about it.
      ...(deals ?? []).flatMap((d) => referrerEmails(d.notes as string | null)),
    ],
    notLenderRows: (lenderRows ?? []).filter((l) => l.is_lender === false) as { contact_email?: string | null; website?: string | null }[],
    notLenderContactEmails: (contactRows ?? []).filter((c) => notLenderIds.has(c.lender_id)).map((c) => c.email),
    prospectDomains: prospectsByDomain.keys(),
  })

  return {
    accessToken,
    accountEmail: accountEmail.toLowerCase(),
    deals: refDeals,
    dealByRef: new Map(refDeals.map((d) => [d.ref, d])),
    dealById: new Map(refDeals.map((d) => [d.id, d])),
    lenderById: new Map((lenders ?? []).map((l) => [l.id, l])),
    lenderByEmail,
    lenders: (lenders ?? []) as Lender[],
    contacts: (contacts ?? []) as { lender_id: string; email: string | null }[],
    threadByConversation: new Map(
      threads.map((t) => [t.outlook_conversation_id as string, { dealId: t.deal_id, lenderId: t.lender_id }])
    ),
    dealByConversation: new Map((filedThreads ?? []).map((t) => [t.conversation_id as string, t.deal_id as string])),
    generalThreads,
    prospectByEmail,
    prospectsByDomain,
    pitchedSubjectsByDeal,
    nonLenderDomains,
    referrerDomains: referrerOnlyDomains(deals ?? [], lenders, contacts),
    dealByContactEmail: new Map([
      ...(deals ?? [])
        .filter((d) => !INACTIVE.includes(d.status))
        .flatMap((d) => (extraEmails.get(d.id as string) ?? []).map((e) => [e, d.id as string] as [string, string])),
      ...(deals ?? [])
        .filter((d) => d.contact_email && !INACTIVE.includes(d.status) && !isNotBorrowerEmail(d.contact_email))
        .map((d) => [String(d.contact_email).toLowerCase(), d.id as string] as [string, string]),
    ]),
  }
}

// The lender list minus firms marked "not a lender", with their contacts.
function realLenders(
  lenderRows: Record<string, unknown>[] | null,
  contactRows: { lender_id: string; email: string | null }[] | null
) {
  const lenders = (lenderRows ?? []).filter((l) => l.is_lender !== false) as Lender[]
  const ids = new Set(lenders.map((l) => l.id))
  return { lenders, contacts: (contactRows ?? []).filter((c) => ids.has(c.lender_id)) }
}

// Adds a lender (new, or found by name) to this run's lookups so the rest
// of the run — and the findings step — treat it like any known lender.
function rememberLender(ctx: Context, lender: Lender, emails: string[]) {
  if (!ctx.lenderById.has(lender.id)) {
    ctx.lenders.push(lender)
    ctx.lenderById.set(lender.id, lender)
  }
  for (const email of emails) {
    ctx.lenderByEmail.set(email, lender.id)
    ctx.contacts.push({ lender_id: lender.id, email })
  }
}

// Lenders already in the CRM at this email domain. Big banks often have
// several records (one per group), so a domain can match more than one.
function lendersAtDomain(ctx: Context, domain: string) {
  const ids = new Set<string>()
  // Gmail etc. and Docusign etc. aren't anyone's firm: a lender whose contact
  // used a Gmail address must not claim every Gmail sender (Nov 24, 2026:
  // borrowers Jay Rand, Yigal Laham and Lucas Najera were filed under Porter
  // Capital that way).
  if (!domain || GENERIC_DOMAINS.has(domain) || GENERIC_DOMAINS.has(domain.replace(/^.*\.(?=[^.]+\.[^.]+$)/, '')) || isServiceSender(`x@${domain}`)) return []
  for (const l of ctx.lenders) {
    if (emailDomain(l.contact_email) === domain || domainOf(l.website) === domain) ids.add(l.id)
  }
  for (const c of ctx.contacts) if (emailDomain(c.email) === domain) ids.add(c.lender_id)
  return [...ids]
}

// Someone new at a domain we already know: which existing lender they
// belong to. Never a new lender. When the bank has several records, the one
// already working this deal wins; otherwise we can't tell, so nobody.
async function knownLenderForNewPerson(supabase: SupabaseClient, ctx: Context, domain: string, dealId: string | null) {
  const known = lendersAtDomain(ctx, domain)
  if (known.length === 0) return { known: false as const, lenderId: null }
  if (known.length === 1) return { known: true as const, lenderId: known[0] }
  if (!dealId) return { known: true as const, lenderId: null }
  const { data } = await supabase.from('deal_submissions').select('lender_id').eq('deal_id', dealId).in('lender_id', known)
  const onDeal = [...new Set((data ?? []).map((r) => r.lender_id as string))]
  return { known: true as const, lenderId: onDeal.length === 1 ? onDeal[0] : null }
}

// A borrower contact email, or null if it's really a partner's or the team's.
function borrowerEmail(email: string | null | undefined) {
  return email && !isNotBorrowerEmail(email) ? email : null
}

// Classifies one email and acts on it. Returns what to record; throws only
// on billing errors (so the caller stops instead of losing emails).
async function processMessage(
  supabase: SupabaseClient,
  ctx: Context,
  message: InboxMessage
): Promise<{ counter: Counter; record: Record<string, unknown> }> {
  // The mailbox's own messages and obvious robots never cost an AI call.
  if (message.from === ctx.accountEmail || isAutomatedSender(message.from)) {
    return { counter: 'other', record: { classification: 'other', action_taken: 'Skipped (automated or own message)' } }
  }
  if (isTeamOnly(message, ctx.accountEmail)) {
    return { counter: 'other', record: { classification: 'other', action_taken: 'Skipped (team-only email)' } }
  }
  // Our own cold outreach sent from an outreach domain with a teammate on CC
  // (e.g. David to a sponsor, Eli copied): not a deal or lender email. Marks
  // the prospects emailed; their replies are handled as prospect replies.
  if (isOutreachEmail(message.from)) {
    const external = message.to.filter((r) => !isNotBorrowerEmail(r.email) || referralPartnerFor(r.email))
    let marked = 0
    for (const r of external) {
      const p = ctx.prospectByEmail.get(r.email.toLowerCase())
      if (!p) continue
      const update: Record<string, unknown> = { last_emailed_at: message.receivedDateTime, updated_at: new Date().toISOString() }
      if (p.status === 'new') update.status = 'emailed'
      await supabase.from('prospects').update(update).eq('id', p.id)
      if (p.status === 'new') p.status = 'emailed'
      marked++
    }
    return {
      counter: 'other',
      record: {
        classification: 'other',
        action_taken: marked ? `Our outreach email (copy) - ${marked} prospect${marked === 1 ? '' : 's'} marked emailed` : 'Our outreach email (copy) - not filed',
      },
    }
  }

  try {
    const internalDomain = firmDomain(message.from, ctx.accountEmail)
    // Phone and title from the signature (free), whatever the email is about.
    if (!internalDomain) await learnFromSignature(supabase, message).catch(() => undefined)
    const general = ctx.generalThreads.has(message.conversationId)
    const thread = general ? null : (ctx.threadByConversation.get(message.conversationId) ?? null)
    // An email in a thread that's already filed on a deal (e.g. a lender
    // answering the pitch you sent from Outlook, or the borrower replying
    // about a meeting) belongs to that deal even when the subject doesn't
    // name the company.
    const threadDealId = thread || general ? null : (ctx.dealByConversation.get(message.conversationId) ?? null)
    // A reply from someone we cold-emailed (or a colleague at their company)
    // gets sorted by the cheap model instead of the deal classifier — unless
    // it already turned into a deal, which the normal flow handles.
    const prospect = !internalDomain && !thread ? prospectFor(ctx, message.from) : null
    if (prospect && !(prospect.deal_id && ctx.dealById.has(prospect.deal_id))) {
      return await handleProspectReply(supabase, ctx, message, prospect)
    }
    const fromReferrer = ctx.referrerDomains.has(emailDomain(message.from))
    const viaService = isServiceSender(message.from)
    let senderLenderId = fromReferrer || viaService ? null : (ctx.lenderByEmail.get(message.from) ?? null)
    // "Rafy Rosario via Docusign": the lender is whoever Rafy works for.
    if (viaService) senderLenderId = await lenderByPersonName(supabase, personBehindService(message.fromName))
    if (!senderLenderId && !viaService && !internalDomain && !fromReferrer && !referralOnlyPartnerFor(message.from)) {
      // New person at a known lender: recognize the lender and save them
      // as a contact so their next email matches instantly.
      senderLenderId = findLenderBySender(ctx.lenders, ctx.contacts, message.from)
      if (senderLenderId) {
        await supabase.from('lender_contacts').insert({ lender_id: senderLenderId, email: message.from, name: message.fromName || null })
        ctx.lenderByEmail.set(message.from, senderLenderId)
        ctx.contacts.push({ lender_id: senderLenderId, email: message.from })
      }
    }
    const attachments = message.hasAttachments ? await getMessageAttachments(ctx.accessToken, message.id) : []

    const classification = await classifyEmail(
      message,
      attachments.map((a) => a.name),
      {
        deals: ctx.deals.map((d) => ({
          ref: d.ref,
          company_name: d.company_name,
          contact_name: d.contact_name,
          status: d.status,
          hints: d.hints,
        })),
        senderLenderName: senderLenderId ? (ctx.lenderById.get(senderLenderId)?.name ?? null) : null,
        internalFirmDomain: internalDomain,
        forwardedByColleague: Boolean(internalDomain) && isForward(message),
        referralPartner: referralPartnerFor(message.from)?.name ?? null,
        referralPartnerAlsoLends: Boolean(referralPartnerFor(message.from)?.alsoLender),
        threadDealCompany: thread
          ? (ctx.dealById.get(thread.dealId)?.company_name ?? null)
          : threadDealId
            ? (ctx.dealById.get(threadDealId)?.company_name ?? null)
            : null,
        threadLenderName: thread ? (ctx.lenderById.get(thread.lenderId)?.name ?? null) : null,
      },
      supabase
    )

    // Someone at a firm the CRM doesn't know answering about a deal: the
    // firm is a lender — add it, named from the email's signature.
    const replyDealId = threadDealId ?? (classification.lender_reply?.deal_ref ? (ctx.dealByRef.get(classification.lender_reply.deal_ref)?.id ?? null) : null)
    const firmInEmail =
      (classification.people ?? []).find((p) => p.email?.toLowerCase() === message.from && p.firm)?.firm?.trim() || null
    const existingAtDomain =
      !senderLenderId && !internalDomain && !fromReferrer && !viaService ? await knownLenderForNewPerson(supabase, ctx, emailDomain(message.from), replyDealId) : null
    if (existingAtDomain?.known && existingAtDomain.lenderId) {
      // New person at a bank we already have (e.g. a second contact at a
      // group that's working this deal).
      await supabase.from('lender_contacts').insert({ lender_id: existingAtDomain.lenderId, email: message.from, name: message.fromName || null })
      rememberLender(ctx, ctx.lenderById.get(existingAtDomain.lenderId) as Lender, [message.from])
      senderLenderId = existingAtDomain.lenderId
    } else if (
      !existingAtDomain?.known &&
      !senderLenderId &&
      !internalDomain &&
      !thread &&
      replyDealId &&
      classification.kind === 'lender_reply' &&
      !classification.lender_reply?.handoff_only &&
      couldBeNewLender(message.from, ctx.nonLenderDomains, ctx.dealById.get(replyDealId)?.company_name)
    ) {
      const added = await autoAddLender(supabase, ctx.lenders, {
        domain: emailDomain(message.from),
        firm: firmInEmail,
        people: [{ email: message.from, name: message.fromName || null }],
        note: `${message.fromName || message.from} replied about ${ctx.dealById.get(replyDealId)?.company_name ?? 'a deal'} on ${today()}.`,
      }).catch(() => null)
      if (added) {
        rememberLender(ctx, added.lender, [message.from])
        senderLenderId = added.lender.id
      }
    }
    // A lender named from its email domain gets its real name from the
    // first reply's signature ("CNOB" → "ConnectOne Bank").
    const senderLender = senderLenderId ? ctx.lenderById.get(senderLenderId) : undefined
    if (senderLender && firmInEmail && senderLender.mandate_notes?.includes(AUTO_NAME_MARK)) {
      senderLender.name = firmInEmail
      senderLender.mandate_notes = senderLender.mandate_notes.replace(` ${AUTO_NAME_MARK}`, '')
      await supabase.from('lenders').update({ name: firmInEmail, mandate_notes: senderLender.mandate_notes }).eq('id', senderLender.id)
    }

    const result = await act({ supabase, ctx, message, classification, attachments, thread, threadDealId, senderLenderId, internal: Boolean(internalDomain) })

    // People, requests and follow-ups the email mentions. Never allowed to
    // fail the email itself.
    const notes = await fileFindings(supabase, message, classification, {
      dealId: (result.record.deal_id as string | null | undefined) ?? null,
      lenderId: (result.record.lender_id as string | null | undefined) ?? senderLenderId,
      matchLender: (email, firm) => matchLender(ctx, email, firm),
      dealIdForRef: (ref) => ctx.dealByRef.get(ref)?.id ?? null,
      onContactAdded: (lenderId, email) => {
        ctx.lenderByEmail.set(email, lenderId)
        ctx.contacts.push({ lender_id: lenderId, email })
      },
    }).catch(() => [] as string[])
    if (notes.length) {
      const taken = result.record.action_taken
      const done = notes.join(', ')
      result.record.action_taken = taken && taken !== 'No action' ? `${taken}, ${done}` : done.charAt(0).toUpperCase() + done.slice(1)
      result.record.body_text ??= message.bodyText
    }
    return result
  } catch (err) {
    if (isBillingError(err)) throw err
    return {
      counter: 'errors',
      record: {
        classification: 'error',
        action_taken: err instanceof Error ? err.message.slice(0, 500) : 'Processing failed',
      },
    }
  }
}

function baseRecord(message: InboxMessage, mailbox?: string) {
  return {
    graph_message_id: message.id,
    internet_message_id: message.internetMessageId,
    ...(mailbox ? { mailbox } : {}),
    conversation_id: message.conversationId,
    from_email: message.from,
    subject: message.subject,
    received_at: message.receivedDateTime,
  }
}

// Turns what an email did into an activity-feed entry (only emails that
// changed something or need a person).
async function notifyOutcome(
  supabase: SupabaseClient,
  ctx: Context,
  message: InboxMessage,
  record: Record<string, unknown>,
  mailbox?: string | null
) {
  const where = mailboxLabel(mailbox)
  const tag = where ? ` · ${where}` : ''
  const dealId = (record.deal_id as string | null | undefined) ?? null
  const lenderId = (record.lender_id as string | null | undefined) ?? null
  const dealName = dealId ? (ctx.dealById.get(dealId)?.company_name ?? 'a deal') : null
  const lenderName = lenderId ? (ctx.lenderById.get(lenderId)?.name ?? null) : null
  const sender = message.fromName || message.from
  const summary = (record.summary as string | null) ?? null
  const action = (record.action_taken as string | null) ?? ''

  switch (record.classification) {
    case 'new_deal':
      if (action.startsWith('Created deal')) {
        return notify(supabase, { kind: 'new_deal', title: `New deal: ${dealName}${tag}`, body: `From ${sender}. ${action} ${summary ?? ''}`.trim(), dealId })
      }
      return notify(supabase, { kind: 'deal_update', title: `Deal updated: ${dealName}${tag}`, body: `Email from ${sender}. ${action} ${summary ?? ''}`.trim(), dealId })
    case 'lender_reply':
      if (!dealId) {
        return notify(supabase, {
          kind: 'needs_review',
          title: `Lender reply needs a deal: ${lenderName ?? sender}${tag}`,
          body: `"${message.subject}" — couldn't tell which deal it's about. Open the Inbox page to file it on a deal. ${summary ?? ''}`.trim(),
          lenderId,
        })
      }
      return notify(supabase, { kind: 'lender_reply', title: `${lenderName ?? sender} replied on ${dealName}${tag}`, body: `${summary ?? ''} (${action})`, dealId, lenderId })
    case 'error':
      return notify(supabase, { kind: 'needs_review', title: `Couldn't process an email from ${sender}${tag}`, body: `"${message.subject}" — ${action}. Retry it on the Inbox page.` })
    default:
      return
  }
}

// Reads new inbox mail since the last run, has Claude decide what each
// email is, and acts on it: new deals are created (with their attachments
// uploaded), follow-ups are logged on the existing deal, and lender replies
// are logged on the deal they answer. Every email is recorded once in
// inbox_messages, and progress is saved after each one, so a run that hits
// the time limit simply continues next time. Works with either a signed-in
// client (manual run) or the admin client (scheduled run).
// Everything received after this point hasn't been read by the CRM yet.
function readThrough(state: { last_synced_at: string | null } | null) {
  return (
    state?.last_synced_at ??
    new Date(Date.now() - FIRST_RUN_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  )
}

// Free (no AI): for each connected mailbox, its newest email vs. how far
// the CRM has read it.
export async function getSyncStatus(supabase: SupabaseClient) {
  const [{ data: state }, connections] = await Promise.all([
    supabase.from('inbox_sync_state').select('last_synced_at').eq('id', 1).single(),
    listConnections(supabase),
  ])
  const mailboxes = await Promise.all(
    connections.map(async (c) => {
      const since = readThrough({ last_synced_at: c.last_synced_at ?? null })
      try {
        const { accessToken } = await getValidAccessToken(supabase, c.id)
        return { id: c.id, account_email: c.account_email, readThrough: since, error: null, ...(await getInboxStatus(accessToken, since)) }
      } catch (err) {
        return {
          id: c.id,
          account_email: c.account_email,
          readThrough: since,
          error: err instanceof Error ? err.message : 'Could not reach this mailbox',
          newest: null,
          waiting: 0,
          waitingCapped: false,
        }
      }
    })
  )
  return {
    hasRunBefore: Boolean(state?.last_synced_at) || connections.some((c) => c.last_synced_at),
    waiting: mailboxes.reduce((n, m) => n + m.waiting, 0),
    waitingCapped: mailboxes.some((m) => m.waitingCapped),
    mailboxes,
  }
}

// Reads every connected mailbox. Each has its own progress; an email that
// reached more than one mailbox (same Internet Message-ID) is processed once.
export async function runInboxSync(supabase: SupabaseClient, maxMessages = 25): Promise<SyncSummary> {
  const summary: SyncSummary = {
    processed: 0,
    newDeals: 0,
    dealUpdates: 0,
    lenderReplies: 0,
    other: 0,
    errors: 0,
    moreWaiting: false,
  }

  await supabase
    .from('inbox_sync_state')
    .update({ last_run_at: new Date().toISOString(), last_run_status: 'running', last_error: null })
    .eq('id', 1)

  const failures: string[] = []
  try {
    const connections = await listConnections(supabase)
    if (connections.length === 0) throw new Error('Outlook is not connected yet. Go to Settings and connect it first.')

    // First, notice CRM drafts that were sent since last time (free).
    try {
      await detectSentDrafts(supabase)
    } catch (err) {
      console.error('Sent-draft check failed', err)
    }

    for (const connection of connections) {
      try {
        await syncMailbox(supabase, connection, maxMessages, summary)
      } catch (err) {
        if (isBillingError(err)) throw err
        failures.push(`${connection.account_email}: ${err instanceof Error ? err.message : 'failed'}`)
      }
    }

    const latest = connections
      .map((c) => c.last_synced_at)
      .filter(Boolean)
      .sort()
      .pop()
    await supabase
      .from('inbox_sync_state')
      .update({
        ...(latest ? { last_synced_at: latest } : {}),
        last_run_status: `Processed ${summary.processed}: ${summary.newDeals} new deals, ${summary.dealUpdates} deal follow-ups, ${summary.lenderReplies} lender replies, ${summary.other} other${summary.errors ? `, ${summary.errors} errors` : ''}${summary.moreWaiting ? ' (more waiting)' : ''}`,
        last_error: failures.length ? failures.join(' | ') : null,
      })
      .eq('id', 1)

    return summary
  } catch (err) {
    await supabase
      .from('inbox_sync_state')
      .update({ last_run_status: 'failed', last_error: err instanceof Error ? err.message : 'Sync failed' })
      .eq('id', 1)
    throw err
  }
}

async function syncMailbox(
  supabase: SupabaseClient,
  connection: { id: string; account_email: string; last_synced_at?: string | null },
  maxMessages: number,
  summary: SyncSummary
) {
  const since = readThrough({ last_synced_at: connection.last_synced_at ?? null })
  const ctx = await loadContext(supabase, connection.id)
  const messages = await listInboxMessagesSince(ctx.accessToken, since, maxMessages)
  if (messages.length === maxMessages) summary.moreWaiting = true

  const internetIds = messages.map((m) => m.internetMessageId).filter((x): x is string => Boolean(x))
  const [{ data: byGraphId }, { data: byInternetId }] = await Promise.all([
    supabase.from('inbox_messages').select('graph_message_id').in('graph_message_id', messages.map((m) => m.id).concat('none')),
    supabase.from('inbox_messages').select('internet_message_id').in('internet_message_id', internetIds.concat('none')),
  ])
  const seen = new Set([
    ...(byGraphId ?? []).map((r) => r.graph_message_id as string),
    ...(byInternetId ?? []).map((r) => r.internet_message_id as string),
  ])

  // Emails a teammate sent to outsiders (e.g. David replying to a lender
  // with Eli on CC) belong to the sender's Sent folder, which files them
  // as sent emails. Reading them here as incoming mail would mis-file them.
  const teammates = await connectedMailboxes(supabase)

  for (const message of messages) {
    const already =
      seen.has(message.id) ||
      (message.internetMessageId ? seen.has(message.internetMessageId) : false) ||
      isTeammateOutgoing(message, teammates, ctx.accountEmail)
    if (!already) {
      const outcome = await processMessage(supabase, ctx, message)
      await supabase.from('inbox_messages').insert({ ...baseRecord(message, connection.account_email), ...outcome.record })
      await notifyOutcome(supabase, ctx, message, outcome.record, connection.account_email)
      if (message.internetMessageId) seen.add(message.internetMessageId)
      summary[outcome.counter]++
      summary.processed++
    }
    await supabase.from('outlook_connections').update({ last_synced_at: message.receivedDateTime }).eq('id', connection.id)
    connection.last_synced_at = message.receivedDateTime
  }

  // Real replies Outlook put in Junk (free unless one is found).
  try {
    await syncJunkMailbox(supabase, ctx, connection, summary, seen)
  } catch (err) {
    if (isBillingError(err)) throw err
    console.error('Junk-folder check failed', connection.account_email, err)
  }

  // Then the Sent folder (free — no AI).
  try {
    await syncSentMailbox(supabase, ctx, connection, maxMessages, summary)
  } catch (err) {
    console.error('Sent-folder sync failed', connection.account_email, err)
  }
}

// How far back the Junk folder is checked each run. Junk is re-read every
// time (it's only metadata), so a sender who becomes known later — a
// prospect imported, an Instantly reply alert — is still caught.
const JUNK_LOOKBACK_DAYS = 14

// Addresses Instantly flagged as replies ("x@co.com may have sent a positive
// reply"). Campaign leads aren't all in the CRM, so this is how a reply to
// an Instantly campaign is recognized.
async function instantlyAlertedLeads(supabase: SupabaseClient, sinceIso: string) {
  const { data } = await supabase
    .from('inbox_messages')
    .select('subject, summary')
    .ilike('from_email', '%instantly.ai')
    .gte('received_at', sinceIso)
    .limit(500)
  const leads = new Set<string>()
  for (const r of data ?? []) {
    for (const m of `${r.subject ?? ''} ${r.summary ?? ''}`.matchAll(/[\w.+-]+@[\w-]+(\.[\w-]+)+/g)) {
      const e = m[0].toLowerCase()
      if (!e.endsWith('instantly.ai')) leads.add(e)
    }
  }
  return leads
}

type JunkMatch = { strong: boolean; why: string }

// Why a Junk email looks like a real reply, or null. Strong = the exact
// person is known (moved to the Inbox and filed). Weak = only their company
// or the wording points to us (flagged for a look, never moved — phishing
// often fakes a known company).
function junkMatch(ctx: Context, m: JunkMessage, alerted: Set<string>): JunkMatch | null {
  const from = m.from
  if (!from || from === ctx.accountEmail || isAutomatedSender(from)) return null
  const prospect = ctx.prospectByEmail.get(from)
  if (prospect) return { strong: true, why: `prospect at ${prospect.company_display || prospect.company}` }
  if (alerted.has(from)) return { strong: true, why: 'Instantly flagged this as a reply to a campaign' }
  const lenderId = ctx.lenderByEmail.get(from)
  if (lenderId) return { strong: true, why: `contact at ${ctx.lenderById.get(lenderId)?.name ?? 'a lender'}` }
  const dealId = ctx.dealByContactEmail.get(from)
  if (dealId) return { strong: true, why: `contact on deal ${ctx.dealById.get(dealId)?.company_name ?? ''}`.trim() }
  if (m.conversationId && (ctx.dealByConversation.has(m.conversationId) || ctx.threadByConversation.has(m.conversationId)))
    return { strong: true, why: 'reply in a thread already filed in the CRM' }

  const domain = companyDomain(from)
  if (domain) {
    const atCompany = ctx.prospectsByDomain.get(domain)?.[0]
    if (atCompany) return { strong: false, why: `same company as prospect ${atCompany.company_display || atCompany.company}` }
    const lenders = lendersAtDomain(ctx, domain)
    if (lenders.length) return { strong: false, why: `same firm as lender ${ctx.lenderById.get(lenders[0])?.name ?? ''}`.trim() }
  }
  // A reply ("Re:") that mentions the firm or an outreach address.
  if (/^\s*re\s*:/i.test(m.subject) && /jed[\s-]?capital|jedcapital-group\.com|jedcapitalgrp\.com/i.test(`${m.subject} ${m.bodyPreview}`))
    return { strong: false, why: 'a reply that mentions JED' }
  return null
}

// Checks the mailbox's Junk folder for replies Outlook misfiled. A known
// sender's email is moved back to the Inbox and filed like any other email
// (same AI cost as an inbox email); a likely-but-unsure one goes on the To
// do list. Spam costs nothing — it's matched on metadata only.
async function syncJunkMailbox(
  supabase: SupabaseClient,
  ctx: Context,
  connection: { id: string; account_email: string },
  summary: SyncSummary,
  seen: Set<string>
) {
  const since = new Date(Date.now() - JUNK_LOOKBACK_DAYS * 24 * 60 * 60 * 1000).toISOString()
  const junk = await listJunkMessagesSince(ctx.accessToken, since)
  if (junk.length === 0) return
  const alerted = await instantlyAlertedLeads(supabase, since)
  const candidates = junk
    .filter((m) => !seen.has(m.id) && !(m.internetMessageId && seen.has(m.internetMessageId)))
    .map((m) => ({ m, match: junkMatch(ctx, m, alerted) }))
    .filter((c): c is { m: JunkMessage; match: JunkMatch } => Boolean(c.match))
  if (candidates.length === 0) return

  const keys = candidates.map(({ m }) => `junk:${m.internetMessageId ?? m.id}`)
  // Already handled: flagged before, or the same email already filed (e.g.
  // it also reached a teammate's inbox).
  const internetIds = candidates.map(({ m }) => m.internetMessageId).filter((x): x is string => Boolean(x))
  const [{ data: flagged }, { data: byGraphId }, { data: byInternetId }] = await Promise.all([
    supabase.from('email_findings').select('dedupe_key').in('dedupe_key', keys),
    supabase.from('inbox_messages').select('graph_message_id').in('graph_message_id', candidates.map(({ m }) => m.id)),
    supabase.from('inbox_messages').select('internet_message_id').in('internet_message_id', internetIds.concat('none')),
  ])
  const done = new Set([
    ...(flagged ?? []).map((r) => r.dedupe_key as string),
    ...(byGraphId ?? []).map((r) => r.graph_message_id as string),
    ...(byInternetId ?? []).map((r) => `junk:${r.internet_message_id as string}`),
  ])

  for (const { m, match } of candidates) {
    const key = `junk:${m.internetMessageId ?? m.id}`
    if (done.has(key) || done.has(m.id)) continue
    const sender = m.fromName ? `${m.fromName} (${m.from})` : m.from

    if (!match.strong) {
      await supabase.from('email_findings').upsert(
        {
          kind: 'follow_up',
          title: `Possible reply in your Junk folder: ${sender}`,
          detail: `Outlook put this in Junk. Why it may be real: ${match.why}. If it is, mark it "Not junk" in Outlook. ${m.bodyPreview.slice(0, 200)}`,
          source_from: m.from,
          source_subject: m.subject,
          graph_message_id: m.id,
          dedupe_key: key,
        },
        { onConflict: 'dedupe_key', ignoreDuplicates: true }
      )
      continue
    }

    // Known sender: back to the Inbox, then filed like any inbox email.
    let id = m.id
    let moved = true
    try {
      id = await moveMessageToInbox(ctx.accessToken, m.id)
    } catch (err) {
      moved = false
      console.error('Could not move Junk email to Inbox', m.id, err)
    }
    const message = await getInboxMessage(ctx.accessToken, id)
    const outcome = await processMessage(supabase, ctx, message)
    const where = moved ? 'Found in Junk and moved to the Inbox' : 'Found in Junk (could not move it — still in Junk)'
    const record = {
      ...outcome.record,
      action_taken: [where, outcome.record.action_taken].filter(Boolean).join(' — '),
    }
    await supabase.from('inbox_messages').insert({ ...baseRecord(message, connection.account_email), ...record })
    await notifyOutcome(supabase, ctx, message, record, connection.account_email)
    await supabase.from('email_findings').upsert(
      {
        kind: 'follow_up',
        title: `Reply was in your Junk folder: ${sender}`,
        detail: `${where} (${match.why}). ${moved ? 'Add the sender to Safe Senders so it doesn’t happen again. ' : ''}${String(outcome.record.summary ?? m.bodyPreview).slice(0, 300)}`,
        deal_id: (outcome.record.deal_id as string | undefined) ?? null,
        source_from: m.from,
        source_subject: m.subject,
        graph_message_id: id,
        dedupe_key: key,
      },
      { onConflict: 'dedupe_key', ignoreDuplicates: true }
    )
    seen.add(id)
    if (message.internetMessageId) seen.add(message.internetMessageId)
    summary[outcome.counter]++
    summary.processed++
  }
}

async function connectedMailboxes(supabase: SupabaseClient) {
  const { data } = await supabase.from('outlook_connections').select('account_email')
  return new Set((data ?? []).map((c) => String(c.account_email).toLowerCase()))
}

// Sent by another connected mailbox, to at least one person outside the firm.
function isTeammateOutgoing(message: InboxMessage, teammates: Set<string>, accountEmail: string) {
  if (message.from === accountEmail || !teammates.has(message.from)) return false
  const firm = message.from.split('@')[1]
  return message.to.some((r) => !r.email.endsWith(`@${firm}`))
}

// Reads one mailbox's Sent folder and files emails on deals: sends to
// lenders put the lender on "Lenders sent to" (and are logged + shown in
// Activity); emails to borrowers are logged on their deal. Emails only
// between teammates are skipped. Matching: the thread, the recipient (deal
// contact), or the deal's address/company names in the email.
async function syncSentMailbox(
  supabase: SupabaseClient,
  ctx: Context,
  connection: { id: string; account_email: string; last_sent_synced_at?: string | null },
  maxMessages: number,
  summary: SyncSummary
) {
  // Needs migration 028 (the column exists, even if empty); otherwise skip.
  if (!('last_sent_synced_at' in connection)) return
  const since = connection.last_sent_synced_at ?? new Date(Date.now() - 2 * 24 * 60 * 60 * 1000).toISOString()
  const messages = await listSentMessagesSince(ctx.accessToken, since, maxMessages)
  if (messages.length === maxMessages) summary.moreWaiting = true

  const internetIds = messages.map((m) => m.internetMessageId).filter((x): x is string => Boolean(x))
  const { data: seenRows } = await supabase
    .from('inbox_messages')
    .select('internet_message_id')
    .in('internet_message_id', internetIds.concat('none'))
  const seen = new Set((seenRows ?? []).map((r) => r.internet_message_id as string))
  const firm = ctx.accountEmail.split('@')[1]

  for (const m of messages) {
    if (!(m.internetMessageId && seen.has(m.internetMessageId))) {
      await fileSentMessage(supabase, ctx, connection.account_email, m, firm)
      if (m.internetMessageId) seen.add(m.internetMessageId)
    }
    await supabase.from('outlook_connections').update({ last_sent_synced_at: m.sentDateTime }).eq('id', connection.id)
    connection.last_sent_synced_at = m.sentDateTime
  }
}

async function fileSentMessage(supabase: SupabaseClient, ctx: Context, mailbox: string, m: SentMessage, firm: string | undefined) {
  const external = m.to.filter((r) => !(firm && r.email.endsWith(`@${firm}`)) && r.email !== ctx.accountEmail)
  if (external.length === 0) return // teammates only

  // Cold outreach: mark the prospects as emailed (no deal or lender involved).
  for (const r of external) {
    const p = ctx.prospectByEmail.get(r.email.toLowerCase())
    if (!p) continue
    const update: Record<string, unknown> = { last_emailed_at: m.sentDateTime, updated_at: new Date().toISOString() }
    if (p.status === 'new') update.status = 'emailed'
    await supabase.from('prospects').update(update).eq('id', p.id)
    p.last_emailed_at = m.sentDateTime
    if (p.status === 'new') p.status = 'emailed'
  }

  // Lenders among the recipients (saving new people at known lenders).
  const lenderIds: string[] = []
  for (const r of external) {
    // Referral partners on the email aren't lenders.
    if (referralOnlyPartnerFor(r.email) || ctx.referrerDomains.has(emailDomain(r.email))) continue
    let id = ctx.lenderByEmail.get(r.email) ?? null
    if (!id) {
      id = findLenderBySender(ctx.lenders, ctx.contacts, r.email)
      if (id) {
        await supabase.from('lender_contacts').insert({ lender_id: id, email: r.email, name: personName(r.name) })
        ctx.lenderByEmail.set(r.email, id)
        ctx.contacts.push({ lender_id: id, email: r.email })
      }
    }
    if (id && !lenderIds.includes(id)) lenderIds.push(id)
  }

  // Attachment names often carry the deal ("Project Silver - Lender Teaser.pdf").
  const fileNames = m.hasAttachments ? await getAttachmentNames(ctx.accessToken, m.id).catch(() => [] as string[]) : []
  const textDeals = findDealsByText(ctx.deals, [m.subject, m.bodyText, ...fileNames].join('\n'))
  // One email pitching two or three deals to a lender ("Two Opportunities"
  // with both teasers attached) is logged on every deal it names — in what
  // we wrote and attached, not in an older email quoted below it.
  const pitched = findDealsByText(ctx.deals, [m.subject, ownText(m.bodyText), ...fileNames].join('\n'))
  const multiDeal = lenderIds.length > 0 && pitched.length >= 2 && pitched.length <= 3
  // Our reply in a thread that turned into general talk with a lender
  // (e.g. the APD NDA thread becoming eCapital's Amazon program) isn't
  // about the deal either.
  const general = ctx.generalThreads.has(m.conversationId)
  const dealId =
    (general ? undefined : ctx.threadByConversation.get(m.conversationId)?.dealId) ??
    (general ? undefined : ctx.dealByConversation.get(m.conversationId)) ??
    external.map((r) => ctx.dealByContactEmail.get(r.email)).find(Boolean) ??
    (textDeals.length === 1 ? textDeals[0].id : null) ??
    (multiDeal ? pitched[0].id : null) ??
    // "The one live deal with this lender" only for replies: a fresh pitch
    // (new subject) to a lender is often a different deal — e.g. a $25M
    // teaser to Live Oak landed on Silver Lining just because Live Oak was
    // on it.
    (!general && lenderIds.length === 1 && /^\s*(re|aw)\s*:/i.test(m.subject) ? await onlyLiveDealFor(supabase, ctx, lenderIds[0]) : null) ??
    null

  // Nothing to do with a deal or a lender — e.g. personal mail.
  if (!dealId && lenderIds.length === 0) return
  const extraDealIds = multiDeal && dealId && pitched.some((d) => d.id === dealId) ? pitched.map((d) => d.id).filter((id) => id !== dealId) : []

  const deal = dealId ? ctx.dealById.get(dealId) : undefined
  const actions: string[] = []

  // A deal pitch to people at a firm the CRM doesn't know: that firm is a
  // new lender. Add it (one per email domain) so it shows on the deal's
  // Lenders tab, gets follow-up reminders, and its replies are understood.
  if (dealId && deal && isLenderPitch(m.subject, deal.company_name, ctx.pitchedSubjectsByDeal.get(dealId))) {
    const byDomain = new Map<string, { email: string; name: string | null }[]>()
    for (const r of external) {
      if (ctx.lenderByEmail.has(r.email) || !couldBeNewLender(r.email, ctx.nonLenderDomains, deal.company_name)) continue
      const d = emailDomain(r.email)
      // A domain the CRM already knows is never a new lender: file the
      // person under the existing one when it's clear which, else leave it.
      const existing = await knownLenderForNewPerson(supabase, ctx, d, dealId)
      if (existing.known) {
        if (existing.lenderId) {
          await supabase.from('lender_contacts').insert({ lender_id: existing.lenderId, email: r.email, name: personName(r.name) })
          ctx.lenderByEmail.set(r.email, existing.lenderId)
          ctx.contacts.push({ lender_id: existing.lenderId, email: r.email })
          if (!lenderIds.includes(existing.lenderId)) lenderIds.push(existing.lenderId)
        }
        continue
      }
      byDomain.set(d, [...(byDomain.get(d) ?? []), { email: r.email, name: r.name || null }])
    }
    for (const [domain, people] of byDomain) {
      const sender = mailboxOwner(mailbox) ?? 'The team'
      const added = await autoAddLender(supabase, ctx.lenders, {
        domain,
        people,
        note: `${sender} sent them ${deal.company_name} ("${m.subject}") on ${m.sentDateTime.slice(0, 10)}.`,
      }).catch(() => null)
      if (!added) continue
      rememberLender(ctx, added.lender, people.map((p) => p.email))
      if (!lenderIds.includes(added.lender.id)) lenderIds.push(added.lender.id)
      actions.push(`${added.created ? 'added new lender' : 'linked lender'} ${added.lender.name}`)
    }
  }

  const names = external.map((r) => r.name || r.email).join(', ')
  const preview = ownText(m.bodyText).replace(/\s+/g, ' ').slice(0, 220)
  const { data: recorded, error: recordError } = await supabase.from('inbox_messages').insert({
    graph_message_id: m.id,
    internet_message_id: m.internetMessageId,
    conversation_id: m.conversationId,
    mailbox,
    from_email: mailbox,
    to_emails: external.map((r) => r.email).join(', '),
    subject: m.subject,
    received_at: m.sentDateTime,
    classification: 'sent',
    deal_id: dealId,
    lender_id: lenderIds[0] ?? null,
    summary: preview || null,
    body_text: m.bodyText,
    action_taken: 'Filing…',
  }).select('id').single()
  // Couldn't record it (e.g. already recorded) — don't log anything twice.
  if (recordError || !recorded) return


  if (dealId) {
    if (lenderIds.length) {
      const sender = mailboxOwner(mailbox) ?? 'We'
      for (const lenderId of lenderIds) {
        const lender = ctx.lenderById.get(lenderId)
        // Answering a lender that asked for more info puts the ball back in
        // their court. Only an email carrying files counts as an answer: a
        // "thanks, will send soon" leaves them waiting on us.
        const { data: current } = await supabase
          .from('deal_submissions')
          .select('status')
          .eq('deal_id', dealId)
          .eq('lender_id', lenderId)
          .maybeSingle()
        const answered = current?.status === 'needs_more_info' && Boolean(m.hasAttachments)
        await recordSubmission(supabase, {
          dealId,
          lenderId,
          conversationId: m.conversationId,
          sentOn: m.sentDateTime.slice(0, 10),
          ...(answered ? { status: 'sent' as const } : {}),
        })
        ctx.threadByConversation.set(m.conversationId, { dealId, lenderId })
        await supabase.from('deal_updates').insert({
          deal_id: dealId,
          lender_id: lenderId,
          entry_date: m.sentDateTime.slice(0, 10),
          note: answered
            ? `${sender} replied to ${lender?.name ?? 'the lender'} with the info they asked for.`
            : `Email sent to ${lender?.name ?? 'lender'}: "${m.subject}".`,
          source: 'email',
        })
        await notify(supabase, {
          kind: 'sent',
          title: `Sent: ${deal?.company_name ?? 'deal'} → ${lender?.name ?? 'lender'}`,
          body: `"${m.subject}" — sent by ${mailboxOwner(mailbox) ?? 'your team'}.`,
          dealId,
          lenderId,
        })
        // Our reply can change where they stand ("we couldn't get him to
        // move on the sweep"). Fresh pitches have nothing to re-read yet.
        if (current && current.status !== 'sent')
          await judgeLenderStandingSafe(supabase, dealId, lenderId, {
            receivedAt: m.sentDateTime,
            sent: true,
            from: mailbox,
            to: external.map((r) => r.email).join(', '),
            subject: m.subject,
            body: m.bodyText,
          })
      }
      actions.unshift(`Logged on deal; ${lenderIds.length} lender${lenderIds.length === 1 ? '' : 's'} on "Lenders sent to"`)
      // The other deals this email pitched (the thread stays with the first).
      for (const extraId of extraDealIds) {
        const extra = ctx.dealById.get(extraId)
        for (const lenderId of lenderIds) {
          const lender = ctx.lenderById.get(lenderId)
          await recordSubmission(supabase, { dealId: extraId, lenderId, sentOn: m.sentDateTime.slice(0, 10) })
          await supabase.from('deal_updates').insert({
            deal_id: extraId,
            lender_id: lenderId,
            entry_date: m.sentDateTime.slice(0, 10),
            note: `Email sent to ${lender?.name ?? 'lender'}: "${m.subject}" (the same email also pitched ${deal?.company_name ?? 'another deal'}).`,
            source: 'email',
          })
          await notify(supabase, {
            kind: 'sent',
            title: `Sent: ${extra?.company_name ?? 'deal'} → ${lender?.name ?? 'lender'}`,
            body: `"${m.subject}" — sent by ${mailboxOwner(mailbox) ?? 'your team'}, together with ${deal?.company_name ?? 'another deal'}.`,
            dealId: extraId,
            lenderId,
          })
        }
        actions.push(`also logged on ${extra?.company_name ?? 'another deal'}`)
      }
      const pitched = ctx.pitchedSubjectsByDeal.get(dealId) ?? new Set<string>()
      if (baseSubject(m.subject)) pitched.add(baseSubject(m.subject))
      ctx.pitchedSubjectsByDeal.set(dealId, pitched)
      // A fresh submission just went out: every other lender's draft now
      // copies it word for word (the newest version wins).
      const latest = await loadLatestPitch(supabase, dealId)
      if (latest?.id === recorded.id) {
        const n = await refreshDraftsFromLatestPitch(supabase, dealId).catch(() => 0)
        if (n) actions.push(`${n} other lender draft${n === 1 ? '' : 's'} now match this email`)
      }
    } else {
      await supabase.from('deal_updates').insert({
        deal_id: dealId,
        entry_date: m.sentDateTime.slice(0, 10),
        note: `Email sent to ${names}: "${m.subject}".${preview ? ` ${preview}` : ''}`,
        source: 'email',
      })
      actions.push('Logged on deal')
    }
    ctx.dealByConversation.set(m.conversationId, dealId)
    // Files we send out (e.g. documents the borrower gave us over WhatsApp
    // that we forward to a lender) are deal documents too — save any the
    // deal doesn't have yet (same name and size are skipped).
    if (m.hasAttachments) {
      const files = await getMessageAttachments(ctx.accessToken, m.id).catch(() => [])
      // With two deals on one email, each file goes to the deal its name
      // matches ("Project Silver - Teaser.pdf"); anything else to the first.
      const candidates = ctx.deals.filter((d) => d.id === dealId || extraDealIds.includes(d.id))
      const byDeal = new Map<string, typeof files>()
      for (const f of files) {
        const own = extraDealIds.length ? findDealsByText(candidates, f.name) : []
        const target = own.length === 1 ? own[0].id : dealId
        byDeal.set(target, [...(byDeal.get(target) ?? []), f])
      }
      let saved = 0
      for (const [id, group] of byDeal) saved += await saveAttachments(supabase, id, group).catch(() => 0)
      if (saved) actions.push(`saved ${saved} new document${saved === 1 ? '' : 's'} from the attachments`)
    }
  } else {
    // Plain back-and-forth with a lender (intros, "what do you do", thanks):
    // it lives on the lender's page, under the person, not on a deal.
    const who = lenderIds.map((id) => ctx.lenderById.get(id)?.name).filter(Boolean).join(', ') || 'the lender'
    actions.push(`Not about a deal — kept on ${who}'s page (add it to a deal if it belongs to one)`)
  }


  await supabase.from('inbox_messages').update({ action_taken: actions.join(', ') }).eq('id', recorded.id)
}

// Re-reads one already-recorded email (e.g. a lender reply that couldn't
// be matched to a deal before) and replaces its record with the new result.
export async function reprocessInboxMessage(supabase: SupabaseClient, inboxMessageId: string) {
  const { data: row } = await supabase
    .from('inbox_messages')
    .select('id, graph_message_id, mailbox')
    .eq('id', inboxMessageId)
    .single()
  if (!row) throw new Error('Email record not found')

  // Old records have no mailbox — they all came from the first one connected.
  const connections = await listConnections(supabase)
  const source = connections.find((c) => row.mailbox && c.account_email.toLowerCase() === String(row.mailbox).toLowerCase()) ?? connections[0]
  const ctx = await loadContext(supabase, source?.id)
  const message = await getInboxMessage(ctx.accessToken, row.graph_message_id)

  // A teammate's email to a lender/borrower that was read as incoming mail:
  // re-file it as a sent email (free — no AI).
  if (isTeammateOutgoing(message, await connectedMailboxes(supabase), ctx.accountEmail)) {
    await supabase.from('inbox_messages').delete().eq('id', row.id)
    await fileSentMessage(
      supabase,
      ctx,
      message.from,
      {
        id: message.id,
        internetMessageId: message.internetMessageId,
        conversationId: message.conversationId,
        subject: message.subject,
        sentDateTime: message.receivedDateTime,
        to: message.to,
        bodyText: message.bodyText,
      },
      message.from.split('@')[1]
    )
    return { classification: 'sent' }
  }

  const outcome = await processMessage(supabase, ctx, message)

  await supabase
    .from('inbox_messages')
    .update({ deal_id: null, lender_id: null, summary: null, ...baseRecord(message, source?.account_email), ...outcome.record })
    .eq('id', row.id)
  await notifyOutcome(supabase, ctx, message, outcome.record, source?.account_email)

  return outcome.record
}

async function saveAttachments(
  supabase: SupabaseClient,
  dealId: string,
  attachments: Awaited<ReturnType<typeof getMessageAttachments>>
) {
  // Threads often repeat the same files in every reply; skip anything this
  // deal already has (same name and size).
  const { data: existingDocs } = await supabase.from('documents').select('file_name, file_size').eq('deal_id', dealId)
  const have = new Set((existingDocs ?? []).map((d) => `${d.file_name}|${d.file_size}`))

  let saved = 0
  const newIds: string[] = []
  for (const a of attachments) {
    if (!KEEP_EXT.test(a.name) || a.size > MAX_ATTACHMENT_BYTES) continue
    // Logos and signature images, not documents.
    if (/\.(png|jpe?g)$/i.test(a.name) && a.size < 30 * 1024) continue
    const bytes = Buffer.from(a.contentBytes, 'base64')
    const key = `${a.name}|${bytes.byteLength}`
    if (have.has(key)) continue

    const storagePath = `${dealId}/${Date.now()}-${a.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const { error: uploadError } = await supabase.storage
      .from('borrower-documents')
      .upload(storagePath, bytes, { contentType: a.contentType })
    if (uploadError) continue
    const { data: doc } = await supabase
      .from('documents')
      .insert({
        deal_id: dealId,
        file_name: a.name,
        storage_path: storagePath,
        file_size: bytes.byteLength,
        content_type: a.contentType,
      })
      .select('id')
      .single()
    if (doc?.id) newIds.push(doc.id as string)
    have.add(key)
    saved++
  }
  // Fill in the deal's business name, industry… from the new files (cheap;
  // only fills blanks and placeholder names).
  if (newIds.length) await autofillDeal(supabase, dealId, newIds).catch((err) => console.error('Autofill failed', err))
  // …and refresh the deal's key facts from the new files (cheap).
  if (newIds.length) await buildKeyFacts(supabase, dealId).catch(() => null)
  return saved
}

// Adds what a lender said about what it finances to its notes (skipping a
// line it already has), so matching reads it.
type SizeLimits = { min_loan: number | null; max_loan: number | null; min_ebitda: number | null } | null | undefined

async function addLenderNote(supabase: SupabaseClient, lender: Lender, note: string, size?: SizeLimits) {
  // Size limits the lender stated go in the lender's size fields too, so a
  // "$25-100M, $5M+ EBITDA" lender isn't suggested for a $3M deal.
  const sizeUpdate: Record<string, number> = {}
  if (size?.min_loan && size.min_loan > 0) sizeUpdate.min_loan_amount = size.min_loan
  if (size?.max_loan && size.max_loan > 0) sizeUpdate.max_loan_amount = size.max_loan
  if (size?.min_ebitda && size.min_ebitda > 0) sizeUpdate.min_ebitda = size.min_ebitda
  if (Object.keys(sizeUpdate).length) await supabase.from('lenders').update(sizeUpdate).eq('id', lender.id)
  const text = note.trim()
  if (!text || (lender.mandate_notes ?? '').includes(text)) return Object.keys(sizeUpdate).length > 0
  const stamped = `[${today()} from email] ${text}`
  lender.mandate_notes = lender.mandate_notes ? `${lender.mandate_notes}\n${stamped}` : stamped
  await supabase.from('lenders').update({ mandate_notes: lender.mandate_notes }).eq('id', lender.id)
  return true
}

// A lender's email that isn't about any deal (an intro, "here's what we do",
// their tear sheet): their own materials go on their profile, where they're
// read to fill in what the lender does, and what they said goes in their notes.
async function learnFromLender(supabase: SupabaseClient, ctx: Context, lender: Lender, note: string | null, message: InboxMessage, size?: SizeLimits) {
  const done: string[] = []
  if ((note || size) && (await addLenderNote(supabase, lender, note ?? '', size))) done.push('added to lender mandate notes')
  if (message.hasAttachments) {
    const files = (await getMessageAttachments(ctx.accessToken, message.id).catch(() => [])).filter(
      (a) => KEEP_EXT.test(a.name) && a.size <= MAX_ATTACHMENT_BYTES && !(/\.(png|jpe?g)$/i.test(a.name) && a.size < 30 * 1024)
    )
    const materials = files.length
      ? await lenderMaterialNames(supabase, { lenderName: lender.name, subject: message.subject, body: message.bodyText, names: files.map((a) => a.name) }).catch(
          () => new Set<string>()
        )
      : new Set<string>()
    const toLender = files.filter((a) => materials.has(a.name))
    const saved = toLender.length ? await saveLenderMaterials(supabase, lender.id, toLender).catch(() => 0) : 0
    if (saved) done.push(`${saved} of ${lender.name}'s own materials (tear sheet etc.) added to their profile`)
  }
  return done
}

// A lender reply's files: the lender's own materials (tear sheet, program
// guides, rate sheet) go on the lender's profile, where they're read to
// learn what the lender does; everything else (term sheets, the borrower's
// documents) goes on the deal.
async function saveLenderReplyAttachments(
  supabase: SupabaseClient,
  dealId: string,
  lender: { id: string; name: string } | null | undefined,
  message: { subject: string; bodyText: string },
  attachments: Awaited<ReturnType<typeof getMessageAttachments>>
) {
  const files = attachments.filter(
    (a) => KEEP_EXT.test(a.name) && a.size <= MAX_ATTACHMENT_BYTES && !(/\.(png|jpe?g)$/i.test(a.name) && a.size < 30 * 1024)
  )
  const materials =
    lender && files.length
      ? await lenderMaterialNames(supabase, { lenderName: lender.name, subject: message.subject, body: message.bodyText, names: files.map((a) => a.name) }).catch(
          () => new Set<string>()
        )
      : new Set<string>()
  let toDeal = files.filter((a) => !materials.has(a.name))
  let onLender = 0
  const toLender = files.filter((a) => materials.has(a.name))
  if (lender && toLender.length) {
    try {
      onLender = await saveLenderMaterials(supabase, lender.id, toLender)
    } catch {
      toDeal = files
    }
  }
  const onDeal = toDeal.length ? await saveAttachments(supabase, dealId, toDeal) : 0
  const parts = [
    onDeal ? `saved ${onDeal} attachment${onDeal === 1 ? '' : 's'}` : null,
    onLender && lender ? `${onLender} of ${lender.name}'s own materials (tear sheet etc.) added to their profile` : null,
  ].filter(Boolean)
  return parts.join(', ')
}

// The prospect behind a sender: their own email, or (for a colleague who
// answers for them) the one prospect at that company domain we emailed.
function prospectFor(ctx: Context, email: string): Prospect | null {
  const exact = ctx.prospectByEmail.get(email.toLowerCase())
  if (exact) return exact
  const domain = companyDomain(email)
  if (!domain) return null
  const atCompany = (ctx.prospectsByDomain.get(domain) ?? []).filter((p) => p.status !== 'new')
  return atCompany[0] ?? null
}

const PROSPECT_LABELS: Record<string, string> = {
  not_interested: 'not interested',
  wrong_person: 'says someone else handles it',
  unclear: 'replied',
}

async function handleProspectReply(
  supabase: SupabaseClient,
  ctx: Context,
  message: InboxMessage,
  prospect: Prospect
): Promise<{ counter: Counter; record: Record<string, unknown> }> {
  const reply = await readProspectReply(supabase, prospect, message.subject, ownText(message.bodyText))
  const company = prospect.company_display || prospect.company
  const sender = message.fromName || message.from
  const stamp = { replied_at: message.receivedDateTime, reply_summary: reply.summary, updated_at: new Date().toISOString() }

  if (reply.outcome === 'auto_reply') {
    return {
      counter: 'other',
      record: { classification: 'other', summary: reply.summary, action_taken: `Auto-reply from prospect ${company} — ignored` },
    }
  }

  if (reply.outcome === 'interested') {
    const facility = [prospect.amount, prospect.lender ? `with ${prospect.lender}` : null, prospect.deal_year ? `(${prospect.deal_year})` : null]
      .filter(Boolean)
      .join(' ')
    const person = [prospect.first_name, prospect.last_name].filter(Boolean).join(' ')
    const fromProspect = message.from.toLowerCase() === prospect.email.toLowerCase()
    const { data: created, error } = await supabase
      .from('deals')
      .insert({
        company_name: company,
        contact_name: fromProspect ? person || sender : sender,
        contact_email: message.from,
        contact_phone: fromProspect ? prospect.phone : null,
        website: prospect.website,
        loan_type: 'ABL (AR & Inventory)',
        deal_type: facility ? `Refinance of existing ${facility} facility` : 'Refinance of existing facility',
        description: `${company} replied to JED's outreach: ${reply.summary}${facility ? `\n\nExisting facility (from the ABL Advisor deal tables): ${facility}.` : ''}`,
        notes: [
          `Source: outreach (${prospect.source ?? 'ABL Advisor'}).`,
          person ? `Contacted: ${person}${prospect.title ? `, ${prospect.title}` : ''} (${prospect.email}).` : null,
        ]
          .filter(Boolean)
          .join(' '),
        status: 'new',
        source_message_id: message.id,
      })
      .select('id')
      .single()
    if (error || !created) throw new Error(`Could not create deal: ${error?.message ?? 'unknown error'}`)
    const dealId = created.id as string
    await supabase.from('prospects').update({ ...stamp, status: 'deal', deal_id: dealId }).eq('id', prospect.id)
    prospect.status = 'deal'
    prospect.deal_id = dealId
    await supabase.from('deal_updates').insert({ deal_id: dealId, entry_date: today(), note: `Outreach reply from ${sender}: ${reply.summary}`, source: 'email' })
    const newDeal = { id: dealId, company_name: company, contact_name: sender, status: 'new', ref: `D${ctx.deals.length + 1}` }
    ctx.deals.push(newDeal)
    ctx.dealByRef.set(newDeal.ref, newDeal)
    ctx.dealById.set(dealId, newDeal)
    ctx.dealByContactEmail.set(message.from.toLowerCase(), dealId)
    const actions = [`Created deal "${company}" from an outreach reply`]
    if (message.hasAttachments) {
      const saved = await saveAttachments(supabase, dealId, await getMessageAttachments(ctx.accessToken, message.id))
      if (saved) actions.push(`saved ${saved} attachment${saved === 1 ? '' : 's'}`)
    }
    return {
      counter: 'newDeals',
      record: { classification: 'new_deal', deal_id: dealId, body_text: message.bodyText, summary: reply.summary, action_taken: actions.join(', ') },
    }
  }

  const status = reply.do_not_contact ? 'do_not_contact' : reply.outcome === 'not_interested' ? 'not_interested' : reply.outcome === 'wrong_person' ? 'wrong_person' : 'replied'
  const referral = [reply.referral_name, reply.referral_email].filter(Boolean).join(', ')
  await supabase
    .from('prospects')
    .update({
      ...stamp,
      status,
      ...(referral ? { notes: [prospect.notes, `[${today()}] Pointed us to ${referral}.`].filter(Boolean).join('\n') } : {}),
    })
    .eq('id', prospect.id)
  prospect.status = status
  // Worth a look: they wrote something real, or named the right person.
  if (status === 'replied' || status === 'wrong_person') {
    await notify(supabase, {
      kind: 'needs_review',
      title: `Prospect ${PROSPECT_LABELS[reply.outcome] ?? 'replied'}: ${company}`,
      body: `${sender}: ${reply.summary}${referral ? ` (Pointed to ${referral}.)` : ''} See the Prospects page.`,
    })
  }
  return {
    counter: 'other',
    record: {
      classification: 'other',
      body_text: message.bodyText,
      summary: reply.summary,
      action_taken: `Prospect reply (${PROSPECT_LABELS[reply.outcome] ?? reply.outcome}) — ${company} marked ${status.replace(/_/g, ' ')}`,
    },
  }
}

async function act({
  supabase,
  ctx,
  message,
  classification,
  attachments,
  thread,
  threadDealId = null,
  senderLenderId,
  internal,
}: {
  supabase: SupabaseClient
  ctx: Context
  message: InboxMessage
  classification: EmailClassification
  attachments: Awaited<ReturnType<typeof getMessageAttachments>>
  thread: { dealId: string; lenderId: string } | null
  threadDealId?: string | null
  senderLenderId: string | null
  internal: boolean
}): Promise<{ counter: Counter; record: Record<string, unknown> }> {
  const sender = message.fromName || message.from

  // A reply inside a thread the CRM itself started is a lender reply no
  // matter what the model thought.
  const kind = thread ? 'lender_reply' : classification.kind

  // Safety net: a colleague's email is never a lender reply. Log it on the
  // deal (if the model named one) as an internal note, with no status moves.
  if (internal && kind === 'lender_reply') {
    const ref = classification.lender_reply?.deal_ref
    const dealId = ref ? (ctx.dealByRef.get(ref)?.id ?? null) : null
    const summaryText = classification.lender_reply?.summary ?? classification.reason
    let saved = 0
    if (dealId) {
      await supabase.from('deal_updates').insert({
        deal_id: dealId,
        entry_date: today(),
        note: `Internal email from ${sender}: ${summaryText}`,
        source: 'email',
      })
      if (message.hasAttachments)
        saved = await saveAttachments(supabase, dealId, await getMessageAttachments(ctx.accessToken, message.id)).catch(() => 0)
    }
    return {
      counter: 'other',
      record: {
        classification: 'other',
        deal_id: dealId,
        body_text: dealId ? message.bodyText : null,
        summary: summaryText,
        action_taken: dealId
          ? `Internal email — logged on deal${saved ? `, saved ${saved} attachment${saved === 1 ? '' : 's'}` : ''}`
          : 'Internal email — no action',
      },
    }
  }

  if (kind === 'lender_reply') {
    const reply = classification.lender_reply
    const lenderId = thread?.lenderId ?? senderLenderId
    // General news from a lender (what it lends on, a coverage change, its
    // tear sheet) belongs on the lender's page — even when it comes as a
    // reply in a deal's thread — so it doesn't clutter the deal or move the
    // lender's status on it. Only when a lender is known to keep it on.
    // Read from fields the model already fills (deal_ref null + outcome
    // other + what it finances in mandate_notes / size_limits) — a separate
    // yes/no field pushed the output schema over the API's grammar limit.
    const generalOnly = Boolean(
      reply && lenderId && !reply.deal_ref && reply.outcome === 'other' && (reply.mandate_notes || reply.size_limits)
    )
    const dealId = generalOnly
      ? null
      : thread?.dealId ??
      threadDealId ??
      (reply?.deal_ref ? ctx.dealByRef.get(reply.deal_ref)?.id : undefined) ??
      findDealByText(ctx.deals, `${message.subject}\n${message.bodyText}`)?.id ??
      // Only a reply can fall back to "the one live deal with this lender":
      // a lender's intro or tear sheet (new subject) isn't about any deal.
      (lenderId && /^\s*(re|aw)\s*:/i.test(message.subject) ? await onlyLiveDealFor(supabase, ctx, lenderId) : null) ??
      null
    const lender = lenderId ? ctx.lenderById.get(lenderId) : undefined
    // A lender passing the deal to another firm isn't interested itself.
    const outcome = reply ? (reply.handoff_only ? 'other' : reply.outcome) : null
    const outcomeLabel = outcome ? OUTCOME_LABELS[outcome] : 'Replied'
    const summaryText = reply?.summary ?? classification.reason

    // The rest of this thread follows: general talk stays off the deal until
    // the lender writes about the deal again.
    if (generalOnly) ctx.generalThreads.add(message.conversationId)
    else if (dealId) ctx.generalThreads.delete(message.conversationId)

    if (!dealId) {
      // Not about a deal (an intro, their tear sheet, what they lend on) —
      // still learn what the lender does: its files go on its profile and
      // what it said goes in its notes, so matching knows.
      const learned = lender ? await learnFromLender(supabase, ctx, lender, reply?.mandate_notes ?? null, message, reply?.size_limits) : []
      return {
        counter: 'lenderReplies',
        record: {
          classification: 'lender_reply',
        body_text: message.bodyText,
          lender_id: lenderId,
          // No deal, so no "Declined"/"Interested" — that's about deals.
          summary: summaryText,
          action_taken: learned.length
            ? `Not about a deal — kept on ${lender?.name ?? 'the lender'}'s page, ${learned.join(', ')}`
            : lender && !reply?.deal_ref
              ? `Not about a deal — kept on ${lender.name}'s page`
              : "Couldn't tell which deal this is about — review manually",
        },
      }
    }

    const note = [
      `Lender reply — ${lender?.name ?? sender}: ${outcomeLabel}. ${summaryText}`,
      reply?.requested_items.length ? `Asked for: ${reply.requested_items.join('; ')}.` : null,
    ]
      .filter(Boolean)
      .join(' ')
    await supabase
      .from('deal_updates')
      .insert({ deal_id: dealId, lender_id: lenderId, entry_date: today(), note, source: 'email' })

    const actions = ['Logged on deal']
    const deal = ctx.dealById.get(dealId)
    if (lenderId) {
      // Puts the lender on the deal's "Lenders sent to" list (or updates its
      // status there) and remembers this thread for future replies.
      const { movedFrom } = await recordSubmission(supabase, {
        dealId,
        lenderId,
        status: outcome ? OUTCOME_TO_SUBMISSION[outcome] : undefined,
        conversationId: message.conversationId,
      })
      ctx.threadByConversation.set(message.conversationId, { dealId, lenderId })
      // Our replies in this thread that were read before the CRM knew which
      // deal it was (e.g. a late-night answer synced ahead of the lender's
      // question) get filed on the deal now.
      const filedLate = await fileEarlierSentInThread(supabase, message.conversationId, dealId, lenderId, lender?.name ?? sender)
      if (filedLate) actions.push(`filed ${filedLate} earlier sent email${filedLate === 1 ? '' : 's'} in this thread`)
      // The status comes from the whole conversation with this lender, not
      // this one email (a "can't move forward if…" may already be a pass).
      const standing = await judgeLenderStandingSafe(supabase, dealId, lenderId, {
        receivedAt: message.receivedDateTime,
        sent: false,
        from: message.from,
        to: null,
        subject: message.subject,
        body: message.bodyText,
      })
      actions.push(
        standing
          ? `lender status: ${SUBMISSION_LABELS[standing.to]}`
          : `lender status updated${outcome && OUTCOME_TO_SUBMISSION[outcome] ? ` to ${outcomeLabel}` : ''}`
      )
      if (movedFrom && deal) {
        actions.push(movedFrom === 'old' ? 'moved from Old back to Submitted' : 'moved to Submitted')
        deal.status = 'submitted'
      }
    } else if (deal && ADVANCE_ON_LENDER_REPLY.includes(deal.status)) {
      await supabase.from('deals').update({ status: 'submitted' }).eq('id', dealId)
      actions.push(deal.status === 'old' ? 'moved from Old back to Submitted' : 'moved to Submitted')
      deal.status = 'submitted'
    }

    // Files on a lender thread (term sheets, or the borrower's staff
    // replying-all with the docs a lender asked for) belong on the deal too.
    if (message.hasAttachments) {
      const saved = await saveLenderReplyAttachments(supabase, dealId, lender, message, await getMessageAttachments(ctx.accessToken, message.id)).catch(
        () => ''
      )
      if (saved) actions.push(saved)
    }

    if ((reply?.mandate_notes || reply?.size_limits) && lender && (await addLenderNote(supabase, lender, reply?.mandate_notes ?? '', reply?.size_limits))) actions.push('added to lender mandate notes')

    return {
      counter: 'lenderReplies',
      record: {
        classification: 'lender_reply',
        body_text: message.bodyText,
        deal_id: dealId,
        lender_id: lenderId,
        summary: `${outcomeLabel}: ${summaryText}`,
        action_taken: actions.join(', '),
      },
    }
  }

  if (kind === 'new_deal' && classification.new_deal) {
    const d = classification.new_deal
    const existing =
      (d.existing_deal_ref ? ctx.dealByRef.get(d.existing_deal_ref) : undefined) ??
      findDealByText(ctx.deals, `${message.subject}\n${message.bodyText}`) ??
      undefined

    let dealId: string
    let counter: Counter
    const actions: string[] = []
    if (existing) {
      dealId = existing.id
      counter = 'dealUpdates'
      actions.push('Added to existing deal')
      // The borrower is still engaged, so an Old deal is active again.
      if (existing.status === 'old') {
        await supabase.from('deals').update({ status: 'in_review' }).eq('id', dealId)
        existing.status = 'in_review'
        actions.push('moved from Old back to In review')
      }
    } else {
      const { data: created, error } = await supabase
        .from('deals')
        .insert({
          company_name: d.company_name,
          contact_name: isTeamName(d.contact_name) ? null : d.contact_name,
          // Only fall back to the sender when the sender IS the borrower —
          // a broker's email/phone must never become the deal contact.
          contact_email: borrowerEmail(d.contact_email ?? (d.sender_role === 'borrower' ? message.from : null)),
          contact_phone: isNotBorrowerPhone(d.contact_phone) ? null : d.contact_phone,
          notes: d.referred_by
            ? `Referred by ${d.referred_by}`
            : referralPartnerFor(message.from)
              ? `Referred by ${referralPartnerFor(message.from)!.name}`
              : null,
          industry: d.industry,
          loan_type: d.loan_type,
          deal_type: d.ask,
          description: d.description,
          status: 'new',
          source_message_id: message.id,
        })
        .select('id')
        .single()
      if (error || !created) throw new Error(`Could not create deal: ${error?.message ?? 'unknown error'}`)
      dealId = created.id
      counter = 'newDeals'
      actions.push(`Created deal "${d.company_name}"`)
      // Later emails in the same run can then match it instead of duplicating.
      const newDeal = { id: dealId, company_name: d.company_name, contact_name: d.contact_name, status: 'new', ref: `D${ctx.deals.length + 1}` }
      ctx.deals.push(newDeal)
      ctx.dealByRef.set(newDeal.ref, newDeal)
      ctx.dealById.set(dealId, newDeal)
    }

    const saved = await saveAttachments(supabase, dealId, attachments)
    const docsText = saved ? ` ${saved} new document${saved === 1 ? '' : 's'} attached.` : ''
    await supabase.from('deal_updates').insert({
      deal_id: dealId,
      entry_date: today(),
      note: existing
        ? `Follow-up email from ${sender}: "${message.subject}".${docsText} ${d.description}`
        : `Auto-imported from email from ${sender}${d.referred_by ? ` (broker/referral: ${d.referred_by})` : ''}: "${message.subject}".${docsText}`,
      source: 'email',
    })

    return {
      counter,
      record: {
        classification: 'new_deal',
        body_text: message.bodyText,
        deal_id: dealId,
        summary: d.description,
        action_taken: `${actions.join(', ')}.${docsText}`,
      },
    }
  }

  // A lender's small talk in a deal's thread that doesn't name the deal
  // ("anything else in the hopper?", the Amazon program in the old APD NDA
  // thread) is about the relationship, not the deal: keep it on the
  // lender's page.
  const threadDeal = threadDealId ? ctx.deals.find((d) => d.id === threadDealId) : undefined
  const namesThreadDeal = Boolean(
    threadDeal && findDealsByText([threadDeal], `${message.subject}\n${ownText(message.bodyText)}`).length
  )
  if (threadDealId && !internal && senderLenderId && threadDeal && !namesThreadDeal) {
    const lender = ctx.lenderById.get(senderLenderId)
    ctx.generalThreads.add(message.conversationId)
    return {
      counter: 'other',
      record: {
        classification: 'other',
        lender_id: senderLenderId,
        body_text: message.bodyText,
        summary: classification.reason,
        action_taken: `Not about a deal — kept on ${lender?.name ?? 'the lender'}'s page`,
      },
    }
  }

  // Nothing to act on, but it's part of a deal's thread (a borrower
  // confirming a meeting): keep it on the deal so its summary and next step
  // see it.
  if (threadDealId && !internal) {
    await supabase.from('deal_updates').insert({
      deal_id: threadDealId,
      entry_date: today(),
      note: `Email from ${sender}: ${classification.reason}`,
      source: 'email',
    })
    return {
      counter: 'other',
      record: {
        classification: 'other',
        deal_id: threadDealId,
        body_text: message.bodyText,
        summary: classification.reason,
        action_taken: 'Logged on deal (same email thread)',
      },
    }
  }

  return {
    counter: 'other',
    record: { classification: 'other', summary: classification.reason, action_taken: 'No action' },
  }
}

// A person files an email on a deal by hand (no AI). Logs it on the deal,
// saves its attachments, and for a lender reply puts the lender on the
// deal's "Lenders sent to" list and remembers the thread so later replies
// match on their own.
export async function assignInboxMessageToDeal(
  supabase: SupabaseClient,
  inboxMessageId: string,
  dealId: string,
  how = 'Filed on deal by hand',
  // "Also add to deal": one email about two deals stays filed where it is
  // and is logged on this deal too (lender on "Lenders sent to").
  { also = false }: { also?: boolean } = {}
) {
  const { data: row } = await supabase
    .from('inbox_messages')
    .select('id, graph_message_id, mailbox, classification, from_email, to_emails, subject, summary, lender_id, conversation_id, body_text, deal_id, received_at')
    .eq('id', inboxMessageId)
    .single()
  if (!row) throw new Error('Email record not found')
  const { data: deal } = await supabase.from('deals').select('id, company_name').eq('id', dealId).single()
  if (!deal) throw new Error('Deal not found')

  const alreadyHere = row.deal_id === dealId
  const isLenderReply = row.classification === 'lender_reply'

  // Which lender: the one already recorded, else recognize it from the
  // sender's email (and save the sender as that lender's contact).
  const isSent = row.classification === 'sent'
  let lenderId = row.lender_id as string | null
  const lookupEmails = isSent ? String(row.to_emails ?? '').split(',').map((e) => e.trim()).filter(Boolean) : [row.from_email]
  if (!lenderId && (isLenderReply || isSent) && lookupEmails.length) {
    const [{ data: lenderRows }, { data: contactRows }] = await Promise.all([
      supabase.from('lenders').select('*'),
      supabase.from('lender_contacts').select('lender_id, email'),
    ])
    const { lenders, contacts } = realLenders(lenderRows, contactRows)
    for (const email of lookupEmails) {
      lenderId = findLenderBySender((lenders ?? []) as Lender[], contacts ?? [], email)
      if (lenderId) {
        if (!(contacts ?? []).some((c) => c.email?.toLowerCase() === email.toLowerCase()))
          await supabase.from('lender_contacts').insert({ lender_id: lenderId, email })
        break
      }
    }
  }
  const { data: lender } = lenderId
    ? await supabase.from('lenders').select('id, name').eq('id', lenderId).single()
    : { data: null }
  const who = lender?.name ?? row.from_email ?? 'someone'
  const summary = row.summary ? ` ${row.summary}` : ''

  if (also && row.deal_id && row.deal_id !== dealId) {
    const { data: first } = await supabase.from('deals').select('company_name').eq('id', row.deal_id).single()
    const sentOn = row.received_at ? String(row.received_at).slice(0, 10) : today()
    await supabase.from('deal_updates').insert({
      deal_id: dealId,
      lender_id: lender?.id ?? null,
      entry_date: sentOn,
      note: `${isSent ? `Email sent to ${lender?.name ?? row.to_emails ?? 'recipient'}` : isLenderReply ? `Lender reply — ${who}` : `Email from ${who}`}: "${row.subject ?? ''}" (same email as on ${first?.company_name ?? 'another deal'}).`,
      source: 'email',
    })
    if ((isLenderReply || isSent) && lender)
      await recordSubmission(supabase, {
        dealId,
        lenderId: lender.id,
        ...(isSent ? { sentOn } : { status: statusFromReplySummary(row.summary) }),
      })
    if ((isLenderReply || isSent) && lender) await judgeLenderStandingSafe(supabase, dealId, lender.id, {
      receivedAt: String(row.received_at ?? new Date().toISOString()),
      sent: isSent,
      from: row.from_email,
      to: row.to_emails,
      subject: row.subject,
      body: row.body_text,
    })
    const note = `also logged on ${deal.company_name}${lender && (isLenderReply || isSent) ? ` (${lender.name} on "Lenders sent to")` : ''}`
    const { data: current } = await supabase.from('inbox_messages').select('action_taken').eq('id', row.id).single()
    await supabase
      .from('inbox_messages')
      .update({ action_taken: [current?.action_taken, note].filter(Boolean).join(', ') })
      .eq('id', row.id)
    return note
  }

  if (!alreadyHere) {
    await supabase.from('deal_updates').insert({
      deal_id: dealId,
      lender_id: lender?.id ?? null,
      entry_date: today(),
      note: isLenderReply
        ? `Lender reply — ${who}:${summary}`
        : isSent
          ? `Email sent to ${lender?.name ?? row.to_emails ?? 'recipient'}: "${row.subject ?? ''}".`
          : `Email from ${who}: "${row.subject ?? ''}".${summary}`,
      source: 'email',
    })
  }

  const actions = [how]
  if ((isLenderReply || isSent) && lender) {
    await recordSubmission(supabase, {
      dealId,
      lenderId: lender.id,
      conversationId: row.conversation_id,
      status: isSent ? undefined : statusFromReplySummary(row.summary),
    })
    actions.push(`${lender.name} added to "Lenders sent to"`)
    const standing = await judgeLenderStandingSafe(supabase, dealId, lender.id, {
      receivedAt: String(row.received_at ?? new Date().toISOString()),
      sent: isSent,
      from: row.from_email,
      to: row.to_emails,
      subject: row.subject,
      body: row.body_text,
    })
    if (standing?.changed) actions.push(`status: ${SUBMISSION_LABELS[standing.to]}`)
  }

  // Attachments and full text from Outlook (free) — best effort.
  let bodyText = row.body_text as string | null
  try {
    const connections = await listConnections(supabase)
    const source =
      connections.find((c) => row.mailbox && c.account_email.toLowerCase() === String(row.mailbox).toLowerCase()) ?? connections[0]
    if (source) {
      const { accessToken } = await getValidAccessToken(supabase, source.id)
      const message = await getInboxMessage(accessToken, row.graph_message_id)
      bodyText = bodyText ?? message.bodyText
      if (message.hasAttachments) {
        const files = await getMessageAttachments(accessToken, message.id)
        if (isLenderReply && lender) {
          const saved = await saveLenderReplyAttachments(supabase, dealId, lender, message, files)
          if (saved) actions.push(saved)
        } else {
          const saved = await saveAttachments(supabase, dealId, files)
          if (saved) actions.push(`${saved} attachment${saved === 1 ? '' : 's'} saved`)
        }
      }
    }
  } catch {
    // Email no longer reachable in Outlook — the log entry is still made.
  }

  await supabase
    .from('inbox_messages')
    .update({ deal_id: dealId, lender_id: lender?.id ?? null, body_text: bodyText, action_taken: actions.join(', ') })
    .eq('id', row.id)

  // The rest of the thread comes along (e.g. the original pitch the CRM
  // couldn't place), so the deal shows it and drafts can copy it.
  if (row.conversation_id) {
    const { data: moved } = await supabase
      .from('inbox_messages')
      .update({ deal_id: dealId, ...(lender ? { lender_id: lender.id } : {}) })
      .eq('conversation_id', row.conversation_id)
      .is('deal_id', null)
      .select('id')
    if (moved?.length) {
      actions.push(`${moved.length} earlier email${moved.length === 1 ? '' : 's'} in the thread filed too`)
      await supabase.from('inbox_messages').update({ action_taken: actions.join(', ') }).eq('id', row.id)
    }
  }
  // Other lenders' unsent drafts copy the deal's latest pitch.
  if (isSent && lender) await refreshDraftsFromLatestPitch(supabase, dealId).catch(() => 0)

  if (!alreadyHere) await notify(supabase, {
    kind: isLenderReply ? 'lender_reply' : 'deal_update',
    title: `${isLenderReply ? `${who} replied on ${deal.company_name}` : `Deal updated: ${deal.company_name}`}${
      mailboxLabel(row.mailbox as string | null, isSent) ? ` · ${mailboxLabel(row.mailbox as string | null, isSent)}` : ''
    }`,
    body: `${row.subject ? `"${row.subject}" — ` : ''}${row.summary ?? ''} (filed by hand)`,
    dealId,
    lenderId: lender?.id ?? null,
  })
  return actions.join(', ')
}

// An email the CRM filed on the wrong deal, moved by hand (no AI, free) to
// another deal — or to a new one made from it. What the email put on the
// wrong deal comes along: its log entries, the files it brought, its thread,
// and (for a lender reply) the lender on "Lenders sent to". Nothing is
// deleted, only moved.
export async function moveInboxMessageToDeal(
  supabase: SupabaseClient,
  inboxMessageId: string,
  target: { dealId: string } | { newDealName: string }
) {
  const { data: row } = await supabase
    .from('inbox_messages')
    .select('id, graph_message_id, mailbox, classification, subject, summary, lender_id, conversation_id, deal_id, received_at')
    .eq('id', inboxMessageId)
    .single()
  if (!row) throw new Error('Email record not found')

  let dealId: string
  let created = false
  if ('newDealName' in target) {
    const name = target.newDealName.trim()
    if (!name) throw new Error('Give the new deal a name')
    const { data: deal, error } = await supabase
      .from('deals')
      .insert({ company_name: name, description: row.summary, status: 'new', source_message_id: row.graph_message_id })
      .select('id')
      .single()
    if (error || !deal) throw new Error(`Could not create the deal: ${error?.message ?? 'unknown error'}`)
    dealId = deal.id
    created = true
  } else {
    dealId = target.dealId
  }
  const { data: deal } = await supabase.from('deals').select('id, company_name').eq('id', dealId).single()
  if (!deal) throw new Error('Deal not found')

  const oldDealId = row.deal_id as string | null
  if (!oldDealId || oldDealId === dealId) {
    return assignInboxMessageToDeal(supabase, row.id, dealId, created ? `New deal "${deal.company_name}" made from this email` : undefined)
  }
  const { data: oldDeal } = await supabase.from('deals').select('company_name').eq('id', oldDealId).single()
  const since = new Date(new Date(String(row.received_at ?? Date.now())).getTime() - 60 * 60 * 1000).toISOString()

  // The thread's emails that went to the wrong deal with it.
  const { data: threadRows } = row.conversation_id
    ? await supabase.from('inbox_messages').select('id, subject, summary').eq('conversation_id', row.conversation_id).eq('deal_id', oldDealId)
    : { data: [row] }
  const rows = threadRows?.length ? threadRows : [row]

  // Their log entries: the note quotes the subject or repeats the summary.
  const topic = (s: string | null) => String(s ?? '').replace(/^\s*((re|fw|fwd|aw)\s*:\s*)+/i, '').trim()
  const subjects = [...new Set(rows.map((r) => topic(r.subject)).filter((s) => s.length >= 5))]
  const summaries = rows.map((r) => String(r.summary ?? '').trim()).filter((s) => s.length >= 20)
  const { data: notes } = await supabase
    .from('deal_updates')
    .select('id, note')
    .eq('deal_id', oldDealId)
    .eq('source', 'email')
    .gte('created_at', since)
  const noteIds = (notes ?? [])
    .filter((n) => subjects.some((s) => n.note.includes(`${s}"`)) || summaries.some((s) => n.note.includes(s)))
    .map((n) => n.id)
  if (noteIds.length) await supabase.from('deal_updates').update({ deal_id: dealId }).in('id', noteIds)

  // Files it brought: same name and size, saved after the email arrived.
  let movedFiles = 0
  try {
    const connections = await listConnections(supabase)
    const source =
      connections.find((c) => row.mailbox && c.account_email.toLowerCase() === String(row.mailbox).toLowerCase()) ?? connections[0]
    if (source) {
      const { accessToken } = await getValidAccessToken(supabase, source.id)
      const files = await getMessageAttachments(accessToken, row.graph_message_id)
      const names = new Set(files.map((f) => f.name))
      if (names.size) {
        const { data: docs } = await supabase
          .from('documents')
          .select('id, file_name, file_size')
          .eq('deal_id', oldDealId)
          .in('file_name', [...names])
          .gte('created_at', since)
        const sizes = new Set(files.map((f) => `${f.name}|${Buffer.from(f.contentBytes, 'base64').byteLength}`))
        const ids = (docs ?? []).filter((d) => sizes.has(`${d.file_name}|${d.file_size}`)).map((d) => d.id)
        if (ids.length) {
          await supabase.from('documents').update({ deal_id: dealId }).in('id', ids)
          movedFiles = ids.length
        }
      }
    }
  } catch {
    // Email no longer reachable in Outlook — files stay; move them on the deal page.
  }

  // What the CRM filled in on the wrong deal from those files (description,
  // website, contact…) goes with them: off the old deal, onto the new one
  // where that field is still empty. A field someone has changed since is kept.
  const undone = movedFiles ? await moveAutofill(supabase, oldDealId, dealId, since) : []

  // A lender put on "Lenders sent to" only by this thread — our pitch to it
  // or its reply — moves off the wrong deal with it.
  const { data: threadLenders } = await supabase
    .from('inbox_messages')
    .select('lender_id')
    .in('id', rows.map((r) => r.id))
    .not('lender_id', 'is', null)
  for (const lenderId of new Set((threadLenders ?? []).map((t) => t.lender_id as string))) {
    const { count } = await supabase
      .from('inbox_messages')
      .select('id', { count: 'exact', head: true })
      .eq('deal_id', oldDealId)
      .eq('lender_id', lenderId)
      .not('id', 'in', `(${rows.map((r) => r.id).join(',')})`)
    if (count) continue
    const { data: there } = await supabase.from('deal_submissions').select('id').eq('deal_id', dealId).eq('lender_id', lenderId).maybeSingle()
    if (there) await supabase.from('deal_submissions').delete().eq('deal_id', oldDealId).eq('lender_id', lenderId)
    else await supabase.from('deal_submissions').update({ deal_id: dealId }).eq('deal_id', oldDealId).eq('lender_id', lenderId)
  }

  // Now on the right deal: the thread, then the usual filing (lender on
  // "Lenders sent to", any files not moved above), with no second log entry.
  await supabase.from('inbox_messages').update({ deal_id: dealId }).in('id', rows.map((r) => r.id))
  if (!noteIds.length) {
    await supabase.from('deal_updates').insert({
      deal_id: dealId,
      entry_date: today(),
      note: `Email: "${row.subject ?? ''}".${row.summary ? ` ${row.summary}` : ''}`,
      source: 'email',
    })
  }
  const how = [
    created ? `New deal "${deal.company_name}" made from this email` : `Moved from ${oldDeal?.company_name ?? 'another deal'} by hand`,
    rows.length > 1 ? `${rows.length - 1} other email${rows.length === 2 ? '' : 's'} in the thread moved too` : null,
    movedFiles ? `${movedFiles} file${movedFiles === 1 ? '' : 's'} moved` : null,
    undone.length ? `${undone.join(', ')} taken off ${oldDeal?.company_name ?? 'the old deal'}` : null,
  ]
    .filter(Boolean)
    .join(', ')
  const result = await assignInboxMessageToDeal(supabase, row.id, dealId, how)

  // Both deals' summary, key facts and next step are rewritten from what each
  // now holds (a few cents each), so the old one stops talking about this email.
  await Promise.all([buildKeyFacts(supabase, oldDealId), buildKeyFacts(supabase, dealId)].map((p) => p.catch(() => null)))
  return result
}

// Undo what autofill wrote on `fromId` (per its "Filled in from the
// documents: …" log entry since `since`) and give it to `toId` instead.
// Returns the fields taken off.
async function moveAutofill(supabase: SupabaseClient, fromId: string, toId: string, since: string) {
  const { data: notes } = await supabase
    .from('deal_updates')
    .select('id, note')
    .eq('deal_id', fromId)
    .eq('source', 'ai')
    .like('note', 'Filled in from the documents:%')
    .gte('created_at', since)
  if (!notes?.length) return []
  const cols = 'company_name, industry, website, description, contact_name, contact_email, contact_phone'
  const [{ data: from }, { data: to }] = await Promise.all([
    supabase.from('deals').select(cols).eq('id', fromId).single(),
    supabase.from('deals').select(cols).eq('id', toId).single(),
  ])
  if (!from || !to) return []
  const FIELDS: Record<string, keyof typeof from> = {
    industry: 'industry',
    website: 'website',
    phone: 'contact_phone',
    email: 'contact_email',
    contact: 'contact_name',
  }
  const clear: Record<string, null> = {}
  const give: Record<string, string> = {}
  const undone: string[] = []
  for (const n of notes) {
    const changes = n.note.replace(/^Filled in from the documents:\s*/, '').replace(/\.$/, '').split('; ')
    for (const c of changes) {
      const [label, value] = c.split(' → ').map((s: string) => s.trim())
      if (label === 'description') {
        if (!from.description) continue
        clear.description = null
        give.description = from.description
        undone.push('description')
        continue
      }
      const col = FIELDS[label]
      // Still exactly what autofill wrote — nobody has changed it since.
      if (!col || !value || String(from[col] ?? '') !== value) continue
      clear[col] = null
      if (!to[col] || to[col] === 'Other') give[col] = value
      undone.push(label)
    }
  }
  if (!undone.length) return []
  // The new deal keeps its own description if it already had a real one;
  // the email summary it was made with is replaced by the documents' version.
  if (give.description && to.description && to.description !== from.description) {
    const { data: made } = await supabase.from('deals').select('source_message_id').eq('id', toId).single()
    if (!made?.source_message_id) delete give.description
  }
  await supabase.from('deals').update(clear).eq('id', fromId)
  if (Object.keys(give).length) await supabase.from('deals').update(give).eq('id', toId)
  await supabase.from('deal_updates').update({ deal_id: toId }).in('id', notes.map((n) => n.id))
  return [...new Set(undone)]
}

// Calendar replies ("Accepted: APD call") aren't deal emails.
export function isCalendarReply(subject: string | null | undefined) {
  return /^\s*(accepted|declined|tentative|tentatively accepted|canceled|cancelled|updated invitation|invitation)\s*:/i.test(subject ?? '')
}

// Free (no AI) second look at deal emails the CRM couldn't place: deals pick
// up new names over time (a code name, an alias in the notes), so an email
// that didn't match when it arrived often does a day later. Files every
// sent email / lender reply from the last month that now matches exactly
// one deal, the same way filing by hand does.
export async function refileUnmatched(supabase: SupabaseClient, days = 30) {
  const ctx = await loadContext(supabase)
  const since = new Date(Date.now() - days * 86400000).toISOString()
  const { data: rows } = await supabase
    .from('inbox_messages')
    .select('id, subject, body_text, summary, classification, action_taken')
    .is('deal_id', null)
    .in('classification', ['sent', 'lender_reply'])
    .gte('received_at', since)
    .limit(300)
  let filed = 0
  for (const r of rows ?? []) {
    if (isCalendarReply(r.subject as string)) continue
    // The AI already decided it's about the lender in general, not a deal.
    if (/Not about a deal/.test(String(r.action_taken ?? ''))) continue
    const text = `${r.subject ?? ''}\n${r.body_text ? ownText(String(r.body_text)) : (r.summary ?? '')}`
    const deal = findDealByText(ctx.deals, text)
    if (!deal) continue
    try {
      await assignInboxMessageToDeal(supabase, r.id as string, deal.id, 'Filed automatically on a second look (matched the deal name)')
      filed++
    } catch {
      // Leave it for the Inbox page.
    }
  }
  return filed
}

// How many deal-looking emails from the last two weeks still need filing.
export async function countUnfiled(supabase: SupabaseClient, days = 14) {
  const since = new Date(Date.now() - days * 86400000).toISOString()
  const { data } = await supabase
    .from('inbox_messages')
    .select('subject, action_taken')
    .is('deal_id', null)
    .in('classification', ['sent', 'lender_reply'])
    .gte('received_at', since)
    .limit(1000)
  return (data ?? []).filter((r) => !isCalendarReply(r.subject as string) && !/Not about a deal/.test(String(r.action_taken ?? ''))).length
}
