import { isMachineEmail, normalizeEmail, normalizeLinks, urlLinkLabel } from './contactsModel'
import type { ContactLink, ContactRecord, PeopleStore } from '../types'

const MAX_INPUT_CHARS = 12_000
const MAX_LINES = 80
const MAX_LINE_CHARS = 400

export type EnrichmentFieldKey =
  | 'name'
  | 'title'
  | 'org'
  | 'emails'
  | 'phones'
  | 'links'
  | 'location'

export interface ParsedSignature {
  fullName?: string
  title?: string
  organization?: string
  emails: string[]
  phones: string[]
  websites: ContactLink[]
  socialLinks: ContactLink[]
  location?: string
  rawLines: string[]
}

export interface SignatureContactMatch {
  contact: ContactRecord
  matchReason: 'email' | 'name'
}

export interface SignatureFieldDiff {
  field: EnrichmentFieldKey
  label: string
  currentDisplay: string
  proposedDisplay: string
  status: 'new' | 'update' | 'unchanged' | 'locked'
  isLocked: boolean
  reason: string
  defaultSelected: boolean
  /** Candidate scalar or additive array payload used when applying. */
  scalarValue?: string
  arrayValues?: string[]
  linkValues?: ContactLink[]
}

export interface SignatureEnrichmentDiff {
  contactId: string
  contactName: string
  fields: SignatureFieldDiff[]
  applicableCount: number
  lockedCount: number
}

export interface EnrichmentUndoSnapshot {
  contactId: string
  previousContact: ContactRecord
  appliedFields: EnrichmentFieldKey[]
  appliedAt: string
  previousScalars: Partial<Record<'name' | 'title' | 'org' | 'location', string | undefined>>
  appliedScalars: Partial<Record<'name' | 'title' | 'org' | 'location', string>>
  addedEmails: string[]
  addedPhones: string[]
  addedLinkUrls: string[]
  previousPhonesUndefined: boolean
  previousLinksUndefined: boolean
  previousEnrichmentSource?: ContactRecord['sources'][number]
}

export interface SignatureSamplePreset {
  id: string
  label: string
  description: string
  text: string
}

export const SIGNATURE_SAMPLES: readonly SignatureSamplePreset[] = [
  {
    id: 'meridian-editorial',
    label: 'Editorial VP (Meridian Press)',
    description: 'Full name, title, org, phone, email, website, LinkedIn & city',
    text: [
      'Best,',
      'Dr. Maya Lin',
      'VP of Editorial Operations, Meridian Press',
      '+1 (415) 555-0192 | maya.lin@meridianpress.org',
      'https://meridianpress.org | LinkedIn: linkedin.com/in/mayalin',
      'San Francisco, CA',
    ].join('\n'),
  },
  {
    id: 'northstar-research',
    label: 'Research Director (UK + GitHub)',
    description: 'Multi-channel signature with UK mobile, GitHub & X handle',
    text: [
      'Warm regards,',
      'Sarah Chen, PhD (she/her)',
      'Director of Research | Northstar Labs',
      'M: +44 20 7946 0958 · E: sarah.chen@northstarlabs.org',
      'github.com/sarahchen | X: @sarahchen_ai | https://northstarlabs.org',
      'London, UK',
    ].join('\n'),
  },
  {
    id: 'okfn-partnerships',
    label: 'Two-Line Role & Org (New York)',
    description: 'Separate title/org lines with office & mobile numbers',
    text: [
      'Cheers,',
      'Alex Rivera',
      'Head of Partnerships',
      'Open Knowledge Foundation',
      'O: (212) 555-0148 | M: (917) 555-0199',
      'alex.rivera@okfn.org · www.okfn.org',
      'New York, NY 10013',
    ].join('\n'),
  },
]

const SIGNOFF_PATTERNS = [
  /^(best|best regards|warm regards|kind regards|regards|thanks|thank you|many thanks|cheers|sincerely|all the best|yours truly|yours sincerely|warmly|cordially|respectfully|take care|talk soon|speak soon)[,!.\s]*$/i,
  /^[-–—_=*]{2,}$/,
  /^sent from my (iphone|ipad|android|mobile|mac)/i,
]

const DISCLAIMER_START =
  /^(confidentiality notice|disclaimer|this e-?mail and any attachments|notice: this message|please consider the environment)/i

const SOCIAL_DOMAINS = new Set([
  'linkedin.com',
  'github.com',
  'x.com',
  'twitter.com',
  'bsky.app',
  'mastodon.social',
  'orcid.org',
  'instagram.com',
  'youtube.com',
  'facebook.com',
])

const ROLE_KEYWORDS = new Set([
  'vp',
  'vice',
  'president',
  'director',
  'head',
  'chief',
  'ceo',
  'cto',
  'cfo',
  'coo',
  'cmo',
  'cpo',
  'editor',
  'editorial',
  'managing',
  'senior',
  'principal',
  'lead',
  'professor',
  'prof',
  'fellow',
  'manager',
  'founder',
  'co-founder',
  'cofounder',
  'partner',
  'counsel',
  'engineer',
  'architect',
  'analyst',
  'scientist',
  'researcher',
  'chair',
  'dean',
  'producer',
  'consultant',
  'specialist',
  'coordinator',
  'officer',
  'publisher',
  'associate',
  'executive',
  'operations',
  'partnerships',
  'strategy',
  'communications',
  'product',
  'design',
  'program',
  'research',
])

const ORG_KEYWORDS = new Set([
  'press',
  'labs',
  'lab',
  'inc',
  'inc.',
  'llc',
  'ltd',
  'ltd.',
  'corp',
  'corp.',
  'corporation',
  'foundation',
  'university',
  'college',
  'institute',
  'group',
  'publishing',
  'publications',
  'media',
  'studio',
  'studios',
  'associates',
  'society',
  'council',
  'agency',
  'center',
  'centre',
  'collective',
  'consortium',
  'network',
  'commons',
  'journal',
  'books',
  'holdings',
  'ventures',
  'capital',
  'technologies',
  'systems',
  'solutions',
  'organization',
  'organisation',
])

const US_STATE_CODES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY', 'DC',
])

const COUNTRY_NAMES = new Set([
  'uk',
  'u.k.',
  'united kingdom',
  'usa',
  'u.s.a.',
  'united states',
  'us',
  'canada',
  'germany',
  'france',
  'netherlands',
  'switzerland',
  'sweden',
  'norway',
  'denmark',
  'finland',
  'ireland',
  'spain',
  'italy',
  'portugal',
  'belgium',
  'austria',
  'poland',
  'australia',
  'new zealand',
  'japan',
  'singapore',
  'india',
  'brazil',
  'mexico',
  'israel',
  'south korea',
  'hong kong',
])

const STANDALONE_CITIES = new Set([
  'singapore',
  'hong kong',
  'dubai',
  'zurich',
  'london',
  'berlin',
  'paris',
  'amsterdam',
  'tokyo',
  'sydney',
  'auckland',
  'toronto',
])

// Linear-time token patterns (no nested quantifiers, bounded to MAX_LINE_CHARS so long URLs never truncate mid-query).
const EMAIL_RE = /[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,190}\.[A-Z]{2,24}/gi
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>()[\]"']{3,400}/gi
const BARE_SOCIAL_RE =
  /\b((?:linkedin\.com\/(?:in|company)\/|github\.com\/|x\.com\/|twitter\.com\/|bsky\.app\/profile\/|mastodon\.social\/@|orcid\.org\/)[A-Za-z0-9._~/%@+-]{1,120})/gi
const LABELED_HANDLE_RE =
  /\b(linkedin|github|twitter|x|bluesky|bsky|mastodon)\s*[:\-]\s*@([A-Za-z0-9._-]{1,64})\b/gi
const PHONE_CANDIDATE_RE =
  /(?:\+\d{7,15}\b|(?:\+\d{1,3}[\s.-]?)?(?:\(\d{2,4}\)[\s.-]?|\d{2,4}[\s.-])\d{2,4}[\s.-]\d{2,5}(?:[\s.-]\d{1,4})?)(?:\s*(?:x|ext\.?)\s*\d{1,6})?/gi

function cleanTrailingPunctuation(token: string): string {
  return token.replace(/[.,;:'"!?)\]]+$/, '')
}

function phoneDigits(value: string): string {
  const withoutExt = value.replace(/\s*(?:x|ext\.?)\s*\d+$/i, '')
  return withoutExt.replace(/\D/g, '')
}

function normalizePhoneDisplay(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

function isSocialHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.replace(/^www\./, '').toLowerCase()
    for (const domain of SOCIAL_DOMAINS) {
      if (host === domain || host.endsWith(`.${domain}`)) return true
    }
    return false
  } catch {
    return false
  }
}

function toNormalizedUrl(raw: string): string | null {
  const cleaned = cleanTrailingPunctuation(raw.trim())
  if (!cleaned) return null
  if (/^(javascript|data|vbscript|file):/i.test(cleaned)) return null
  const withScheme = /^https?:\/\//i.test(cleaned) ? cleaned : `https://${cleaned}`
  try {
    const parsed = new URL(withScheme)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null
    if (!parsed.hostname.includes('.')) return null
    return parsed.href.replace(/\/$/, '')
  } catch {
    return null
  }
}

function handleToSocialUrl(platform: string, handle: string): ContactLink | null {
  const cleanHandle = handle.replace(/^@/, '').trim()
  if (!cleanHandle) return null
  const key = platform.toLowerCase()
  if (key === 'x' || key === 'twitter') {
    return { label: 'X', url: `https://x.com/${cleanHandle}` }
  }
  if (key === 'github') {
    return { label: 'GitHub', url: `https://github.com/${cleanHandle}` }
  }
  if (key === 'linkedin') {
    return { label: 'LinkedIn', url: `https://linkedin.com/in/${cleanHandle}` }
  }
  if (key === 'bluesky' || key === 'bsky') {
    return { label: 'Bluesky', url: `https://bsky.app/profile/${cleanHandle}` }
  }
  if (key === 'mastodon') {
    return { label: 'Mastodon', url: `https://mastodon.social/@${cleanHandle}` }
  }
  return null
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s.-]/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}

function hasRoleKeyword(text: string): boolean {
  const words = tokenizeWords(text)
  return words.some(word => ROLE_KEYWORDS.has(word))
}

function hasOrgKeyword(text: string): boolean {
  const words = tokenizeWords(text)
  return words.some(word => ORG_KEYWORDS.has(word))
}

function looksLikeLocation(raw: string): string | null {
  const stripped = raw
    .replace(/^(?:location|based in|office|city|address)\s*[:\-]\s*/i, '')
    .trim()
  if (!stripped || stripped.length > 80) return null
  if (stripped.includes('@') || /https?:\/\//i.test(stripped)) return null

  // Explicit label prefix boosts confidence.
  const hadLocationPrefix = /^(?:location|based in|office|city)\s*[:\-]\s*/i.test(raw)
  if (hadLocationPrefix && /^[A-Za-zÀ-ÿ0-9\s,.-]{2,70}$/.test(stripped)) {
    return stripped
  }

  // Pattern: "City, ST" or "City, ST 12345" or "City, Country"
  const commaParts = stripped.split(',').map(part => part.trim()).filter(Boolean)
  if (commaParts.length === 2 || commaParts.length === 3) {
    const cityPart = commaParts[0]!
    const regionPart = commaParts[1]!
    const lastPart = commaParts[commaParts.length - 1]!
    if (
      cityPart.length >= 2 &&
      cityPart.length <= 40 &&
      !/\d/.test(cityPart) &&
      !hasRoleKeyword(cityPart)
    ) {
      // Check US state code (optionally followed by 5-digit ZIP)
      const stateMatch = /^([A-Z]{2})(?:\s+\d{5}(?:-\d{4})?)?$/.exec(regionPart)
      if (stateMatch && US_STATE_CODES.has(stateMatch[1]!)) {
        return stripped
      }
      if (COUNTRY_NAMES.has(regionPart.toLowerCase()) || COUNTRY_NAMES.has(lastPart.toLowerCase())) {
        return stripped
      }
    }
  }

  if (STANDALONE_CITIES.has(stripped.toLowerCase())) {
    return stripped
  }

  return null
}

function stripPronouns(name: string): string {
  return name
    .replace(/\s*\((?:she|he|they|ze|xe)\/[a-z/]+\)\s*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function looksLikePersonName(segment: string): boolean {
  const cleaned = stripPronouns(segment)
  if (!cleaned || cleaned.length < 3 || cleaned.length > 65) return false
  if (/\d/.test(cleaned)) return false
  if (cleaned.includes('@') || cleaned.includes('http')) return false
  if (hasRoleKeyword(cleaned) || hasOrgKeyword(cleaned)) return false
  if (looksLikeLocation(cleaned)) return false
  const withoutCredentials = cleaned.replace(/,\s*(?:Ph\.?D\.?|M\.?D\.?|MBA|CPA|Esq\.?|JD|RN|PE)$/i, '').trim()
  const words = withoutCredentials.split(/\s+/).filter(Boolean)
  if (words.length < 2 || words.length > 5) return false
  return words.every(word => /^[A-ZÀ-Ý][A-Za-zÀ-ÿ'’.-]*$/.test(word) || /^(?:van|von|de|del|la|le|da|di|du|of|al)$/i.test(word))
}

function stripContactLabels(segment: string): string {
  return segment
    .replace(/^(?:e|email|mail|t|tel|telephone|p|phone|m|mob|mobile|c|cell|o|office|d|direct|w|web|website|site|linkedin|github|twitter|x|bluesky|bsky)\s*[:\-]\s*/i, '')
    .trim()
}

function splitRoleAndOrg(segment: string): { title?: string; organization?: string } {
  // Check "Role at Org"
  const atIndex = segment.search(/\s+at\s+/i)
  if (atIndex > 0) {
    const left = segment.slice(0, atIndex).trim()
    const right = segment.slice(atIndex).replace(/^\s+at\s+/i, '').trim()
    if (left && right && hasRoleKeyword(left)) {
      return { title: left, organization: right }
    }
  }

  // Check "Role, Org" (avoid splitting credentials like "Dr. Maya Lin, PhD")
  const commaIdx = segment.indexOf(',')
  if (commaIdx > 0 && commaIdx < segment.length - 1) {
    const left = segment.slice(0, commaIdx).trim()
    const right = segment.slice(commaIdx + 1).trim()
    const leftRole = hasRoleKeyword(left)
    const rightRole = hasRoleKeyword(right)
    const leftOrg = hasOrgKeyword(left)
    const rightOrg = hasOrgKeyword(right)
    if (leftRole && !rightRole) {
      return { title: left, organization: right }
    }
    if (rightRole && !leftRole && leftOrg) {
      return { title: right, organization: left }
    }
    if (leftRole && rightOrg) {
      return { title: left, organization: right }
    }
  }

  // Check "Role — Org" or "Role - Org"
  const dashSplit = segment.split(/\s+[–—-]\s+/)
  if (dashSplit.length === 2) {
    const [left, right] = dashSplit.map(part => part.trim())
    if (left && right) {
      if (hasRoleKeyword(left) && !hasRoleKeyword(right)) {
        return { title: left, organization: right }
      }
      if (hasRoleKeyword(right) && !hasRoleKeyword(left)) {
        return { title: right, organization: left }
      }
    }
  }

  if (hasRoleKeyword(segment) && !hasOrgKeyword(segment)) {
    return { title: segment }
  }
  if (hasOrgKeyword(segment) && !hasRoleKeyword(segment)) {
    return { organization: segment }
  }
  if (hasRoleKeyword(segment)) {
    return { title: segment }
  }
  return {}
}

/**
 * Deterministic, 100% local email signature parser.
 * Linear-time line-by-line extraction with strict input length caps.
 */
export function parseEmailSignature(rawText: string): ParsedSignature {
  const bounded = rawText.slice(0, MAX_INPUT_CHARS)
  const rawLinesAll = bounded
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.slice(0, MAX_LINE_CHARS).trim())

  const filteredLines: string[] = []
  for (const line of rawLinesAll) {
    if (!line) continue
    if (DISCLAIMER_START.test(line)) break
    if (SIGNOFF_PATTERNS.some(pattern => pattern.test(line))) continue
    filteredLines.push(line)
    if (filteredLines.length >= MAX_LINES) break
  }

  const emailSet = new Set<string>()
  const emails: string[] = []
  const phoneDigitSet = new Set<string>()
  const phones: string[] = []
  const linkUrlSet = new Set<string>()
  const websites: ContactLink[] = []
  const socialLinks: ContactLink[] = []

  const addLink = (link: ContactLink): void => {
    const key = link.url.toLowerCase()
    if (linkUrlSet.has(key)) return
    linkUrlSet.add(key)
    if (isSocialHost(link.url)) socialLinks.push(link)
    else websites.push(link)
  }

  const textSegmentsByLine: string[][] = []

  for (const line of filteredLines) {
    // 1. Extract explicit http(s) / www URLs first so query-param emails aren't captured as contact emails
    for (const match of line.matchAll(URL_RE)) {
      const url = toNormalizedUrl(match[0])
      if (!url) continue
      addLink({ label: urlLinkLabel(url), url })
    }

    // 2. Extract bare social domains (e.g. "linkedin.com/in/mayalin", "github.com/sarahchen")
    for (const match of line.matchAll(BARE_SOCIAL_RE)) {
      const url = toNormalizedUrl(match[1] ?? '')
      if (!url) continue
      addLink({ label: urlLinkLabel(url), url })
    }

    // 3. Extract labeled social handles (e.g. "X: @sarahchen")
    const lineWithoutUrls = line
      .replace(URL_RE, ' ')
      .replace(BARE_SOCIAL_RE, ' ')
    for (const match of lineWithoutUrls.matchAll(LABELED_HANDLE_RE)) {
      const social = handleToSocialUrl(match[1] ?? '', match[2] ?? '')
      if (social) addLink(social)
    }

    // 4. Extract emails from URL-stripped line
    for (const match of lineWithoutUrls.matchAll(EMAIL_RE)) {
      const normalized = normalizeEmail(match[0])
      if (!normalized || isMachineEmail(normalized) || emailSet.has(normalized)) continue
      emailSet.add(normalized)
      emails.push(normalized)
    }

    // 5. Extract phone numbers (strip URLs & emails first so digits inside URLs don't trigger)
    const lineForPhone = lineWithoutUrls.replace(EMAIL_RE, ' ')
    for (const match of lineForPhone.matchAll(PHONE_CANDIDATE_RE)) {
      const candidate = normalizePhoneDisplay(match[0])
      const digits = phoneDigits(candidate)
      if (digits.length < 7 || digits.length > 15) continue
      // Skip date-like strings such as 2026-12-03
      if (/^(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}$/.test(candidate)) continue
      if (phoneDigitSet.has(digits)) continue
      phoneDigitSet.add(digits)
      phones.push(candidate)
    }

    // 6. Collect remaining prose segments per line (split on | · •)
    const segments = line
      .split(/\s*[|·•]\s*/)
      .map(part => {
        const withoutTokens = part
          .replace(URL_RE, '')
          .replace(BARE_SOCIAL_RE, '')
          .replace(LABELED_HANDLE_RE, '')
          .replace(EMAIL_RE, '')
          .replace(PHONE_CANDIDATE_RE, '')
          .replace(/\b(?:o|m|c|t|d|w|e|tel|mob|cell|office|phone|email|web|site|linkedin|github|twitter|x)\s*[:\-]\s*/gi, '')
          .replace(/\(\s*[omcd]\s*\)/gi, '')
          .replace(/^[/,\s-]+|[/,\s-]+$/g, '')
          .trim()
        return stripContactLabels(withoutTokens)
      })
      .filter(part => part.length >= 2 && !/^@[A-Za-z0-9._-]+$/.test(part))

    textSegmentsByLine.push(segments)
  }

  let fullName: string | undefined
  let title: string | undefined
  let organization: string | undefined
  let location: string | undefined

  const flatSegments: { lineIdx: number; text: string }[] = []
  textSegmentsByLine.forEach((segments, lineIdx) => {
    for (const text of segments) {
      flatSegments.push({ lineIdx, text })
    }
  })

  // Identify location first (usually bottom line or explicitly labeled)
  const consumed = new Set<number>()
  for (let i = flatSegments.length - 1; i >= 0; i -= 1) {
    const loc = looksLikeLocation(flatSegments[i]!.text)
    if (loc) {
      location = loc
      consumed.add(i)
      break
    }
  }

  // Identify full name from the earliest plausible name segment
  for (let i = 0; i < flatSegments.length; i += 1) {
    if (consumed.has(i)) continue
    const candidate = flatSegments[i]!.text
    if (looksLikePersonName(candidate)) {
      fullName = stripPronouns(candidate)
      consumed.add(i)
      break
    }
  }

  // Fallback for single-word or unusual name on line 0 if not role/org/location
  if (!fullName && flatSegments.length > 0 && !consumed.has(0)) {
    const first = stripPronouns(flatSegments[0]!.text)
    if (
      first.length >= 2 &&
      first.length <= 60 &&
      !hasRoleKeyword(first) &&
      !hasOrgKeyword(first) &&
      !/\d/.test(first)
    ) {
      fullName = first
      consumed.add(0)
    }
  }

  // Identify title & organization from remaining prose segments
  for (let i = 0; i < flatSegments.length; i += 1) {
    if (consumed.has(i)) continue
    const segment = flatSegments[i]!.text
    const split = splitRoleAndOrg(segment)
    if (split.title && !title) {
      title = split.title
      if (split.organization && !organization) organization = split.organization
      consumed.add(i)
      continue
    }
    if (split.organization && !organization) {
      organization = split.organization
      consumed.add(i)
      continue
    }
  }

  // If title was found and an unconsumed segment remains right after it, treat as organization
  if (!organization) {
    for (let i = 0; i < flatSegments.length; i += 1) {
      if (consumed.has(i)) continue
      const candidate = flatSegments[i]!.text
      const digitCount = (candidate.match(/\d/g) ?? []).length
      const hasLetters = /[A-Za-zÀ-ÿ]{2}/.test(candidate)
      if (
        candidate.length >= 2 &&
        candidate.length <= 80 &&
        hasLetters &&
        digitCount / candidate.length <= 0.35 &&
        !looksLikeLocation(candidate)
      ) {
        organization = candidate
        consumed.add(i)
        break
      }
    }
  }

  return {
    ...(fullName ? { fullName } : {}),
    ...(title ? { title } : {}),
    ...(organization ? { organization } : {}),
    emails,
    phones,
    websites,
    socialLinks,
    ...(location ? { location } : {}),
    rawLines: filteredLines,
  }
}

/** Match a parsed signature against an existing contact by email first, then name. */
export function matchContactForSignature(
  store: PeopleStore,
  parsed: ParsedSignature,
): SignatureContactMatch | null {
  for (const email of parsed.emails) {
    const normalized = normalizeEmail(email)
    const found = store.contacts.find(contact =>
      contact.emails.some(known => normalizeEmail(known) === normalized),
    )
    if (found) return { contact: found, matchReason: 'email' }
  }
  if (parsed.fullName) {
    const target = parsed.fullName.trim().toLowerCase()
    const found = store.contacts.find(
      contact => contact.name.trim().toLowerCase() === target,
    )
    if (found) return { contact: found, matchReason: 'name' }
  }
  return null
}

function isFieldLocked(contact: ContactRecord, field: EnrichmentFieldKey): boolean {
  return (contact.lockedFields ?? []).includes(field)
}

function isPlaceholderName(contact: ContactRecord): boolean {
  const trimmed = contact.name.trim().toLowerCase()
  if (!trimmed) return true
  if (trimmed === contact.id.trim().toLowerCase()) return true
  return contact.emails.some(email => normalizeEmail(email) === trimmed)
}

function emailsOwnedByOtherContacts(
  allContacts: readonly ContactRecord[] | undefined,
  contactId: string,
): Set<string> {
  const owned = new Set<string>()
  if (!allContacts) return owned
  for (const other of allContacts) {
    if (other.id === contactId) continue
    for (const email of other.emails) {
      const normalized = normalizeEmail(email)
      if (normalized) owned.add(normalized)
    }
  }
  return owned
}

/**
 * Compute a field-by-field enrichment diff against a contact while strictly
 * flagging every field listed in `contact.lockedFields` and excluding email
 * addresses already owned by another contact.
 */
export function computeSignatureDiff(
  contact: ContactRecord,
  parsed: ParsedSignature,
  options?: { allContacts?: readonly ContactRecord[] },
): SignatureEnrichmentDiff {
  const fields: SignatureFieldDiff[] = []

  const addScalar = (
    field: 'name' | 'title' | 'org' | 'location',
    label: string,
    currentRaw: string | undefined,
    proposedRaw: string | undefined,
    treatCurrentAsEmpty = false,
  ): void => {
    const proposed = proposedRaw?.trim()
    if (!proposed) return
    const current = treatCurrentAsEmpty ? '' : (currentRaw?.trim() ?? '')
    const locked = isFieldLocked(contact, field)
    const same = current.toLowerCase() === proposed.toLowerCase()
    if (same) {
      fields.push({
        field,
        label,
        currentDisplay: current || '—',
        proposedDisplay: proposed,
        status: 'unchanged',
        isLocked: locked,
        reason: 'Already matches contact record',
        defaultSelected: false,
        scalarValue: proposed,
      })
      return
    }
    if (locked) {
      fields.push({
        field,
        label,
        currentDisplay: currentRaw?.trim() || '—',
        proposedDisplay: proposed,
        status: 'locked',
        isLocked: true,
        reason: 'Locked — skipped unless unlocked',
        defaultSelected: false,
        scalarValue: proposed,
      })
      return
    }
    const status = current ? 'update' : 'new'
    fields.push({
      field,
      label,
      currentDisplay: current || '—',
      proposedDisplay: proposed,
      status,
      isLocked: false,
      reason: status === 'new' ? 'Missing field — ready to fill' : 'Updates existing value',
      defaultSelected: true,
      scalarValue: proposed,
    })
  }

  addScalar('name', 'Full name', contact.name, parsed.fullName, isPlaceholderName(contact))
  addScalar('title', 'Title / Role', contact.title, parsed.title)
  addScalar('org', 'Organisation', contact.org, parsed.organization)
  addScalar('location', 'Location', contact.location, parsed.location)

  // Emails (additive; never assign an email already owned by another contact)
  if (parsed.emails.length > 0) {
    const known = new Set(contact.emails.map(normalizeEmail))
    const otherOwned = emailsOwnedByOtherContacts(options?.allContacts, contact.id)
    const conflicting = parsed.emails.filter(email => {
      const norm = normalizeEmail(email)
      return !known.has(norm) && otherOwned.has(norm)
    })
    const additions = parsed.emails.filter(email => {
      const norm = normalizeEmail(email)
      return !known.has(norm) && !otherOwned.has(norm)
    })
    const locked = isFieldLocked(contact, 'emails')
    if (additions.length === 0) {
      fields.push({
        field: 'emails',
        label: 'Email addresses',
        currentDisplay: contact.emails.join(', ') || '—',
        proposedDisplay: parsed.emails.join(', '),
        status: 'unchanged',
        isLocked: locked,
        reason:
          conflicting.length > 0
            ? `Skipped — ${conflicting.join(', ')} already belongs to another contact`
            : 'Already on contact',
        defaultSelected: false,
        arrayValues: [],
      })
    } else if (locked) {
      fields.push({
        field: 'emails',
        label: 'Email addresses',
        currentDisplay: contact.emails.join(', ') || '—',
        proposedDisplay: `+ ${additions.join(', ')}`,
        status: 'locked',
        isLocked: true,
        reason: 'Locked — skipped unless unlocked',
        defaultSelected: false,
        arrayValues: additions,
      })
    } else {
      fields.push({
        field: 'emails',
        label: 'Email addresses',
        currentDisplay: contact.emails.join(', ') || '—',
        proposedDisplay: `+ ${additions.join(', ')}`,
        status: contact.emails.length ? 'update' : 'new',
        isLocked: false,
        reason:
          conflicting.length > 0
            ? `Adds ${additions.length} new email(s); skips ${conflicting.length} owned by another contact`
            : `Adds ${additions.length} new ${additions.length === 1 ? 'email' : 'emails'}`,
        defaultSelected: true,
        arrayValues: additions,
      })
    }
  }

  // Phones (additive, deduped by digit signature)
  if (parsed.phones.length > 0) {
    const existingPhones = contact.phones ?? []
    const knownDigits = new Set(existingPhones.map(phoneDigits).filter(Boolean))
    const additions = parsed.phones.filter(phone => {
      const digits = phoneDigits(phone)
      return digits.length >= 7 && !knownDigits.has(digits)
    })
    const locked = isFieldLocked(contact, 'phones')
    if (additions.length === 0) {
      fields.push({
        field: 'phones',
        label: 'Phone numbers',
        currentDisplay: existingPhones.join(', ') || '—',
        proposedDisplay: parsed.phones.join(', '),
        status: 'unchanged',
        isLocked: locked,
        reason: 'Already on contact',
        defaultSelected: false,
        arrayValues: [],
      })
    } else if (locked) {
      fields.push({
        field: 'phones',
        label: 'Phone numbers',
        currentDisplay: existingPhones.join(', ') || '—',
        proposedDisplay: `+ ${additions.join(', ')}`,
        status: 'locked',
        isLocked: true,
        reason: 'Locked — skipped unless unlocked',
        defaultSelected: false,
        arrayValues: additions,
      })
    } else {
      fields.push({
        field: 'phones',
        label: 'Phone numbers',
        currentDisplay: existingPhones.join(', ') || '—',
        proposedDisplay: `+ ${additions.join(', ')}`,
        status: existingPhones.length ? 'update' : 'new',
        isLocked: false,
        reason:
          existingPhones.length === 0
            ? 'Missing field — ready to fill'
            : `Adds ${additions.length} new ${additions.length === 1 ? 'number' : 'numbers'}`,
        defaultSelected: true,
        arrayValues: additions,
      })
    }
  }

  // Links (websites + socialLinks, additive, deduped by URL)
  const candidateLinks = normalizeLinks([...parsed.websites, ...parsed.socialLinks]) ?? []
  if (candidateLinks.length > 0) {
    const existingLinks = contact.links ?? []
    const knownUrls = new Set(existingLinks.map(link => link.url.trim().toLowerCase().replace(/\/$/, '')))
    const additions = candidateLinks.filter(
      link => !knownUrls.has(link.url.trim().toLowerCase().replace(/\/$/, '')),
    )
    const locked = isFieldLocked(contact, 'links')
    const formatLinks = (items: ContactLink[]) =>
      items.map(item => `${item.label}: ${item.url.replace(/^https?:\/\/(www\.)?/, '')}`).join(' · ')
    if (additions.length === 0) {
      fields.push({
        field: 'links',
        label: 'Websites & Social',
        currentDisplay: existingLinks.length ? formatLinks(existingLinks) : '—',
        proposedDisplay: formatLinks(candidateLinks),
        status: 'unchanged',
        isLocked: locked,
        reason: 'Already on contact',
        defaultSelected: false,
        linkValues: [],
      })
    } else if (locked) {
      fields.push({
        field: 'links',
        label: 'Websites & Social',
        currentDisplay: existingLinks.length ? formatLinks(existingLinks) : '—',
        proposedDisplay: `+ ${formatLinks(additions)}`,
        status: 'locked',
        isLocked: true,
        reason: 'Locked — skipped unless unlocked',
        defaultSelected: false,
        linkValues: additions,
      })
    } else {
      fields.push({
        field: 'links',
        label: 'Websites & Social',
        currentDisplay: existingLinks.length ? formatLinks(existingLinks) : '—',
        proposedDisplay: `+ ${formatLinks(additions)}`,
        status: existingLinks.length ? 'update' : 'new',
        isLocked: false,
        reason:
          existingLinks.length === 0
            ? `Adds ${additions.length} ${additions.length === 1 ? 'link' : 'links'}`
            : `Adds ${additions.length} new ${additions.length === 1 ? 'link' : 'links'}`,
        defaultSelected: true,
        linkValues: additions,
      })
    }
  }

  return {
    contactId: contact.id,
    contactName: contact.name,
    fields,
    applicableCount: fields.filter(f => f.status === 'new' || f.status === 'update').length,
    lockedCount: fields.filter(f => f.status === 'locked').length,
  }
}

/** Unlock a specific field on a contact so enrichment (or feeds) may update it. */
export function unlockContactField(
  store: PeopleStore,
  contactId: string,
  field: EnrichmentFieldKey,
  now = new Date().toISOString(),
): PeopleStore {
  let changed = false
  const contacts = store.contacts.map(contact => {
    if (contact.id !== contactId) return contact
    const locked = contact.lockedFields ?? []
    if (!locked.includes(field)) return contact
    changed = true
    const nextLocked = locked.filter(item => item !== field)
    return {
      ...contact,
      lockedFields: nextLocked,
      updatedAt: now,
    }
  })
  return changed ? { ...store, contacts, updatedAt: now } : store
}

/** Lock a specific field on a contact to protect it from enrichment or feed updates. */
export function lockContactField(
  store: PeopleStore,
  contactId: string,
  field: EnrichmentFieldKey,
  now = new Date().toISOString(),
): PeopleStore {
  let changed = false
  const contacts = store.contacts.map(contact => {
    if (contact.id !== contactId) return contact
    const locked = contact.lockedFields ?? []
    if (locked.includes(field)) return contact
    changed = true
    return {
      ...contact,
      lockedFields: [...locked, field],
      updatedAt: now,
    }
  })
  return changed ? { ...store, contacts, updatedAt: now } : store
}

/**
 * Apply selected signature enrichment fields to a contact.
 * Strictly enforces `contact.lockedFields`: locked fields are ALWAYS skipped
 * unless explicitly unlocked beforehand. Returns a full Undo snapshot.
 */
export function applySignatureEnrichment(
  store: PeopleStore,
  contactId: string,
  diff: SignatureEnrichmentDiff,
  selectedFields: readonly EnrichmentFieldKey[],
  now = new Date().toISOString(),
): {
  store: PeopleStore
  contact: ContactRecord
  appliedFields: EnrichmentFieldKey[]
  skippedLockedFields: EnrichmentFieldKey[]
  undoSnapshot: EnrichmentUndoSnapshot
} {
  const existing = store.contacts.find(record => record.id === contactId)
  if (!existing) throw new Error('Contact not found for signature enrichment.')

  const selectedSet = new Set(selectedFields)
  const previousContact = structuredClone(existing)
  const next: ContactRecord = structuredClone(existing)
  const appliedFields: EnrichmentFieldKey[] = []
  const skippedLockedFields: EnrichmentFieldKey[] = []
  const otherOwnedEmails = emailsOwnedByOtherContacts(store.contacts, contactId)
  const previousScalars: EnrichmentUndoSnapshot['previousScalars'] = {}
  const appliedScalars: EnrichmentUndoSnapshot['appliedScalars'] = {}
  const addedEmails: string[] = []
  const addedPhones: string[] = []
  const addedLinkUrls: string[] = []
  const previousPhonesUndefined = existing.phones === undefined
  const previousLinksUndefined = existing.links === undefined
  const previousEnrichmentSource = (existing.sources ?? []).find(
    source => source.app === 'signature-enrichment',
  )

  for (const item of diff.fields) {
    if (!selectedSet.has(item.field)) continue
    if (item.status === 'unchanged') continue

    // Hard guard against lockedFields bypass — checks live contact record too.
    if (isFieldLocked(existing, item.field)) {
      skippedLockedFields.push(item.field)
      continue
    }

    if (item.field === 'name' && item.scalarValue) {
      previousScalars.name = existing.name
      appliedScalars.name = item.scalarValue
      next.name = item.scalarValue
      appliedFields.push('name')
    } else if (item.field === 'title' && item.scalarValue) {
      previousScalars.title = existing.title
      appliedScalars.title = item.scalarValue
      next.title = item.scalarValue
      appliedFields.push('title')
    } else if (item.field === 'org' && item.scalarValue) {
      previousScalars.org = existing.org
      appliedScalars.org = item.scalarValue
      next.org = item.scalarValue
      appliedFields.push('org')
    } else if (item.field === 'location' && item.scalarValue) {
      previousScalars.location = existing.location
      appliedScalars.location = item.scalarValue
      next.location = item.scalarValue
      appliedFields.push('location')
    } else if (item.field === 'emails' && item.arrayValues?.length) {
      const known = new Set(next.emails.map(normalizeEmail))
      const fresh = item.arrayValues
        .map(normalizeEmail)
        .filter(email => email && !known.has(email) && !otherOwnedEmails.has(email))
      if (fresh.length > 0) {
        next.emails = [...next.emails, ...fresh]
        addedEmails.push(...fresh)
        appliedFields.push('emails')
      }
    } else if (item.field === 'phones' && item.arrayValues?.length) {
      const existingPhones = next.phones ?? []
      const knownDigits = new Set(existingPhones.map(phoneDigits))
      const fresh = item.arrayValues.filter(phone => {
        const digits = phoneDigits(phone)
        return digits.length >= 7 && !knownDigits.has(digits)
      })
      if (fresh.length > 0) {
        next.phones = [...existingPhones, ...fresh]
        addedPhones.push(...fresh)
        appliedFields.push('phones')
      }
    } else if (item.field === 'links' && item.linkValues?.length) {
      const existingUrls = new Set((next.links ?? []).map(link => link.url.toLowerCase()))
      const mergedLinks = normalizeLinks([...(next.links ?? []), ...item.linkValues])
      if (mergedLinks && mergedLinks.length > (next.links ?? []).length) {
        for (const link of mergedLinks) {
          if (!existingUrls.has(link.url.toLowerCase())) {
            addedLinkUrls.push(link.url.toLowerCase())
          }
        }
        next.links = mergedLinks
        appliedFields.push('links')
      }
    }
  }

  const baseUndoSnapshot: EnrichmentUndoSnapshot = {
    contactId: existing.id,
    previousContact,
    appliedFields,
    appliedAt: now,
    previousScalars,
    appliedScalars,
    addedEmails,
    addedPhones,
    addedLinkUrls,
    previousPhonesUndefined,
    previousLinksUndefined,
    ...(previousEnrichmentSource ? { previousEnrichmentSource: structuredClone(previousEnrichmentSource) } : {}),
  }

  if (appliedFields.length === 0) {
    return {
      store,
      contact: existing,
      appliedFields,
      skippedLockedFields,
      undoSnapshot: baseUndoSnapshot,
    }
  }

  const otherSources = (next.sources ?? []).filter(
    source => source.app !== 'signature-enrichment',
  )
  next.sources = [
    { app: 'signature-enrichment', at: now, context: 'Enriched from email signature' },
    ...otherSources,
  ]
  next.updatedAt = now

  const contacts = store.contacts.map(record =>
    record.id === contactId ? next : record,
  )

  return {
    store: { ...store, contacts, updatedAt: now },
    contact: next,
    appliedFields,
    skippedLockedFields,
    undoSnapshot: baseUndoSnapshot,
  }
}

/**
 * Field-scoped Undo: reverts ONLY the fields applied by this enrichment snapshot
 * on the live contact record, preserving any intervening edits and newly added
 * `lockedFields` entries made since Apply.
 */
export function undoSignatureEnrichment(
  store: PeopleStore,
  snapshot: EnrichmentUndoSnapshot,
  now = new Date().toISOString(),
): { store: PeopleStore; contact: ContactRecord | null } {
  const live = store.contacts.find(record => record.id === snapshot.contactId)
  if (!live) return { store, contact: null }

  const restored: ContactRecord = structuredClone(live)
  const appliedSet = new Set(snapshot.appliedFields)

  if (
    appliedSet.has('name') &&
    snapshot.previousScalars.name !== undefined &&
    !isFieldLocked(live, 'name') &&
    live.name === snapshot.appliedScalars.name
  ) {
    restored.name = snapshot.previousScalars.name
  }
  for (const field of ['title', 'org', 'location'] as const) {
    if (!appliedSet.has(field)) continue
    // Never clobber a field that was subsequently edited or locked after Apply.
    if (isFieldLocked(live, field)) continue
    if (live[field] !== snapshot.appliedScalars[field]) continue
    const prev = snapshot.previousScalars[field]
    if (prev === undefined) delete restored[field]
    else restored[field] = prev
  }

  if (appliedSet.has('emails') && snapshot.addedEmails.length > 0 && !isFieldLocked(live, 'emails')) {
    const removeSet = new Set(snapshot.addedEmails.map(normalizeEmail))
    const remaining = restored.emails.filter(email => !removeSet.has(normalizeEmail(email)))
    if (remaining.length > 0) restored.emails = remaining
  }

  if (appliedSet.has('phones') && snapshot.addedPhones.length > 0 && !isFieldLocked(live, 'phones')) {
    const removeDigits = new Set(snapshot.addedPhones.map(phoneDigits))
    const remaining = (restored.phones ?? []).filter(phone => !removeDigits.has(phoneDigits(phone)))
    if (remaining.length === 0 && snapshot.previousPhonesUndefined) delete restored.phones
    else restored.phones = remaining
  }

  if (appliedSet.has('links') && snapshot.addedLinkUrls.length > 0 && !isFieldLocked(live, 'links')) {
    const removeUrls = new Set(snapshot.addedLinkUrls.map(url => url.toLowerCase()))
    const remaining = (restored.links ?? []).filter(link => !removeUrls.has(link.url.toLowerCase()))
    if (remaining.length === 0 && snapshot.previousLinksUndefined) delete restored.links
    else restored.links = remaining
  }

  const withoutStamp = (restored.sources ?? []).filter(
    source => !(source.app === 'signature-enrichment' && source.at === snapshot.appliedAt),
  )
  restored.sources = snapshot.previousEnrichmentSource
    ? [structuredClone(snapshot.previousEnrichmentSource), ...withoutStamp]
    : withoutStamp
  restored.updatedAt = now

  const contacts = store.contacts.map(record =>
    record.id === snapshot.contactId ? restored : record,
  )
  return {
    store: { ...store, contacts, updatedAt: now },
    contact: restored,
  }
}
