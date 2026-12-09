import { z } from 'zod'
import { INDUSTRY_CATEGORIES, LOAN_TYPE_CATEGORIES, type IndustryCategory, type LoanTypeCategory } from '@/lib/deals/categories'

export const LENDER_OUTCOMES = ['interested', 'needs_more_info', 'term_sheet', 'declined', 'other'] as const

export const OUTCOME_LABELS: Record<(typeof LENDER_OUTCOMES)[number], string> = {
  interested: 'Interested',
  needs_more_info: 'Needs more info',
  term_sheet: 'Term sheet / offer',
  declined: 'Declined',
  other: 'Replied',
}

// First-pass sort by the cheap model: just "could this matter?"
export const TriageSchema = z.object({
  kind: z.enum(['new_deal', 'lender_reply', 'other']),
  reason: z.string().describe('One short line.'),
})

export const EmailClassificationSchema = z.object({
  kind: z
    .enum(['new_deal', 'lender_reply', 'other'])
    .describe(
      'new_deal = someone (borrower, broker, referral partner) presenting a financing request for a specific business, or sending more info on one. lender_reply = a lender/funder responding about a deal that was submitted to them. other = everything else (newsletters, lender marketing blasts about their own products, internal chatter, notifications, personal mail).'
    ),
  reason: z.string().describe('One short line explaining the classification.'),
  new_deal: z
    .object({
      existing_deal_ref: z
        .string()
        .nullable()
        .describe('The D# of a deal in the provided list if this email is clearly about that same company (more info, more documents). Null if it is a new company.'),
      company_name: z.string().describe('The borrower company name.'),
      sender_role: z
        .enum(['borrower', 'broker_or_referral'])
        .describe('borrower = the sender owns/runs the borrowing business. broker_or_referral = the sender is another broker, advisor, banker or referral partner sending the deal on the borrower\'s behalf.'),
      contact_name: z
        .string()
        .nullable()
        .describe('The BORROWER\'s contact person (owner/officer of the business) — never the broker or referral sender. Null if not given.'),
      contact_email: z
        .string()
        .nullable()
        .describe('The BORROWER\'s email if it appears in the email body or signature. Never the broker\'s email. Null if not given.'),
      contact_phone: z
        .string()
        .nullable()
        .describe('The BORROWER\'s phone if it appears anywhere in the email (often listed by the broker). Never the broker\'s phone. Null if not given.'),
      referred_by: z
        .string()
        .nullable()
        .describe('When sender_role is broker_or_referral: the sender\'s name, firm, email and phone in one line, e.g. "Nathaniel Price, ABC Capital — nprice@abc.com, 555-123-4567". Null when the borrower sent it directly.'),
      // Plain strings, not enums: two long enums made the compiled output
      // grammar too large for the API (400 "compiled grammar is too large").
      // classify.ts maps the answer onto the category lists.
      industry: z
        .string()
        .nullable()
        .describe(`Exactly one of: ${INDUSTRY_CATEGORIES.join(' | ')}. Null if unclear.`),
      loan_type: z
        .string()
        .nullable()
        .describe(`Exactly one of: ${LOAN_TYPE_CATEGORIES.join(' | ')}. Null if unclear.`),
      ask: z.string().nullable().describe('Short: amount and type of financing requested, if stated.'),
      description: z.string().describe('2-5 sentence plain rundown of the deal as presented in the email. Only facts stated in the email.'),
    })
    .nullable()
    .describe('Fill only when kind is new_deal, otherwise null.'),
  lender_reply: z
    .object({
      deal_ref: z
        .string()
        .nullable()
        .describe('The D# of the deal this reply is about, from the provided list. Null if you cannot tell.'),
      outcome: z.enum(LENDER_OUTCOMES),
      summary: z.string().describe('1-2 sentences: what the lender said.'),
      requested_items: z.array(z.string()).describe('Specific documents or answers the lender asked for. Empty if none.'),
      mandate_notes: z
        .string()
        .nullable()
        .describe('New facts the lender stated about what it does or does not finance (size, industries, collateral, geography, EBITDA/revenue minimums, structure it requires such as a cash sweep or lockbox, who at the lender covers which industry or size). When it passes, include WHY if the reason is about the kind of deal rather than this one borrower (e.g. "Cash-flow loans only for $10MM+ EBITDA", "Won\'t lend on NY Medicaid AR without a daily sweep"). Null if none.'),
      size_limits: z
        .object({
          min_loan: z.number().nullable().describe('Smallest loan/deal size they do, in dollars (e.g. 25000000). Null if not stated.'),
          max_loan: z.number().nullable().describe('Largest loan/deal size they do, in dollars. Null if not stated.'),
          min_ebitda: z.number().nullable().describe('Minimum EBITDA they require, in dollars (e.g. 5000000). Null if not stated.'),
        })
        .nullable()
        .describe('Only when the lender states its general size limits ("$25-100M deal size, $5-25M EBITDA"). Null otherwise.'),
      about_deal: z
        .boolean()
        .describe('True when the lender says anything about the deal itself: interest, a question, a document request, terms, or a pass (including a pass for a general reason like "we only do $10MM+"). False when the email only shares general information that is not about any deal — what it lends on, a new program, a team or coverage change, a market update, an intro or a tear sheet — even when it arrives as a reply in a deal\'s email thread.'),
      handoff_only: z
        .boolean()
        .describe('True when the sender is only passing the deal to someone at a DIFFERENT firm (e.g. "please meet Eddie from Valley Bank, he is interested"). The interest belongs to that other person, not to the sender. False otherwise.'),
    })
    .nullable()
    .describe('Fill only when kind is lender_reply, otherwise null.'),
  people: z
    .array(
      z.object({
        name: z.string(),
        firm: z.string().nullable(),
        title: z.string().nullable(),
        email: z.string().nullable(),
        phone: z.string().nullable(),
        role: z.enum(['lender', 'broker', 'borrower', 'unknown']),
        why: z.string().describe('One short line: why they are mentioned, e.g. "Introduced by Joe at Gibraltar for APD".'),
      })
    )
    .describe('People this email introduces, refers or lists as contacts, other than the sender. Only as written in the sender\'s own message. Empty for most emails.'),
  action_items: z
    .array(
      z.object({
        type: z.enum(['lender_request', 'follow_up', 'possible_deal']),
        text: z.string().describe('One short line saying what to do, e.g. "Send Chase the AR aging report".'),
        deal_ref: z.string().nullable().describe('The D# of the deal it relates to, if any.'),
      })
    )
    .describe('Things that would otherwise get lost. Empty for most emails.'),
})

type RawClassification = z.infer<typeof EmailClassificationSchema>
type RawNewDeal = NonNullable<RawClassification['new_deal']>

export type EmailClassification = Omit<RawClassification, 'new_deal'> & {
  new_deal:
    | (Omit<RawNewDeal, 'industry' | 'loan_type'> & {
        industry: IndustryCategory | null
        loan_type: LoanTypeCategory | null
      })
    | null
}

function toCategory<T extends string>(list: readonly T[], value: string | null): T | null {
  if (!value) return null
  const v = value.trim().toLowerCase()
  return list.find((c) => c.toLowerCase() === v) ?? list.find((c) => c === 'Other') ?? null
}

// Snap the model's free-text industry / loan type onto the fixed lists.
export function normalizeClassification(raw: RawClassification): EmailClassification {
  if (!raw.new_deal) return { ...raw, new_deal: null }
  return {
    ...raw,
    new_deal: {
      ...raw.new_deal,
      industry: toCategory(INDUSTRY_CATEGORIES, raw.new_deal.industry),
      loan_type: toCategory(LOAN_TYPE_CATEGORIES, raw.new_deal.loan_type),
    },
  }
}
