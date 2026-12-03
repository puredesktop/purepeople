import { normalizeEmail } from './contactsModel'
import type { ContactRecord, EncounterRecord, PeopleStore } from '../types'

export type WarmthTier = 'warm' | 'steady' | 'cooling' | 'cold'
export type WarmthFilter = 'all' | 'cooling_vips' | 'cooling' | 'warm' | 'cold'
export type CadencePreset = 14 | 30 | 60 | 90
export type CheckInTone = 'warm' | 'concise' | 'executive'

export const CADENCE_PRESETS: readonly CadencePreset[] = [14, 30, 60, 90]

const MS_PER_DAY = 86_400_000
const DEFAULT_VIP_CADENCE_DAYS = 30
const DEFAULT_CUSTOMER_CADENCE_DAYS = 45
const DEFAULT_STANDARD_CADENCE_DAYS = 90
const FALLBACK_UNKNOWN_DAYS = 180

export interface ContactWarmthAssessment {
  contact: ContactRecord
  isVip: boolean
  daysSinceLastTouch: number
  lastTouchAt: string
  lastTouchContext?: string
  expectedCadenceDays: number
  cadenceSource: 'custom' | 'vip-default' | 'customer-default' | 'default'
  interactionCount: number
  frequencyBonus: number
  cadenceRatio: number
  warmthScore: number
  tier: WarmthTier
  isCoolingVip: boolean
  overdueDays: number
  urgencyScore: number
  decayReason: string
}

export interface WarmthRadarSummary {
  totalContacts: number
  vipCount: number
  coolingVipCount: number
  coolingCount: number
  coldCount: number
  steadyCount: number
  warmCount: number
  averageWarmth: number
}

export interface WarmthRadarResult {
  all: ContactWarmthAssessment[]
  filtered: ContactWarmthAssessment[]
  summary: WarmthRadarSummary
}

export interface CheckInDraft {
  contactId: string
  to: { name: string; email: string }
  subject: string
  body: string
  tone: CheckInTone
  contextSummary: string
  generatedAt: string
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function parseTimestamp(value: string | undefined): number | null {
  if (!value) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

function resolveNowMs(now: number | string | undefined): number {
  if (typeof now === 'number' && Number.isFinite(now)) return now
  if (typeof now === 'string') {
    const parsed = Date.parse(now)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

/** Determine whether a contact is treated as a VIP relationship. */
export function isContactVip(contact: ContactRecord): boolean {
  if (typeof contact.isVip === 'boolean') return contact.isVip
  return (contact.tags ?? []).some(tag => tag.trim().toLowerCase() === 'vip')
}

/** Resolve the expected check-in cadence (in days) and where it came from. */
export function resolveExpectedCadence(contact: ContactRecord): {
  days: number
  source: ContactWarmthAssessment['cadenceSource']
} {
  if (
    typeof contact.cadenceDays === 'number' &&
    Number.isFinite(contact.cadenceDays) &&
    contact.cadenceDays >= 1
  ) {
    return { days: clamp(Math.round(contact.cadenceDays), 1, 365), source: 'custom' }
  }
  if (isContactVip(contact)) {
    return { days: DEFAULT_VIP_CADENCE_DAYS, source: 'vip-default' }
  }
  if (contact.customer && contact.customer.status !== 'Inactive') {
    return { days: DEFAULT_CUSTOMER_CADENCE_DAYS, source: 'customer-default' }
  }
  return { days: DEFAULT_STANDARD_CADENCE_DAYS, source: 'default' }
}

function buildEncounterLookup(
  encounters: EncounterRecord[] | undefined,
): Map<string, EncounterRecord[]> {
  const byEmail = new Map<string, EncounterRecord[]>()
  if (!encounters?.length) return byEmail
  for (const encounter of encounters) {
    for (const rawEmail of encounter.emails) {
      const email = normalizeEmail(rawEmail)
      if (!email) continue
      const bucket = byEmail.get(email)
      if (bucket) bucket.push(encounter)
      else byEmail.set(email, [encounter])
    }
  }
  return byEmail
}

function contactEncounters(
  contact: ContactRecord,
  encounterLookup: Map<string, EncounterRecord[]>,
): EncounterRecord[] {
  if (encounterLookup.size === 0) return []
  const seenIds = new Set<string>()
  const matches: EncounterRecord[] = []
  for (const rawEmail of contact.emails) {
    const list = encounterLookup.get(normalizeEmail(rawEmail))
    if (!list) continue
    for (const encounter of list) {
      if (seenIds.has(encounter.id)) continue
      seenIds.add(encounter.id)
      matches.push(encounter)
    }
  }
  return matches
}

function baseScoreForRatio(ratio: number): number {
  if (ratio <= 0) return 96
  if (ratio <= 0.5) return 96 - ratio * 32 // 96 -> 80
  if (ratio <= 1.0) return 80 - (ratio - 0.5) * 50 // 80 -> 55
  if (ratio <= 1.5) return 55 - (ratio - 1.0) * 42 // 55 -> 34
  if (ratio <= 2.0) return 34 - (ratio - 1.5) * 32 // 34 -> 18
  return Math.max(0, 18 - (ratio - 2.0) * 9) // 18 -> 0 at ratio 4.0
}

export function warmthTierForScore(score: number): WarmthTier {
  if (score >= 75) return 'warm'
  if (score >= 55) return 'steady'
  if (score >= 25) return 'cooling'
  return 'cold'
}

const NON_INTERACTION_SOURCE_APPS = new Set([
  'signature-enrichment',
  'import',
  'csv',
  'agent',
])

const INTERNAL_CONTEXT_PREFIXES = [
  'enriched from email signature',
  'check-in logged',
  'check-in drafted:',
]

function isInteractionSource(source: { app: string; context?: string }): boolean {
  const app = source.app.trim().toLowerCase()
  if (!app || NON_INTERACTION_SOURCE_APPS.has(app)) return false
  // Ordinary contact edits from upsertContact stamp `{ app: 'user', at }` without context;
  // only explicit user touch logs carry a non-empty context.
  if (app === 'user') return Boolean(source.context?.trim())
  return true
}

function isRecipientSafeContext(context: string | undefined): string | undefined {
  const trimmed = context?.trim()
  if (!trimmed) return undefined
  const lower = trimmed.toLowerCase()
  if (INTERNAL_CONTEXT_PREFIXES.some(prefix => lower.startsWith(prefix))) {
    return undefined
  }
  return trimmed
}

function assessWithLookup(
  contact: ContactRecord,
  nowMs: number,
  encounterLookup: Map<string, EncounterRecord[]>,
): ContactWarmthAssessment {
  const isVip = isContactVip(contact)
  const { days: expectedCadenceDays, source: cadenceSource } = resolveExpectedCadence(contact)
  const matchedEncounters = contactEncounters(contact, encounterLookup)

  const nonInteractionAt = new Set<string>()
  let latestInteractionMs: number | null = null
  let latestInteractionIso = ''
  let latestContextMs = -Infinity
  let lastTouchContext: string | undefined

  for (const source of contact.sources ?? []) {
    if (!isInteractionSource(source)) {
      if (source.at) nonInteractionAt.add(source.at)
      continue
    }
    const ms = parseTimestamp(source.at)
    if (ms !== null && (latestInteractionMs === null || ms > latestInteractionMs)) {
      latestInteractionMs = ms
      latestInteractionIso = source.at
    }
    const ctx = isRecipientSafeContext(source.context)
    if (ctx && (ms ?? 0) >= latestContextMs) {
      latestContextMs = ms ?? 0
      lastTouchContext = ctx
    }
  }

  for (const encounter of matchedEncounters) {
    const ms = parseTimestamp(encounter.at)
    if (ms !== null && (latestInteractionMs === null || ms > latestInteractionMs)) {
      latestInteractionMs = ms
      latestInteractionIso = encounter.at
    }
    const subject = isRecipientSafeContext(encounter.subject)
    if (subject && (ms ?? 0) >= latestContextMs) {
      latestContextMs = ms ?? 0
      lastTouchContext = subject
    }
  }

  // Ignore contact.lastSeenAt when it was stamped by a non-interaction source (e.g. metadata-only CSV import)
  // and real interaction sources exist.
  const lastSeenMs = parseTimestamp(contact.lastSeenAt)
  const lastSeenWasNonInteraction =
    Boolean(contact.lastSeenAt) && nonInteractionAt.has(contact.lastSeenAt)

  let latestMs: number | null = latestInteractionMs
  let latestIso = latestInteractionIso

  if (lastSeenMs !== null && (!lastSeenWasNonInteraction || latestMs === null)) {
    if (latestMs === null || lastSeenMs > latestMs) {
      latestMs = lastSeenMs
      latestIso = contact.lastSeenAt
    }
  }

  if (latestMs === null) {
    const fallbackMs = parseTimestamp(contact.firstSeenAt)
    if (fallbackMs !== null) {
      latestMs = fallbackMs
      latestIso = new Date(fallbackMs).toISOString()
    }
  }

  const daysSinceLastTouch =
    latestMs === null
      ? FALLBACK_UNKNOWN_DAYS
      : Math.max(0, Math.floor((nowMs - latestMs) / MS_PER_DAY))

  const encounterWeight = matchedEncounters.reduce(
    (sum, encounter) => sum + Math.max(1, encounter.count ?? 1),
    0,
  )
  const interactionCount = Math.max(1, (contact.seenCount || 0) + encounterWeight)

  const cadenceRatio = daysSinceLastTouch / expectedCadenceDays
  const baseScore = baseScoreForRatio(cadenceRatio)
  const rawBonus = Math.min(10, Math.round(Math.log2(interactionCount) * 2.5))
  // Attenuate frequency bonus smoothly to 0 as a contact reaches their cadence limit
  // so overdue contacts never mask decay behind old interaction counts.
  const frequencyBonus =
    cadenceRatio < 1 ? Math.round(rawBonus * (1 - cadenceRatio)) : 0
  const warmthScore = clamp(Math.round(baseScore + frequencyBonus), 0, 100)
  const tier = warmthTierForScore(warmthScore)
  const isCoolingVip = isVip && (tier === 'cooling' || tier === 'cold')
  const overdueDays = Math.max(0, daysSinceLastTouch - expectedCadenceDays)

  const cadenceLabel = isVip
    ? `${expectedCadenceDays}d VIP cadence`
    : `${expectedCadenceDays}d cadence`

  let decayReason: string
  if (daysSinceLastTouch === 0) {
    decayReason = `Touched today · ${cadenceLabel}`
  } else if (overdueDays > 0) {
    decayReason = `Last touched ${daysSinceLastTouch}d ago · ${cadenceLabel} (${overdueDays}d overdue)`
  } else {
    decayReason = `Last touched ${daysSinceLastTouch}d ago · ${cadenceLabel}`
  }

  let urgencyScore: number
  if (isCoolingVip) {
    urgencyScore = 1000 + Math.min(500, Math.round(cadenceRatio * 100)) + (100 - warmthScore)
  } else if (tier === 'cooling') {
    urgencyScore = 500 + Math.min(300, Math.round(cadenceRatio * 60)) + (100 - warmthScore)
  } else if (tier === 'cold') {
    urgencyScore = 300 + (100 - warmthScore)
  } else if (isVip && tier === 'steady') {
    urgencyScore = 200 + (100 - warmthScore)
  } else if (tier === 'steady') {
    urgencyScore = 100 + (100 - warmthScore)
  } else {
    urgencyScore = 100 - warmthScore
  }

  return {
    contact,
    isVip,
    daysSinceLastTouch,
    lastTouchAt: latestIso || new Date(nowMs).toISOString(),
    ...(lastTouchContext ? { lastTouchContext } : {}),
    expectedCadenceDays,
    cadenceSource,
    interactionCount,
    frequencyBonus,
    cadenceRatio: Number(cadenceRatio.toFixed(2)),
    warmthScore,
    tier,
    isCoolingVip,
    overdueDays,
    urgencyScore,
    decayReason,
  }
}

/** Deterministic warmth decay assessment for a single contact. */
export function assessContactWarmth(
  contact: ContactRecord,
  options?: { now?: number | string; encounters?: EncounterRecord[] },
): ContactWarmthAssessment {
  const nowMs = resolveNowMs(options?.now)
  const lookup = buildEncounterLookup(options?.encounters)
  return assessWithLookup(contact, nowMs, lookup)
}

export function summarizeWarmthRadar(
  assessments: readonly ContactWarmthAssessment[],
): WarmthRadarSummary {
  let vipCount = 0
  let coolingVipCount = 0
  let coolingCount = 0
  let coldCount = 0
  let steadyCount = 0
  let warmCount = 0
  let totalScore = 0

  for (const item of assessments) {
    totalScore += item.warmthScore
    if (item.isVip) vipCount += 1
    if (item.isCoolingVip) coolingVipCount += 1
    if (item.tier === 'cooling') coolingCount += 1
    else if (item.tier === 'cold') coldCount += 1
    else if (item.tier === 'steady') steadyCount += 1
    else warmCount += 1
  }

  return {
    totalContacts: assessments.length,
    vipCount,
    coolingVipCount,
    coolingCount,
    coldCount,
    steadyCount,
    warmCount,
    averageWarmth:
      assessments.length > 0 ? Math.round(totalScore / assessments.length) : 0,
  }
}

export function filterWarmthAssessments(
  assessments: readonly ContactWarmthAssessment[],
  filter: WarmthFilter,
  query = '',
): ContactWarmthAssessment[] {
  const needle = query.trim().toLowerCase()
  return assessments.filter(item => {
    if (filter === 'cooling_vips' && !item.isCoolingVip) return false
    if (filter === 'cooling' && item.tier !== 'cooling') return false
    if (filter === 'warm' && item.tier !== 'warm') return false
    if (filter === 'cold' && item.tier !== 'cold') return false
    if (!needle) return true
    const haystack = [
      item.contact.name,
      item.contact.org ?? '',
      item.contact.title ?? '',
      ...item.contact.emails,
      ...(item.contact.tags ?? []),
      item.lastTouchContext ?? '',
      item.decayReason,
    ]
      .join(' ')
      .toLowerCase()
    return haystack.includes(needle)
  })
}

/** Build the complete Warmth Radar view state, sorted by actionable urgency. */
export function buildWarmthRadar(
  store: PeopleStore,
  options?: {
    now?: number | string
    filter?: WarmthFilter
    query?: string
  },
): WarmthRadarResult {
  const nowMs = resolveNowMs(options?.now)
  const lookup = buildEncounterLookup(store.encounters)
  const all = store.contacts
    .map(contact => assessWithLookup(contact, nowMs, lookup))
    .sort(
      (a, b) =>
        b.urgencyScore - a.urgencyScore ||
        a.warmthScore - b.warmthScore ||
        b.daysSinceLastTouch - a.daysSinceLastTouch ||
        a.contact.name.localeCompare(b.contact.name),
    )

  const summary = summarizeWarmthRadar(all)
  const filtered = filterWarmthAssessments(
    all,
    options?.filter ?? 'all',
    options?.query ?? '',
  )
  return { all, filtered, summary }
}

function firstNameOf(contact: ContactRecord): string {
  const raw = contact.name.trim()
  if (!raw || raw.includes('@')) return 'there'
  const tokens = raw.split(/\s+/)
  const honorifics = new Set(['dr.', 'dr', 'prof.', 'prof', 'mr.', 'mr', 'ms.', 'ms', 'mrs.', 'mrs'])
  if (tokens.length > 1 && honorifics.has(tokens[0]!.toLowerCase())) {
    return tokens[1]!
  }
  return tokens[0]!
}

/**
 * Generate a personalized, 100% local check-in draft referencing the contact's
 * name, organization/role, recency, and last touch context. Never sends email.
 */
export function generateCheckInDraft(
  assessment: ContactWarmthAssessment,
  options?: {
    tone?: CheckInTone
    now?: string
  },
): CheckInDraft {
  const { contact, daysSinceLastTouch, lastTouchContext, decayReason } = assessment
  const tone: CheckInTone = options?.tone ?? 'warm'
  const firstName = firstNameOf(contact)
  const org = contact.org?.trim()
  const title = contact.title?.trim()
  const generatedAt = options?.now ?? new Date().toISOString()

  const orgLine = org
    ? `Hope things are going smoothly at ${org}.`
    : title
      ? `Hope your work as ${title} has been going well.`
      : 'Hope things have been going well on your side.'

  const timePhrase =
    daysSinceLastTouch >= 60
      ? 'it has been a couple of months since we last caught up'
      : daysSinceLastTouch >= 21
        ? `it has been a few weeks since we last spoke`
        : 'I wanted to stay in touch'

  // Only reference real shared conversation/meeting context — never internal CRM nextAction reminders.
  const contextSentence = lastTouchContext
    ? `I was thinking back to our last exchange on "${lastTouchContext}" and wanted to see how things have progressed.`
    : `Realized ${timePhrase}, and wanted to check in.`

  let subject: string
  let body: string

  if (tone === 'concise') {
    subject = lastTouchContext
      ? `Quick check-in: ${lastTouchContext}`
      : org
        ? `Quick check-in — ${org}`
        : `Quick check-in, ${firstName}`
    body = [
      `Hi ${firstName},`,
      '',
      `${orgLine} ${contextSentence}`,
      '',
      'Would you have 15 minutes over the next week or two to catch up?',
      '',
      'Best,',
    ].join('\n')
  } else if (tone === 'executive') {
    subject = org
      ? `Catching up on ${org} priorities`
      : lastTouchContext
        ? `Following up: ${lastTouchContext}`
        : `Checking in`
    body = [
      `Hi ${firstName},`,
      '',
      `${orgLine}`,
      '',
      contextSentence,
      '',
      'If helpful, I would be glad to share a quick update on our side and compare notes on priorities for the quarter. Let me know if a brief call works in the next couple of weeks.',
      '',
      'Warm regards,',
    ].join('\n')
  } else {
    subject = lastTouchContext
      ? `Checking in — ${lastTouchContext}`
      : org
        ? `Checking in (${org})`
        : `Checking in, ${firstName}`
    body = [
      `Hi ${firstName},`,
      '',
      `${orgLine} ${contextSentence}`,
      '',
      "No rush at all—I'd love to hear what you're focused on right now and catch up whenever you have a spare moment.",
      '',
      'Best,',
    ].join('\n')
  }

  const contextSummary = [
    decayReason,
    org ? `${title ? `${title}, ` : ''}${org}` : title,
    lastTouchContext ? `Context: ${lastTouchContext}` : undefined,
  ]
    .filter(Boolean)
    .join(' · ')

  return {
    contactId: contact.id,
    to: { name: contact.name, email: contact.emails[0] ?? '' },
    subject,
    body,
    tone,
    contextSummary,
    generatedAt,
  }
}

/** Toggle VIP status on a contact while preserving structural sharing for all other rows. */
export function setContactVip(
  store: PeopleStore,
  contactId: string,
  isVip: boolean,
  now = new Date().toISOString(),
): PeopleStore {
  let changed = false
  const contacts = store.contacts.map(contact => {
    if (contact.id !== contactId) return contact
    if (isContactVip(contact) === isVip && contact.isVip === isVip) return contact
    changed = true
    return {
      ...contact,
      isVip,
      updatedAt: now,
    }
  })
  return changed ? { ...store, contacts, updatedAt: now } : store
}

/** Set or reset (`null`) a contact's expected check-in cadence in days. */
export function setContactCadence(
  store: PeopleStore,
  contactId: string,
  cadenceDays: number | null,
  now = new Date().toISOString(),
): PeopleStore {
  const normalized =
    cadenceDays === null || !Number.isFinite(cadenceDays)
      ? undefined
      : clamp(Math.round(cadenceDays), 1, 365)
  let changed = false
  const contacts = store.contacts.map(contact => {
    if (contact.id !== contactId) return contact
    if (contact.cadenceDays === normalized) return contact
    changed = true
    const next: ContactRecord = { ...contact, updatedAt: now }
    if (normalized === undefined) delete next.cadenceDays
    else next.cadenceDays = normalized
    return next
  })
  return changed ? { ...store, contacts, updatedAt: now } : store
}

/** Log a fresh manual touch/check-in, immediately restoring warmth recency. */
export function logContactTouch(
  store: PeopleStore,
  contactId: string,
  context = 'Check-in logged',
  now = new Date().toISOString(),
): PeopleStore {
  let changed = false
  const cleanContext = context.trim() || 'Check-in logged'
  const contacts = store.contacts.map(contact => {
    if (contact.id !== contactId) return contact
    changed = true
    const restSources = (contact.sources ?? []).filter(
      source => !(source.app === 'user' && source.context === cleanContext),
    )
    return {
      ...contact,
      lastSeenAt: now > contact.lastSeenAt ? now : contact.lastSeenAt,
      seenCount: (contact.seenCount || 0) + 1,
      sources: [{ app: 'user', at: now, context: cleanContext }, ...restSources],
      updatedAt: now,
    }
  })
  return changed ? { ...store, contacts, updatedAt: now } : store
}
