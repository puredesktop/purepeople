import { useEffect, useMemo, useState } from 'react'
import { styled } from 'styled-components'
import {
  buildWarmthRadar,
  CADENCE_PRESETS,
  generateCheckInDraft,
  logContactTouch,
  setContactCadence,
  setContactVip,
  type CheckInDraft,
  type CheckInTone,
  type ContactWarmthAssessment,
  type WarmthFilter,
  type WarmthTier,
} from '../../lib/warmthRadar'
import {
  copyText,
  queueCheckInDraftOutbox,
  readCheckInDraftOutbox,
  removeCheckInDraftOutbox,
  retryCheckInDraftToPureMail,
  type QueuedCheckInDraft,
} from '../../lib/peopleBridge'
import { primaryLook, quiet, quietLabel, statusLabel } from '../../ui/styles'
import type { PeopleStore, PeopleUpdate } from '../../types'

/** PureSerif (prose, names, numbers that are read) and PureSans (every control and label): the platform faces. */
const SERIF = 'var(--platform-typography-font-family-content)'
const SANS = 'var(--platform-typography-font-family)'

/** Square focus ring: the highlight is a straight 2px edge, never a rounded glow. */
const FOCUS_RING = `
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: -1px;
  }
`

/** What is chosen (a filter, a tone, a VIP toggle that is on): the shared selected look, edge to edge and square. */
const CHOSEN = `
  border-radius: 0;
  border-color: var(--p-text);
  background: var(--p-chosen);
  box-shadow: var(--p-chosen-edge);
  color: var(--pp-ink-deep);

  &:hover:not(:disabled) {
    border-color: var(--p-text);
    background: var(--p-chosen);
  }
`

const FILTER_OPTIONS: { id: WarmthFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'cooling_vips', label: 'Cooling VIPs' },
  { id: 'cooling', label: 'Cooling' },
  { id: 'warm', label: 'Warm' },
  { id: 'cold', label: 'Cold' },
]

const TONE_OPTIONS: { id: CheckInTone; label: string }[] = [
  { id: 'warm', label: 'Warm' },
  { id: 'concise', label: 'Concise' },
  { id: 'executive', label: 'Executive' },
]

function tierLabel(tier: WarmthTier): string {
  if (tier === 'warm') return 'Warm'
  if (tier === 'steady') return 'Steady'
  if (tier === 'cooling') return 'Cooling'
  return 'Cold'
}

export function WarmthRadarView({
  store,
  update,
  filter,
  onFilterChange,
  query,
  onQueryChange,
  focusedContactId,
  initialDraftContactId,
  onDraftOpened,
  onOpenPerson,
  onOpenSignatureEnrich,
}: {
  store: PeopleStore
  update: PeopleUpdate
  filter: WarmthFilter
  onFilterChange: (filter: WarmthFilter) => void
  query: string
  onQueryChange: (query: string) => void
  focusedContactId?: string | null
  initialDraftContactId?: string | null
  onDraftOpened?: () => void
  onOpenPerson: (contactId: string) => void
  onOpenSignatureEnrich: (contactId?: string) => void
}): React.ReactElement {
  const [draftAssessmentId, setDraftAssessmentId] = useState<string | null>(null)
  const [draftTone, setDraftTone] = useState<CheckInTone>('warm')
  const [draftSubject, setDraftSubject] = useState('')
  const [draftBody, setDraftBody] = useState('')
  const [draftContextSummary, setDraftContextSummary] = useState('')
  const [draftStatus, setDraftStatus] = useState<string | null>(null)
  const [outbox, setOutbox] = useState<QueuedCheckInDraft[]>(() => readCheckInDraftOutbox())
  const [outboxOpen, setOutboxOpen] = useState(false)
  const [actionFeedback, setActionFeedback] = useState<string | null>(null)

  const radar = useMemo(
    () => buildWarmthRadar(store, { filter, query }),
    [store, filter, query],
  )

  const openDraftFor = (assessment: ContactWarmthAssessment, tone: CheckInTone = 'warm'): void => {
    const generated: CheckInDraft = generateCheckInDraft(assessment, { tone })
    setDraftAssessmentId(assessment.contact.id)
    setDraftTone(tone)
    setDraftSubject(generated.subject)
    setDraftBody(generated.body)
    setDraftContextSummary(generated.contextSummary)
    setDraftStatus(null)
  }

  useEffect(() => {
    if (!initialDraftContactId) return
    const target = radar.all.find(item => item.contact.id === initialDraftContactId)
    if (target) {
      openDraftFor(target, 'warm')
      onDraftOpened?.()
    }
  }, [initialDraftContactId, radar.all, onDraftOpened])

  const activeDraftAssessment = useMemo(
    () =>
      draftAssessmentId
        ? radar.all.find(item => item.contact.id === draftAssessmentId) ?? null
        : null,
    [draftAssessmentId, radar.all],
  )

  useEffect(() => {
    if (!draftAssessmentId) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setDraftAssessmentId(null)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [draftAssessmentId])

  const filterCount = (id: WarmthFilter): number => {
    if (id === 'all') return radar.summary.totalContacts
    if (id === 'cooling_vips') return radar.summary.coolingVipCount
    if (id === 'cooling') return radar.summary.coolingCount
    if (id === 'warm') return radar.summary.warmCount
    return radar.summary.coldCount
  }

  const handleToggleVip = (item: ContactWarmthAssessment): void => {
    const nextVip = !item.isVip
    void update(current => setContactVip(current, item.contact.id, nextVip)).then(() => {
      setActionFeedback(
        nextVip
          ? `${item.contact.name} marked as VIP (${item.contact.cadenceDays ?? 30}d cadence).`
          : `${item.contact.name} removed from VIPs.`,
      )
    })
  }

  const handleCadenceChange = (contactId: string, rawValue: string): void => {
    const cadence = rawValue === 'auto' ? null : Number(rawValue)
    void update(current => setContactCadence(current, contactId, cadence)).then(() => {
      setActionFeedback(
        cadence === null
          ? 'Cadence reset to automatic default.'
          : `Expected check-in cadence set to ${cadence} days.`,
      )
    })
  }

  const handleLogTouch = (contactId: string, name: string, context = 'Check-in logged'): void => {
    void update(current => logContactTouch(current, contactId, context)).then(() => {
      setActionFeedback(`Logged check-in with ${name} — warmth refreshed.`)
      setDraftStatus(`Logged check-in with ${name} — relationship is now warm.`)
    })
  }

  const handleCopyDraft = async (): Promise<void> => {
    const fullText = `Subject: ${draftSubject}\n\n${draftBody}`
    const ok = await copyText(fullText)
    setDraftStatus(
      ok
        ? 'Draft copied to clipboard — ready to review and paste.'
        : 'Could not access clipboard; select and copy the draft text manually.',
    )
  }

  const handleQueueDraft = async (): Promise<void> => {
    if (!activeDraftAssessment) return
    const primaryEmail = activeDraftAssessment.contact.emails[0] ?? ''
    if (!primaryEmail) {
      setDraftStatus('This contact has no email address yet. Add an email or copy the draft.')
      return
    }
    try {
      const queued = await queueCheckInDraftOutbox({
        contactId: activeDraftAssessment.contact.id,
        to: { name: activeDraftAssessment.contact.name, email: primaryEmail },
        subject: draftSubject.trim() || `Checking in`,
        body: draftBody,
      })
      setOutbox(readCheckInDraftOutbox())
      setDraftStatus(
        queued.delivery === 'puremail-intent'
          ? `Queued to PureMail Draft Outbox for ${activeDraftAssessment.contact.name} (never sent automatically).`
          : queued.delivery === 'local-outbox-deferred'
            ? `Saved to local PureMail Draft Outbox for ${activeDraftAssessment.contact.name} (another PureMail draft is still pending — kept separate so recipients are never combined).`
            : `Saved to local PureMail Draft Outbox for ${activeDraftAssessment.contact.name} — review before sending.`,
      )
    } catch (error) {
      setDraftStatus(error instanceof Error ? error.message : 'Could not queue draft.')
    }
  }

  return (
    <RadarRoot aria-label="Relationship Warmth Radar">
      <RadarHeader>
        <HeaderLeft>
          <HeaderKicker>Relationship Intelligence</HeaderKicker>
          <RadarTitle>Warmth Radar</RadarTitle>
          <RadarSubtitle>
            Deterministic recency and cadence tracking. Flags cooling VIPs early with local-only check-in drafts.
          </RadarSubtitle>
        </HeaderLeft>
        <HeaderRight>
          {outbox.length > 0 ? (
            <HeaderBtn
              type="button"
              aria-expanded={outboxOpen}
              onClick={() => setOutboxOpen(open => !open)}
            >
              Draft Outbox ({outbox.length})
            </HeaderBtn>
          ) : null}
          <HeaderBtn type="button" onClick={() => onOpenSignatureEnrich(focusedContactId ?? undefined)}>
            Signature Enrich
          </HeaderBtn>
        </HeaderRight>
      </RadarHeader>

      <KpiGrid aria-label="Warmth summary metrics">
        <KpiCard $tone={radar.summary.coolingVipCount > 0 ? 'warn' : 'ok'}>
          <KpiLabel>VIPs needing check-in</KpiLabel>
          <KpiValue>{radar.summary.coolingVipCount}</KpiValue>
          <KpiMeta>
            {radar.summary.vipCount} total VIP {radar.summary.vipCount === 1 ? 'contact' : 'contacts'}
          </KpiMeta>
        </KpiCard>
        <KpiCard $tone="neutral">
          <KpiLabel>Average warmth</KpiLabel>
          <KpiValue>{radar.summary.averageWarmth}<KpiUnit>/100</KpiUnit></KpiValue>
          <KpiMeta>
            {radar.summary.warmCount} warm · {radar.summary.steadyCount} steady
          </KpiMeta>
        </KpiCard>
        <KpiCard $tone={radar.summary.coolingCount > 0 ? 'cool' : 'neutral'}>
          <KpiLabel>Cooling relationships</KpiLabel>
          <KpiValue>{radar.summary.coolingCount}</KpiValue>
          <KpiMeta>Past target cadence</KpiMeta>
        </KpiCard>
        <KpiCard $tone="neutral">
          <KpiLabel>Cold / Outbox</KpiLabel>
          <KpiValue>{radar.summary.coldCount}</KpiValue>
          <KpiMeta>
            {outbox.length} queued {outbox.length === 1 ? 'draft' : 'drafts'}
          </KpiMeta>
        </KpiCard>
      </KpiGrid>

      <Toolbar>
        <FilterBar role="group" aria-label="Warmth filter chips">
          {FILTER_OPTIONS.map(option => {
            const count = filterCount(option.id)
            const active = filter === option.id
            return (
              <FilterChip
                key={option.id}
                type="button"
                aria-pressed={active}
                $active={active}
                $alert={option.id === 'cooling_vips' && count > 0}
                onClick={() => onFilterChange(option.id)}
              >
                <span>{option.label}</span>
                <FilterCount $active={active}>{count}</FilterCount>
              </FilterChip>
            )
          })}
        </FilterBar>
        <ToolbarSearch
          type="search"
          aria-label="Filter warmth radar contacts"
          placeholder="Filter by name, org, topic…"
          value={query}
          onChange={event => onQueryChange(event.currentTarget.value)}
        />
      </Toolbar>

      {outboxOpen && outbox.length > 0 ? (
        <OutboxPanel aria-label="Queued Check-In Draft Outbox">
          <OutboxHead>
            <div>
              <HeaderKicker>Local Draft Outbox</HeaderKicker>
              <OutboxTitle>Queued Check-In Drafts ({outbox.length})</OutboxTitle>
            </div>
            <SmallBtn type="button" onClick={() => setOutboxOpen(false)}>
              Hide
            </SmallBtn>
          </OutboxHead>
          <OutboxList>
            {outbox.map(entry => {
              const matchedAssessment = radar.all.find(item => item.contact.id === entry.contactId)
              return (
                <OutboxItem key={entry.id}>
                  <OutboxMeta>
                    <strong>{entry.to.name}</strong>
                    <span>{entry.subject}</span>
                    <OutboxDelivery>
                      {entry.delivery === 'puremail-intent'
                        ? 'Handed to PureMail'
                        : entry.delivery === 'local-outbox-deferred'
                          ? 'Deferred — retry when PureMail composer is free'
                          : 'Saved locally — copy or open in PureMail'}
                    </OutboxDelivery>
                  </OutboxMeta>
                  <OutboxActions>
                    {matchedAssessment ? (
                      <SmallBtn
                        type="button"
                        onClick={() => {
                          setDraftAssessmentId(matchedAssessment.contact.id)
                          setDraftSubject(entry.subject)
                          setDraftBody(entry.body)
                          setDraftContextSummary(matchedAssessment.decayReason)
                          setDraftStatus('Reopened saved draft from local outbox.')
                        }}
                      >
                        Reopen
                      </SmallBtn>
                    ) : null}
                    {entry.delivery === 'local-outbox-deferred' ? (
                      <SmallBtn
                        type="button"
                        onClick={async () => {
                          const retried = await retryCheckInDraftToPureMail(entry.id)
                          setOutbox(readCheckInDraftOutbox())
                          if (retried?.delivery === 'puremail-intent') {
                            setActionFeedback(`Handed ${entry.to.name}'s draft to PureMail.`)
                          } else {
                            setActionFeedback('PureMail still has another pending draft — kept safely in local outbox.')
                          }
                        }}
                      >
                        Send to PureMail
                      </SmallBtn>
                    ) : null}
                    <SmallBtn
                      type="button"
                      onClick={() => {
                        setOutbox(removeCheckInDraftOutbox(entry.id))
                        setActionFeedback(`Removed ${entry.to.name}'s draft from local outbox.`)
                      }}
                    >
                      Remove
                    </SmallBtn>
                  </OutboxActions>
                </OutboxItem>
              )
            })}
          </OutboxList>
        </OutboxPanel>
      ) : null}

      <RadarList role="list" aria-label="Tracked relationships">
        {radar.filtered.length === 0 ? (
          <EmptyCard>
            <h3>
              {store.contacts.length === 0
                ? 'No contacts to track yet'
                : 'No relationships match this filter'}
            </h3>
            <p>
              {store.contacts.length === 0
                ? 'Add contacts in People or enrich an email signature to start tracking warmth.'
                : 'Switch filter chips or mark key people as VIP to surface cooling relationships.'}
            </p>
          </EmptyCard>
        ) : (
          radar.filtered.map(item => {
            const isFocused = focusedContactId === item.contact.id
            const cadenceSelectValue =
              item.cadenceSource === 'custom' ? String(item.expectedCadenceDays) : 'auto'
            return (
              <RadarRow
                key={item.contact.id}
                role="listitem"
                $coolingVip={item.isCoolingVip}
                $focused={isFocused}
              >
                <RowTop>
                  <IdentityCol>
                    <NameLine>
                      <NameButton
                        type="button"
                        onClick={() => onOpenPerson(item.contact.id)}
                      >
                        {item.contact.name}
                      </NameButton>
                      {item.isCoolingVip ? (
                        <CoolingVipBadge
                          type="button"
                          title={`Overdue: ${item.decayReason}. Draft a check-in.`}
                          aria-label={`Cooling VIP: draft a check-in with ${item.contact.name}`}
                          onClick={() => openDraftFor(item, 'warm')}
                        >
                          Cooling VIP
                        </CoolingVipBadge>
                      ) : item.isVip ? (
                        <VipBadge>VIP</VipBadge>
                      ) : null}
                      <TierBadge $tier={item.tier}>{tierLabel(item.tier)}</TierBadge>
                    </NameLine>
                    <SubMeta>
                      {[item.contact.title, item.contact.org, item.contact.location]
                        .filter(Boolean)
                        .join(' · ') || item.contact.emails[0]}
                    </SubMeta>
                  </IdentityCol>

                  <ScoreBlock aria-label={`Warmth score ${item.warmthScore} out of 100`}>
                    <ScoreNumber $tier={item.tier}>{item.warmthScore}</ScoreNumber>
                    <ScoreBarTrack>
                      <ScoreBarFill $tier={item.tier} $pct={item.warmthScore} />
                    </ScoreBarTrack>
                  </ScoreBlock>
                </RowTop>

                <ReasonRow>
                  <DecayReasonText>{item.decayReason}</DecayReasonText>
                  {item.lastTouchContext ? (
                    <ContextNote>Last context: {item.lastTouchContext}</ContextNote>
                  ) : null}
                </ReasonRow>

                <RowControls>
                  <ControlGroup>
                    <VipToggleBtn
                      type="button"
                      aria-pressed={item.isVip}
                      $active={item.isVip}
                      onClick={() => handleToggleVip(item)}
                    >
                      {item.isVip ? '★ VIP' : '☆ Mark VIP'}
                    </VipToggleBtn>
                    <CadenceLabel>
                      <span>Cadence</span>
                      <CadenceSelect
                        aria-label={`Check-in cadence for ${item.contact.name}`}
                        value={cadenceSelectValue}
                        onChange={event =>
                          handleCadenceChange(item.contact.id, event.currentTarget.value)
                        }
                      >
                        <option value="auto">
                          Auto ({item.isVip ? '30d' : item.contact.customer && item.contact.customer.status !== 'Inactive' ? '45d' : '90d'})
                        </option>
                        {CADENCE_PRESETS.map(days => (
                          <option key={days} value={String(days)}>
                            Every {days}d
                          </option>
                        ))}
                      </CadenceSelect>
                    </CadenceLabel>
                  </ControlGroup>

                  <ActionGroup>
                    <SmallBtn
                      type="button"
                      onClick={() => handleLogTouch(item.contact.id, item.contact.name)}
                    >
                      Log Touch
                    </SmallBtn>
                    <SmallBtn
                      type="button"
                      onClick={() => onOpenSignatureEnrich(item.contact.id)}
                    >
                      Enrich
                    </SmallBtn>
                    <DraftBtn
                      type="button"
                      $primary={item.isCoolingVip || item.tier === 'cooling' || item.tier === 'cold'}
                      onClick={() => openDraftFor(item, 'warm')}
                    >
                      Draft Check-In
                    </DraftBtn>
                  </ActionGroup>
                </RowControls>
              </RadarRow>
            )
          })
        )}
      </RadarList>

      {/* Feedback sits at the foot of the view and sticks to the bottom edge, so it never pushes the list down. */}
      {actionFeedback ? (
        <FeedbackBar role="status">
          <span>{actionFeedback}</span>
          <DismissBtn type="button" onClick={() => setActionFeedback(null)}>
            Dismiss
          </DismissBtn>
        </FeedbackBar>
      ) : null}

      {activeDraftAssessment ? (
        <DrawerScrim
          role="presentation"
          onClick={event => {
            if (event.target === event.currentTarget) setDraftAssessmentId(null)
          }}
        >
          <DraftDrawer
            role="dialog"
            aria-modal="true"
            aria-label={`Check-in draft for ${activeDraftAssessment.contact.name}`}
          >
            <DrawerHeader>
              <div>
                <HeaderKicker>1-Click Local Check-In Draft</HeaderKicker>
                <DrawerTitle>Check in with {activeDraftAssessment.contact.name}</DrawerTitle>
              </div>
              <SmallBtn type="button" onClick={() => setDraftAssessmentId(null)}>
                Close
              </SmallBtn>
            </DrawerHeader>

            <DraftContextBanner>
              <strong>Why now:</strong> {draftContextSummary}
            </DraftContextBanner>

            <ToneRow role="group" aria-label="Draft tone">
              <ToneCaption>Tone</ToneCaption>
              {TONE_OPTIONS.map(option => (
                <ToneBtn
                  key={option.id}
                  type="button"
                  aria-pressed={draftTone === option.id}
                  $active={draftTone === option.id}
                  onClick={() => openDraftFor(activeDraftAssessment, option.id)}
                >
                  {option.label}
                </ToneBtn>
              ))}
            </ToneRow>

            <DraftField>
              <span>To</span>
              <DraftReadOnly>
                {activeDraftAssessment.contact.name}{' '}
                {activeDraftAssessment.contact.emails[0]
                  ? `<${activeDraftAssessment.contact.emails[0]}>`
                  : '(no email on file)'}
              </DraftReadOnly>
            </DraftField>

            <DraftField>
              <label htmlFor="pp-checkin-subject">Subject</label>
              <DraftInput
                id="pp-checkin-subject"
                value={draftSubject}
                onChange={event => setDraftSubject(event.currentTarget.value)}
              />
            </DraftField>

            <DraftField>
              <label htmlFor="pp-checkin-body">Message</label>
              <DraftTextarea
                id="pp-checkin-body"
                rows={8}
                value={draftBody}
                onChange={event => setDraftBody(event.currentTarget.value)}
              />
            </DraftField>

            <SafetyNote>
              Local draft only — PurePeople never sends emails automatically. Review in PureMail Draft Outbox or copy to send.
            </SafetyNote>

            {draftStatus ? (
              <DraftStatusNotice role="status">{draftStatus}</DraftStatusNotice>
            ) : null}

            <DrawerFooter>
              <SmallBtn type="button" onClick={() => void handleCopyDraft()}>
                Copy Draft
              </SmallBtn>
              <SmallBtn
                type="button"
                onClick={() =>
                  handleLogTouch(
                    activeDraftAssessment.contact.id,
                    activeDraftAssessment.contact.name,
                    `Check-in drafted: ${draftSubject.trim() || 'Catch-up'}`,
                  )
                }
              >
                Log Touch
              </SmallBtn>
              <PrimaryBtn type="button" onClick={() => void handleQueueDraft()}>
                Queue to PureMail Draft Outbox
              </PrimaryBtn>
            </DrawerFooter>
          </DraftDrawer>
        </DrawerScrim>
      ) : null}
    </RadarRoot>
  )
}

const RadarRoot = styled.section`
  flex: 1;
  min-width: 0;
  min-height: 0;
  max-width: 100%;
  overflow-x: hidden;
  overflow-y: auto;
  /* The scrollbar's lane is always kept, so the view never shifts sideways when a long list starts to scroll. */
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
  padding: 28px 36px 36px;
  display: flex;
  flex-direction: column;
  gap: 18px;
  background: var(--n-sheet);
  color: var(--pp-ink);
  font-family: ${SANS};
  box-sizing: border-box;

  /* Controls take the face of the sheet (PureSans) unless they name their own; :where keeps this at zero weight. */
  :where(button, input, select, textarea) {
    font-family: inherit;
  }

  @media (max-width: 768px) {
    padding: 16px 14px 20px;
    gap: 14px;
  }
`

const RadarHeader = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex-wrap: wrap;
  min-width: 0;
`

const HeaderLeft = styled.div`
  display: flex;
  flex: 1 1 320px;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
`

const HeaderKicker = styled.div`
  font-family: ${SANS};
  font-size: var(--pure-chrome-label-size, 10.5px);
  font-weight: 600;
  letter-spacing: var(--pure-chrome-label-tracking, 0.05em);
  text-transform: uppercase;
  color: var(--pp-muted);
`

const RadarTitle = styled.h1`
  margin: 0;
  font-family: ${SERIF};
  font-size: 28px;
  font-weight: 500;
  line-height: 1.15;
  letter-spacing: -0.005em;
  color: var(--pp-ink-deep);

  @media (max-width: 768px) {
    font-size: 24px;
  }
`

const RadarSubtitle = styled.p`
  margin: 0;
  max-width: 62ch;
  font-family: ${SANS};
  font-size: 13.5px;
  line-height: 1.45;
  color: var(--pp-text-soft);
`

const HeaderRight = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
`

const HeaderBtn = styled.button`
  ${quiet}
`

const KpiGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 10px;
  min-width: 0;

  @media (max-width: 900px) {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }

  @media (max-width: 768px) {
    gap: 8px;
  }
`

const KpiCard = styled.div<{ $tone: 'warn' | 'cool' | 'ok' | 'neutral' }>`
  padding: 12px 14px;
  border: 1px solid var(--n-line);
  /* A status edge: straight, square, in the colour of what it says (amber needs you, green is done). */
  border-top: 3px solid
    ${({ $tone }) =>
      $tone === 'warn' || $tone === 'cool'
        ? 'var(--b-amber)'
        : $tone === 'ok'
          ? 'var(--p-done-text)'
          : 'var(--n-line)'};
  border-radius: 0;
  background: var(--n-panel);
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;

  @media (max-width: 768px) {
    padding: 10px 11px;
  }
`

const KpiLabel = styled.div`
  font-family: ${SANS};
  font-size: 11px;
  font-weight: 600;
  line-height: 1.3;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pp-text-soft);
  overflow-wrap: anywhere;
`

const KpiValue = styled.div`
  font-family: ${SERIF};
  font-size: 26px;
  font-weight: 600;
  line-height: 1.1;
  font-variant-numeric: tabular-nums lining-nums;
  color: var(--pp-ink-deep);

  @media (max-width: 768px) {
    font-size: 22px;
  }
`

const KpiUnit = styled.span`
  font-family: ${SANS};
  font-size: 12px;
  font-weight: 500;
  color: var(--pp-muted);
  margin-left: 2px;
`

const KpiMeta = styled.div`
  font-family: ${SANS};
  font-size: 12px;
  color: var(--pp-text-soft);
  overflow-wrap: anywhere;
`

const Toolbar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 12px;
  flex-wrap: wrap;
  min-width: 0;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--n-fence);
`

const FilterBar = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;
`

const FilterChip = styled.button<{ $active: boolean; $alert?: boolean }>`
  ${quiet}
  height: 28px;
  padding: 0 10px;
  border-radius: 0;
  font-weight: 600;
  box-shadow: none;
  ${({ $alert }) =>
    $alert
      ? `border-color: var(--b-amber); border-bottom-color: var(--b-amber); box-shadow: inset 3px 0 0 var(--b-amber);`
      : ''}
  ${({ $active }) => ($active ? CHOSEN : '')}
  ${FOCUS_RING}
`

const FilterCount = styled.span<{ $active: boolean }>`
  min-width: 1.5ch;
  font-size: 11px;
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: right;
  color: ${({ $active }) => ($active ? 'var(--pp-ink-deep)' : 'var(--pp-text-soft)')};
`

const ToolbarSearch = styled.input`
  min-width: 180px;
  flex: 1 1 200px;
  max-width: 280px;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--n-line);
  border-radius: 0;
  background: var(--n-sheet);
  color: var(--pp-ink);
  font-family: ${SANS};
  font-size: 13px;
  box-sizing: border-box;

  &:focus,
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: -1px;
  }

  @media (max-width: 768px) {
    min-width: 0;
    max-width: none;
    flex-basis: 100%;
    width: 100%;
  }
`

const FeedbackBar = styled.div`
  position: sticky;
  bottom: 0;
  z-index: 2;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  margin-top: auto;
  padding: 8px 12px;
  border: 1px solid var(--n-line);
  border-left: 3px solid var(--p-done-text);
  border-radius: 0;
  background: var(--n-panel);
  box-shadow: 0 -1px 0 var(--n-sheet);
  font-family: ${SANS};
  font-size: 13px;
  color: var(--pp-ink);

  > span {
    min-width: 0;
    overflow-wrap: anywhere;
  }
`

const DismissBtn = styled.button`
  flex: none;
  border: 0;
  padding: 0 2px;
  background: transparent;
  color: var(--pp-text-soft);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  cursor: pointer;

  &:hover {
    color: var(--pp-ink);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  ${FOCUS_RING}
`

const RadarList = styled.div`
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-top: 1px solid var(--n-line);
`

const EmptyCard = styled.div`
  padding: 28px 20px;
  border-bottom: 1px solid var(--n-fence);
  background: var(--n-panel);
  h3 {
    margin: 0 0 6px;
    font-family: ${SERIF};
    font-size: 18px;
    font-weight: 500;
    color: var(--pp-ink-deep);
  }
  p {
    margin: 0;
    font-family: ${SANS};
    font-size: 13.5px;
    line-height: 1.45;
    color: var(--pp-text-soft);
  }
`

const RadarRow = styled.article<{ $coolingVip: boolean; $focused: boolean }>`
  min-width: 0;
  padding: 14px 14px 12px 11px;
  border-bottom: 1px solid var(--n-fence);
  /* The edge is always 3px (transparent when quiet), so marking a row never moves its contents. */
  border-left: 3px solid
    ${({ $coolingVip, $focused }) =>
      $coolingVip ? 'var(--b-amber)' : $focused ? 'var(--p-text)' : 'transparent'};
  border-radius: 0;
  background: ${({ $focused }) => ($focused ? 'var(--p-chosen)' : 'var(--n-sheet)')};
  display: flex;
  flex-direction: column;
  gap: 8px;

  &:hover {
    background: ${({ $focused }) => ($focused ? 'var(--p-chosen)' : 'var(--n-hover)')};
  }

  @media (max-width: 768px) {
    padding: 12px 10px 12px 9px;
  }
`

const RowTop = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
`

const IdentityCol = styled.div`
  min-width: 0;
  flex: 1;
  display: flex;
  flex-direction: column;
  gap: 3px;
`

const NameLine = styled.div`
  display: flex;
  align-items: center;
  gap: 6px 7px;
  flex-wrap: wrap;
  min-width: 0;
`

const NameButton = styled.button`
  min-width: 0;
  max-width: 100%;
  border: 0;
  padding: 0;
  background: transparent;
  font-family: ${SERIF};
  font-size: 17px;
  font-weight: 600;
  line-height: 1.25;
  color: var(--pp-ink-deep);
  cursor: pointer;
  text-align: left;
  overflow-wrap: anywhere;

  &:hover {
    text-decoration: underline;
    text-underline-offset: 3px;
  }
  ${FOCUS_RING}

  @media (pointer: coarse), (max-width: 768px) {
    /* A name is a link, not a slab: it stays its own height even where touch targets grow. */
    min-height: 0 !important;
  }
`

/** The cooling VIP label is the shortcut: pressing it opens the check-in draft. It keeps its label look. */
const CoolingVipBadge = styled.button`
  ${statusLabel('needs-you')}
  border: 0;
  margin: 0;
  font-family: ${SANS};
  cursor: pointer;

  &:hover {
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: 1px;
  }

  @media (pointer: coarse), (max-width: 768px) {
    min-height: 18px !important;
  }
`

const VipBadge = styled.span`
  ${quietLabel}
  --lab-colour: var(--p-text);
`

const TierBadge = styled.span<{ $tier: WarmthTier }>`
  ${({ $tier }) =>
    $tier === 'warm'
      ? statusLabel('done')
      : $tier === 'steady'
        ? statusLabel('working')
        : $tier === 'cooling'
          ? statusLabel('needs-you')
          : statusLabel('failed')}
`

const SubMeta = styled.div`
  font-family: ${SANS};
  font-size: 13px;
  line-height: 1.4;
  color: var(--pp-text-soft);
  overflow-wrap: anywhere;
`

const ScoreBlock = styled.div`
  flex: none;
  width: 68px;
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: 4px;

  @media (max-width: 420px) {
    width: 52px;
  }
`

const ScoreNumber = styled.div<{ $tier: WarmthTier }>`
  font-family: ${SERIF};
  font-size: 18px;
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums lining-nums;
  color: ${({ $tier }) =>
    $tier === 'warm'
      ? 'var(--p-done-text)'
      : $tier === 'steady'
        ? 'var(--p-working-text)'
        : $tier === 'cooling'
          ? 'var(--p-needs-you-text)'
          : 'var(--p-failed-text)'};
`

const ScoreBarTrack = styled.div`
  width: 100%;
  height: 5px;
  border-radius: 0;
  background: var(--n-fence);
  box-shadow: inset 0 0 0 1px var(--n-line);
  overflow: hidden;
`

const ScoreBarFill = styled.div<{ $tier: WarmthTier; $pct: number }>`
  width: ${({ $pct }) => Math.max(4, Math.min(100, $pct))}%;
  height: 100%;
  border-radius: 0;
  background: ${({ $tier }) =>
    $tier === 'warm'
      ? 'var(--p-done-text)'
      : $tier === 'steady'
        ? 'var(--p-working-text)'
        : $tier === 'cooling'
          ? 'var(--b-amber)'
          : 'var(--p-failed-text)'};
`

const ReasonRow = styled.div`
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 4px 10px;
  flex-wrap: wrap;
  min-width: 0;
`

const DecayReasonText = styled.span`
  min-width: 0;
  font-family: ${SANS};
  font-size: 13px;
  font-weight: 600;
  color: var(--pp-ink);
  overflow-wrap: anywhere;
`

const ContextNote = styled.span`
  min-width: 0;
  font-family: ${SANS};
  font-size: 12.5px;
  color: var(--pp-text-soft);
  overflow-wrap: anywhere;
`

const RowControls = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px 10px;
  flex-wrap: wrap;
  min-width: 0;
  padding-top: 4px;
`

const ControlGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  min-width: 0;
`

const ActionGroup = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  min-width: 0;

  @media (max-width: 768px) {
    flex: 1 1 100%;

    > button {
      flex: 1 1 0;
      min-width: 0;
    }
  }
`

const VipToggleBtn = styled.button<{ $active: boolean }>`
  ${quiet}
  height: 26px;
  padding: 0 8px;
  font-size: 12px;
  ${({ $active }) => ($active ? CHOSEN : '')}
  ${FOCUS_RING}
`

const CadenceLabel = styled.label`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  font-family: ${SANS};
  font-size: 12px;
  font-weight: 600;
  color: var(--pp-text-soft);
`

const CadenceSelect = styled.select`
  height: 26px;
  max-width: 100%;
  padding: 0 6px;
  border: 1px solid var(--n-btn-line);
  border-radius: 0;
  background: var(--n-sheet);
  color: var(--pp-ink);
  font-family: ${SANS};
  font-size: 12px;
  cursor: pointer;
  ${FOCUS_RING}
`

const SmallBtn = styled.button`
  ${quiet}
  height: 26px;
  padding: 0 9px;
  font-size: 12px;
  ${FOCUS_RING}
`

const DraftBtn = styled.button<{ $primary: boolean }>`
  ${quiet}
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  ${({ $primary }) => ($primary ? primaryLook : '')}
  ${FOCUS_RING}
`

const PrimaryBtn = styled.button`
  ${quiet}
  ${primaryLook}
  ${FOCUS_RING}
`

const DrawerScrim = styled.div`
  position: fixed;
  inset: 0;
  z-index: 60;
  background: var(--pp-scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  box-sizing: border-box;
  overflow: hidden;
  overscroll-behavior: contain;

  @media (max-width: 640px) {
    padding: 0;
    align-items: flex-end;
  }
`

const DraftDrawer = styled.div`
  width: min(620px, 100%);
  max-width: 100%;
  max-height: min(88vh, 760px);
  max-height: min(88dvh, 760px);
  overflow-x: hidden;
  overflow-y: auto;
  scrollbar-gutter: stable;
  background: var(--n-sheet);
  color: var(--pp-ink);
  border: 1px solid var(--n-strong);
  border-top: 3px solid var(--b-amber);
  border-radius: 0;
  padding: 20px 22px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  box-sizing: border-box;
  box-shadow: 0 16px 40px var(--pp-shadow-deep);
  font-family: ${SANS};

  :where(button, input, select, textarea) {
    font-family: inherit;
  }

  @media (max-width: 640px) {
    width: 100%;
    max-height: 92vh;
    max-height: 92dvh;
    padding: 16px 14px calc(16px + env(safe-area-inset-bottom, 0px));
    border-left: 0;
    border-right: 0;
    border-bottom: 0;
  }
`

const DrawerHeader = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;

  > div {
    min-width: 0;
  }
`

const DrawerTitle = styled.h2`
  margin: 2px 0 0;
  font-family: ${SERIF};
  font-size: 22px;
  font-weight: 500;
  line-height: 1.2;
  color: var(--pp-ink-deep);
  overflow-wrap: anywhere;

  @media (max-width: 640px) {
    font-size: 19px;
  }
`

const DraftContextBanner = styled.div`
  padding: 8px 10px;
  border: 1px solid var(--n-line);
  border-left: 3px solid var(--b-amber);
  border-radius: 0;
  background: var(--n-panel);
  font-family: ${SANS};
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--pp-ink);
  overflow-wrap: anywhere;

  strong {
    font-weight: 700;
    color: var(--pp-ink-deep);
  }
`

const ToneRow = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
`

const ToneCaption = styled.span`
  font-family: ${SANS};
  font-size: 11.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pp-text-soft);
  margin-right: 4px;
`

const ToneBtn = styled.button<{ $active: boolean }>`
  ${quiet}
  height: 24px;
  padding: 0 9px;
  font-size: 12px;
  ${({ $active }) => ($active ? CHOSEN : '')}
  ${FOCUS_RING}
`

const DraftField = styled.div`
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;

  label,
  > span {
    font-family: ${SANS};
    font-size: 11.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--pp-text-soft);
  }
`

const DraftReadOnly = styled.div`
  padding: 6px 10px;
  border: 1px solid var(--n-fence);
  border-radius: 0;
  background: var(--n-panel);
  font-family: ${SANS};
  font-size: 13.5px;
  color: var(--pp-ink);
  overflow-wrap: anywhere;
`

const DraftInput = styled.input`
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: 7px 10px;
  border: 1px solid var(--n-line);
  border-radius: 0;
  background: var(--n-sheet);
  color: var(--pp-ink);
  font-family: ${SANS};
  font-size: 14px;

  &:focus,
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: -1px;
  }
`

const DraftTextarea = styled.textarea`
  width: 100%;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  padding: 10px;
  border: 1px solid var(--n-line);
  border-radius: 0;
  background: var(--n-sheet);
  color: var(--pp-ink);
  font-family: ${SERIF};
  font-size: 15px;
  line-height: 1.55;
  resize: vertical;

  &:focus,
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: -1px;
  }
`

const SafetyNote = styled.div`
  font-family: ${SANS};
  font-size: 12px;
  line-height: 1.45;
  color: var(--pp-text-soft);
`

const DraftStatusNotice = styled.div`
  padding: 8px 10px;
  border: 1px solid var(--n-line);
  border-left: 3px solid var(--p-done-text);
  border-radius: 0;
  background: var(--n-panel);
  font-family: ${SANS};
  font-size: 13px;
  color: var(--pp-ink);
  overflow-wrap: anywhere;
`

const DrawerFooter = styled.div`
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: 8px;
  flex-wrap: wrap;
  padding-top: 10px;
  border-top: 1px solid var(--n-fence);

  @media (max-width: 640px) {
    > button {
      flex: 1 1 calc(50% - 4px);
      min-width: 0;
    }
    > button:last-child {
      flex-basis: 100%;
      order: -1;
    }
  }
`

const OutboxPanel = styled.section`
  border: 1px solid var(--n-line);
  border-left: 3px solid var(--p-text);
  border-radius: 0;
  background: var(--n-panel);
  padding: 12px 14px;
  display: flex;
  flex-direction: column;
  gap: 10px;
`

const OutboxHead = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
`

const OutboxTitle = styled.h2`
  margin: 2px 0 0;
  font-family: ${SERIF};
  font-size: 16px;
  font-weight: 600;
  color: var(--pp-ink-deep);
`

const OutboxList = styled.div`
  display: flex;
  flex-direction: column;
  border-top: 1px solid var(--n-fence);
`

const OutboxItem = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  padding: 8px 0;
  border-bottom: 1px solid var(--n-fence);

  &:last-child {
    border-bottom: 0;
    padding-bottom: 0;
  }
`

const OutboxMeta = styled.div`
  min-width: 0;
  flex: 1 1 240px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-family: ${SANS};
  font-size: 13px;
  color: var(--pp-ink);

  strong {
    font-weight: 600;
    color: var(--pp-ink-deep);
  }
  span {
    overflow-wrap: anywhere;
  }
`

const OutboxDelivery = styled.span`
  font-size: 12px;
  color: var(--pp-text-soft);
`

const OutboxActions = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
`
