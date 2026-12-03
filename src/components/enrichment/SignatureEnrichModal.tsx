import { useEffect, useMemo, useRef, useState } from 'react'
import { styled } from 'styled-components'
import {
  applySignatureEnrichment,
  computeSignatureDiff,
  matchContactForSignature,
  parseEmailSignature,
  SIGNATURE_SAMPLES,
  undoSignatureEnrichment,
  unlockContactField,
  type EnrichmentFieldKey,
  type EnrichmentUndoSnapshot,
} from '../../lib/signatureEnrichment'
import { primaryLook, quiet, statusLabel } from '../../ui/styles'
import type { ContactRecord, PeopleStore, PeopleUpdate } from '../../types'

/** PureSerif for the title, PureSans for every label, control and value: the platform faces. */
const SERIF = 'var(--platform-typography-font-family-content)'
const SANS = 'var(--platform-typography-font-family)'

/** Square focus ring: the highlight is a straight 2px edge. */
const FOCUS_RING = `
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: -1px;
  }
`

export function SignatureEnrichModal({
  store,
  update,
  initialContactId,
  onClose,
  onOpenPerson,
}: {
  store: PeopleStore
  update: PeopleUpdate
  initialContactId?: string | null
  onClose: () => void
  onOpenPerson?: (contactId: string) => void
}): React.ReactElement {
  const [rawText, setRawText] = useState('')
  const [manualContactId, setManualContactId] = useState<string>(initialContactId ?? '')
  const [selectedFields, setSelectedFields] = useState<Set<EnrichmentFieldKey>>(new Set())
  const [undoSnapshot, setUndoSnapshot] = useState<EnrichmentUndoSnapshot | null>(null)
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const diffListRef = useRef<HTMLDivElement | null>(null)

  /** The locked summary is a shortcut: it brings the first locked field into view and puts focus on its Unlock control. */
  const revealFirstLocked = (): void => {
    const target = diffListRef.current?.querySelector<HTMLButtonElement>('[data-unlock-field]')
    if (!target) return
    target.scrollIntoView?.({ block: 'nearest' })
    target.focus()
  }

  useEffect(() => {
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])

  const parsed = useMemo(() => parseEmailSignature(rawText), [rawText])

  const autoMatch = useMemo(
    () => (rawText.trim() ? matchContactForSignature(store, parsed) : null),
    [store, parsed, rawText],
  )

  const targetContact: ContactRecord | null = useMemo(() => {
    if (manualContactId) {
      return store.contacts.find(c => c.id === manualContactId) ?? null
    }
    return autoMatch?.contact ?? null
  }, [manualContactId, store.contacts, autoMatch])

  const diff = useMemo(
    () =>
      targetContact && rawText.trim()
        ? computeSignatureDiff(targetContact, parsed, { allContacts: store.contacts })
        : null,
    [targetContact, parsed, rawText, store.contacts],
  )

  // Reset checkbox defaults only when the target contact or pasted signature text changes;
  // unlocking one field must preserve any fields the user already unchecked.
  const sourceContextKey = `${targetContact?.id ?? ''}|${rawText}`
  const prevSourceContextRef = useRef<string>('')
  const prevLockedFieldsRef = useRef<Set<EnrichmentFieldKey>>(new Set())

  useEffect(() => {
    if (!diff) {
      setSelectedFields(new Set())
      prevSourceContextRef.current = sourceContextKey
      prevLockedFieldsRef.current = new Set()
      return
    }
    const currentLocked = new Set(
      diff.fields.filter(f => f.isLocked).map(f => f.field),
    )
    if (prevSourceContextRef.current !== sourceContextKey) {
      setSelectedFields(
        new Set(diff.fields.filter(f => f.defaultSelected).map(f => f.field)),
      )
    } else {
      setSelectedFields(prev => {
        const next = new Set<EnrichmentFieldKey>()
        for (const item of diff.fields) {
          const selectable = !item.isLocked && (item.status === 'new' || item.status === 'update')
          if (!selectable) continue
          // Preserve user's existing selection; auto-select only fields that just unlocked.
          if (prev.has(item.field) || prevLockedFieldsRef.current.has(item.field)) {
            next.add(item.field)
          }
        }
        return next
      })
    }
    prevSourceContextRef.current = sourceContextKey
    prevLockedFieldsRef.current = currentLocked
  }, [sourceContextKey, diff])

  const toggleField = (field: EnrichmentFieldKey): void => {
    setSelectedFields(prev => {
      const next = new Set(prev)
      if (next.has(field)) next.delete(field)
      else next.add(field)
      return next
    })
  }

  const handleUnlockField = async (field: EnrichmentFieldKey, label: string): Promise<void> => {
    if (!targetContact) return
    setBusy(true)
    try {
      await update(current => unlockContactField(current, targetContact.id, field))
      setStatusMessage(`Unlocked "${label}" on ${targetContact.name}. You can now select it to apply.`)
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : 'Could not unlock field.')
    } finally {
      setBusy(false)
    }
  }

  const handleApply = async (): Promise<void> => {
    if (!targetContact || !diff || selectedFields.size === 0) return
    setBusy(true)
    setStatusMessage(null)
    try {
      let snapshot: EnrichmentUndoSnapshot | null = null
      let applied: EnrichmentFieldKey[] = []
      let skippedLocked: EnrichmentFieldKey[] = []
      const chosen = [...selectedFields]
      await update(current => {
        // Recompute diff against latest store state to guarantee lockedFields safety.
        const liveContact = current.contacts.find(c => c.id === targetContact.id)
        if (!liveContact) return current
        const liveDiff = computeSignatureDiff(liveContact, parsed, { allContacts: current.contacts })
        const result = applySignatureEnrichment(current, liveContact.id, liveDiff, chosen)
        snapshot = result.undoSnapshot
        applied = result.appliedFields
        skippedLocked = result.skippedLockedFields
        return result.store
      })
      if (applied.length > 0 && snapshot) {
        setUndoSnapshot(snapshot)
        setStatusMessage(
          `Applied ${applied.length} ${applied.length === 1 ? 'enrichment' : 'enrichments'} to ${targetContact.name}.` +
            (skippedLocked.length > 0
              ? ` Skipped ${skippedLocked.length} locked field(s).`
              : ''),
        )
      } else {
        setStatusMessage('No unlocked changes were applied.')
      }
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : 'Could not apply enrichment.')
    } finally {
      setBusy(false)
    }
  }

  const handleUndo = async (): Promise<void> => {
    if (!undoSnapshot) return
    setBusy(true)
    try {
      const snap = undoSnapshot
      await update(current => undoSignatureEnrichment(current, snap).store)
      setUndoSnapshot(null)
      setStatusMessage(
        `Undid enrichment on ${snap.previousContact.name} — restored original fields.`,
      )
    } catch (error) {
      setStatusMessage(error instanceof Error ? error.message : 'Could not undo enrichment.')
    } finally {
      setBusy(false)
    }
  }

  const selectedCount = useMemo(() => {
    if (!diff) return 0
    return diff.fields.filter(
      f => selectedFields.has(f.field) && !f.isLocked && (f.status === 'new' || f.status === 'update'),
    ).length
  }, [diff, selectedFields])

  return (
    <Scrim
      role="presentation"
      onClick={event => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <Modal
        role="dialog"
        aria-modal="true"
        aria-label="Local Email Signature Enrichment"
      >
        <ModalHeader>
          <div>
            <Kicker>100% Local Parser · lockedFields Protected</Kicker>
            <Title>Signature Enrich</Title>
          </div>
          <QuietBtn type="button" onClick={onClose}>
            Close
          </QuietBtn>
        </ModalHeader>

        <BodyGrid>
          <InputPane>
            <SectionHead>
              <LabelText htmlFor="pp-sig-textarea">Email signature text</LabelText>
              {rawText ? (
                <InlineLink
                  type="button"
                  onClick={() => {
                    setRawText('')
                    setStatusMessage(null)
                  }}
                >
                  Clear
                </InlineLink>
              ) : null}
            </SectionHead>

            <PresetRow aria-label="Sample email signatures">
              <PresetCaption>Samples:</PresetCaption>
              {SIGNATURE_SAMPLES.map(sample => (
                <PresetBtn
                  key={sample.id}
                  type="button"
                  title={sample.description}
                  onClick={() => {
                    setRawText(sample.text)
                    setStatusMessage(null)
                  }}
                >
                  {sample.label}
                </PresetBtn>
              ))}
            </PresetRow>

            <SignatureTextarea
              id="pp-sig-textarea"
              rows={9}
              placeholder={
                'Paste an email signature block here…\n\nBest,\nDr. Maya Lin\nVP of Editorial Operations, Meridian Press\n+1 (415) 555-0192 | maya.lin@meridianpress.org\nhttps://meridianpress.org | LinkedIn: linkedin.com/in/mayalin\nSan Francisco, CA'
              }
              value={rawText}
              onChange={event => {
                setRawText(event.currentTarget.value)
                setStatusMessage(null)
              }}
            />

            <TargetRow>
              <LabelText htmlFor="pp-sig-contact">Target contact</LabelText>
              <ContactSelect
                id="pp-sig-contact"
                value={manualContactId}
                onChange={event => setManualContactId(event.currentTarget.value)}
              >
                <option value="">
                  {autoMatch
                    ? `Auto-matched (${autoMatch.matchReason}): ${autoMatch.contact.name}`
                    : store.contacts.length > 0
                      ? 'Choose a target contact…'
                      : 'No contacts in directory'}
                </option>
                {store.contacts.map(contact => (
                  <option key={contact.id} value={contact.id}>
                    {contact.name} ({contact.emails[0] ?? contact.id})
                  </option>
                ))}
              </ContactSelect>
              {!manualContactId && autoMatch ? (
                <MatchNote>
                  Matched automatically by {autoMatch.matchReason}.
                </MatchNote>
              ) : null}
            </TargetRow>

            <PrivacyCaption>
              Deterministic extraction runs entirely in PurePeople—nothing is uploaded to third-party brokers.
            </PrivacyCaption>
          </InputPane>

          <PreviewPane>
            <SectionHead>
              <LabelText as="span">
                Field-by-field diff preview
                {targetContact ? ` · ${targetContact.name}` : ''}
              </LabelText>
              {diff && diff.lockedCount > 0 ? (
                <LockedSummaryBadge
                  type="button"
                  title="Locked fields are never overwritten. Press to review and unlock."
                  onClick={revealFirstLocked}
                >
                  {diff.lockedCount} locked {diff.lockedCount === 1 ? 'field' : 'fields'} protected
                </LockedSummaryBadge>
              ) : null}
            </SectionHead>

            {!rawText.trim() ? (
              <EmptyPreview>
                Paste a signature on the left or click a sample preset to inspect extracted fields and check `lockedFields` protection before applying.
              </EmptyPreview>
            ) : !targetContact ? (
              <EmptyPreview>
                {store.contacts.length === 0
                  ? 'Add a contact in PurePeople first to preview a diff and apply enrichments.'
                  : 'No existing contact matched this signature automatically. Choose a target contact on the left to preview a field-by-field diff.'}
              </EmptyPreview>
            ) : !diff || diff.fields.length === 0 ? (
              <EmptyPreview>
                No structured fields (name, title, org, phone, email, links, or location) were detected in this text.
              </EmptyPreview>
            ) : (
              <DiffList ref={diffListRef} role="list" aria-label="Extracted signature diff">
                {diff.fields.map(item => {
                  const selectable = !item.isLocked && (item.status === 'new' || item.status === 'update')
                  const checked = selectable && selectedFields.has(item.field)
                  return (
                    <DiffRow key={item.field} role="listitem" $status={item.status}>
                      <DiffCheckCol>
                        <input
                          type="checkbox"
                          aria-label={`Apply ${item.label}`}
                          disabled={!selectable || busy}
                          checked={checked}
                          onChange={() => toggleField(item.field)}
                        />
                      </DiffCheckCol>
                      <DiffContent>
                        <DiffTopLine>
                          <DiffFieldName>{item.label}</DiffFieldName>
                          <StatusPill $status={item.status}>
                            {item.status === 'locked'
                              ? 'Locked'
                              : item.status === 'new'
                                ? 'New'
                                : item.status === 'update'
                                  ? 'Update'
                                  : 'Matches'}
                          </StatusPill>
                          {item.status === 'locked' ? (
                            <UnlockBtn
                              type="button"
                              data-unlock-field={item.field}
                              aria-label={`Unlock ${item.label} so it can be updated`}
                              disabled={busy}
                              onClick={() => void handleUnlockField(item.field, item.label)}
                            >
                              Unlock field
                            </UnlockBtn>
                          ) : null}
                        </DiffTopLine>
                        <DiffValues>
                          <DiffCell>
                            <DiffMeta>Current</DiffMeta>
                            <DiffVal $muted={item.currentDisplay === '—'}>
                              {item.currentDisplay}
                            </DiffVal>
                          </DiffCell>
                          <DiffArrow aria-hidden="true">→</DiffArrow>
                          <DiffCell>
                            <DiffMeta>Proposed</DiffMeta>
                            <DiffVal $strong={selectable}>
                              {item.proposedDisplay}
                            </DiffVal>
                          </DiffCell>
                        </DiffValues>
                        <DiffReason $locked={item.status === 'locked'}>
                          {item.reason}
                        </DiffReason>
                      </DiffContent>
                    </DiffRow>
                  )
                })}
              </DiffList>
            )}
          </PreviewPane>
        </BodyGrid>

        {statusMessage || undoSnapshot ? (
          <StatusBar role="status">
            <span>{statusMessage}</span>
            <StatusActions>
              {undoSnapshot ? (
                <UndoBtn type="button" disabled={busy} onClick={() => void handleUndo()}>
                  Undo Enrichment
                </UndoBtn>
              ) : null}
              {targetContact && onOpenPerson ? (
                <InlineLink
                  type="button"
                  onClick={() => {
                    onOpenPerson(targetContact.id)
                    onClose()
                  }}
                >
                  Open {targetContact.name}
                </InlineLink>
              ) : null}
            </StatusActions>
          </StatusBar>
        ) : null}

        <ModalFooter>
          <FooterHint>
            {diff
              ? `${selectedCount} of ${diff.applicableCount} unlocked ${diff.applicableCount === 1 ? 'change' : 'changes'} selected`
              : 'Select a signature to preview changes'}
          </FooterHint>
          <FooterActions>
            <QuietBtn type="button" onClick={onClose}>
              Cancel
            </QuietBtn>
            <PrimaryBtn
              type="button"
              disabled={busy || selectedCount === 0}
              onClick={() => void handleApply()}
            >
              Apply {selectedCount > 0 ? `${selectedCount} Selected` : 'Selected'} Enrichments
            </PrimaryBtn>
          </FooterActions>
        </ModalFooter>
      </Modal>
    </Scrim>
  )
}

const Scrim = styled.div`
  position: fixed;
  inset: 0;
  z-index: 70;
  background: var(--pp-scrim);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
  box-sizing: border-box;
  overflow: hidden;
  overscroll-behavior: contain;

  @media (max-width: 768px) {
    padding: 8px;
  }

  @media (max-width: 640px) {
    padding: 0;
    align-items: flex-end;
  }
`

const Modal = styled.div`
  width: min(960px, 100%);
  max-width: 100%;
  max-height: min(90vh, 820px);
  max-height: min(90dvh, 820px);
  overflow-x: hidden;
  overflow-y: auto;
  /* The scrollbar lane is kept, so the diff never reflows sideways when it grows long enough to scroll. */
  scrollbar-gutter: stable;
  background: var(--n-sheet);
  color: var(--pp-ink);
  border: 1px solid var(--n-strong);
  border-top: 3px solid var(--p-text);
  border-radius: 0;
  /* No bottom padding: the sticky footer carries its own, so it sits flush on the sheet's bottom edge. */
  padding: 20px 24px 0;
  display: flex;
  flex-direction: column;
  gap: 16px;
  box-sizing: border-box;
  box-shadow: 0 18px 44px var(--pp-shadow-deep);
  font-family: ${SANS};

  /* Controls take the sheet's face (PureSans) unless they name their own; :where keeps this at zero weight. */
  :where(button, input, select, textarea) {
    font-family: inherit;
  }

  @media (max-width: 768px) {
    padding: 14px 14px 0;
    gap: 12px;
  }

  @media (max-width: 640px) {
    width: 100%;
    max-height: 94vh;
    max-height: 94dvh;
    border-left: 0;
    border-right: 0;
    border-bottom: 0;
  }
`

const ModalHeader = styled.div`
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  min-width: 0;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--n-fence);

  > div {
    min-width: 0;
  }
`

const Kicker = styled.div`
  font-family: ${SANS};
  font-size: var(--pure-chrome-label-size, 10.5px);
  font-weight: 600;
  letter-spacing: var(--pure-chrome-label-tracking, 0.05em);
  text-transform: uppercase;
  color: var(--pp-muted);
`

const Title = styled.h2`
  margin: 2px 0 0;
  font-family: ${SERIF};
  font-size: 24px;
  font-weight: 500;
  line-height: 1.2;
  color: var(--pp-ink-deep);

  @media (max-width: 640px) {
    font-size: 21px;
  }
`

const BodyGrid = styled.div`
  display: grid;
  min-width: 0;
  grid-template-columns: minmax(280px, 0.95fr) minmax(320px, 1.15fr);
  gap: 20px;
  align-items: start;

  @media (max-width: 820px) {
    grid-template-columns: 1fr;
    gap: 14px;
  }
`

const InputPane = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
`

const PreviewPane = styled.div`
  display: flex;
  flex-direction: column;
  gap: 10px;
  min-width: 0;
`

const SectionHead = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  flex-wrap: wrap;
`

const LabelText = styled.label`
  min-width: 0;
  font-family: ${SANS};
  font-size: 12px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pp-text-soft);
  overflow-wrap: anywhere;
`

const InlineLink = styled.button`
  border: 0;
  padding: 0;
  background: transparent;
  font: inherit;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--pp-plum);
  cursor: pointer;
  overflow-wrap: anywhere;
  text-align: left;

  &:hover {
    color: var(--pp-plum-deep);
    text-decoration: underline;
    text-underline-offset: 2px;
  }
  ${FOCUS_RING}

  @media (pointer: coarse), (max-width: 768px) {
    /* A link stays a line of text; it is not grown into a 44px slab. */
    min-height: 0 !important;
  }
`

const PresetRow = styled.div`
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
`

const PresetCaption = styled.span`
  font-family: ${SANS};
  font-size: 12px;
  font-weight: 600;
  color: var(--pp-text-soft);
`

const PresetBtn = styled.button`
  ${quiet}
  height: 24px;
  max-width: 100%;
  padding: 0 8px;
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  ${FOCUS_RING}
`

const SignatureTextarea = styled.textarea`
  width: 100%;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border: 1px solid var(--n-line);
  border-radius: 0;
  background: var(--n-panel);
  color: var(--pp-ink);
  font-family: ${SANS};
  font-size: 13px;
  line-height: 1.5;
  resize: vertical;

  &::placeholder {
    color: var(--pp-muted);
  }

  &:focus,
  &:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: -1px;
    background: var(--n-sheet);
  }
`

const TargetRow = styled.div`
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
`

const ContactSelect = styled.select`
  width: 100%;
  min-width: 0;
  max-width: 100%;
  box-sizing: border-box;
  height: 32px;
  padding: 0 8px;
  border: 1px solid var(--n-line);
  border-radius: 0;
  background: var(--n-sheet);
  color: var(--pp-ink);
  font-family: ${SANS};
  font-size: 13px;
  text-overflow: ellipsis;
  cursor: pointer;
  ${FOCUS_RING}
`

const MatchNote = styled.div`
  font-family: ${SANS};
  font-size: 12px;
  color: var(--p-done-text);
  font-weight: 600;
  overflow-wrap: anywhere;
`

const PrivacyCaption = styled.div`
  font-family: ${SANS};
  font-size: 12px;
  line-height: 1.45;
  color: var(--pp-text-soft);
`

/** The locked summary keeps its label look but is pressable: it takes you to the first locked field. */
const LockedSummaryBadge = styled.button`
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

const EmptyPreview = styled.div`
  padding: 20px 16px;
  border: 1px solid var(--n-fence);
  border-radius: 0;
  background: var(--n-panel);
  font-family: ${SANS};
  font-size: 13.5px;
  line-height: 1.5;
  color: var(--pp-text-soft);
  overflow-wrap: anywhere;
`

const DiffList = styled.div`
  display: flex;
  flex-direction: column;
  min-width: 0;
  border-top: 1px solid var(--n-line);
`

const DiffRow = styled.div<{ $status: 'new' | 'update' | 'unchanged' | 'locked' }>`
  display: flex;
  align-items: flex-start;
  gap: 10px;
  min-width: 0;
  padding: 10px 10px 10px 9px;
  border-radius: 0;
  border-bottom: 1px solid var(--n-fence);
  border-left: 3px solid
    ${({ $status }) =>
      $status === 'locked'
        ? 'var(--b-amber)'
        : $status === 'new'
          ? 'var(--p-done-text)'
          : $status === 'update'
            ? 'var(--p-working-text)'
            : 'transparent'};
  background: ${({ $status }) =>
    $status === 'locked' ? 'var(--n-panel)' : 'var(--n-sheet)'};
`

const DiffCheckCol = styled.div`
  padding-top: 1px;
  flex: none;

  input[type='checkbox'] {
    width: 16px;
    height: 16px;
    margin: 0;
    border-radius: 0;
    cursor: pointer;
  }
  input[type='checkbox']:disabled {
    cursor: not-allowed;
  }
  input[type='checkbox']:focus-visible {
    outline: 2px solid var(--p-text);
    outline-offset: 1px;
  }
`

const DiffContent = styled.div`
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 5px;
`

const DiffTopLine = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
`

const DiffFieldName = styled.span`
  font-family: ${SANS};
  font-size: 13px;
  font-weight: 600;
  color: var(--pp-ink-deep);
`

const StatusPill = styled.span<{ $status: 'new' | 'update' | 'unchanged' | 'locked' }>`
  ${({ $status }) =>
    $status === 'locked'
      ? statusLabel('needs-you')
      : $status === 'new'
        ? statusLabel('done')
        : $status === 'update'
          ? statusLabel('working')
          : statusLabel('idle')}
`

/** Unlocking is a deliberate act: an amber-edged button beside the Locked label, so the way out is obvious. */
const UnlockBtn = styled.button`
  ${quiet}
  height: 22px;
  margin-left: auto;
  padding: 0 8px;
  font-size: 11.5px;
  border-color: var(--b-amber);
  border-bottom-color: var(--b-amber);
  ${FOCUS_RING}
`

const DiffValues = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr);
  gap: 8px;
  align-items: start;
  min-width: 0;

  /* A phone: Current over Proposed, so neither is squeezed into a sliver. */
  @media (max-width: 480px) {
    grid-template-columns: minmax(0, 1fr);
    gap: 4px;
  }
`

const DiffCell = styled.div`
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
`

const DiffMeta = styled.span`
  font-family: ${SANS};
  font-size: 10.5px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--pp-text-soft);
`

const DiffVal = styled.span<{ $muted?: boolean; $strong?: boolean }>`
  font-family: ${SANS};
  font-size: 13px;
  line-height: 1.4;
  overflow-wrap: anywhere;
  color: ${({ $muted }) => ($muted ? 'var(--pp-faint)' : 'var(--pp-ink)')};
  font-weight: ${({ $strong }) => ($strong ? 600 : 400)};
`

const DiffArrow = styled.span`
  padding-top: 14px;
  font-family: ${SANS};
  font-size: 13px;
  color: var(--pp-muted);

  @media (max-width: 480px) {
    display: none;
  }
`

const DiffReason = styled.div<{ $locked: boolean }>`
  font-family: ${SANS};
  font-size: 12px;
  overflow-wrap: anywhere;
  color: ${({ $locked }) => ($locked ? 'var(--p-needs-you-text)' : 'var(--pp-muted)')};
  font-weight: ${({ $locked }) => ($locked ? 600 : 400)};
`

const StatusBar = styled.div`
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
  min-width: 0;
  padding: 9px 12px;
  border: 1px solid var(--n-line);
  border-left: 3px solid var(--p-done-text);
  border-radius: 0;
  background: var(--n-panel);
  font-family: ${SANS};
  font-size: 13px;
  color: var(--pp-ink);

  > span {
    min-width: 0;
    overflow-wrap: anywhere;
  }
`

const StatusActions = styled.div`
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  min-width: 0;
`

const UndoBtn = styled.button`
  ${quiet}
  height: 26px;
  padding: 0 10px;
  font-size: 12px;
  ${FOCUS_RING}
`

const ModalFooter = styled.div`
  /* The footer stays pinned to the bottom of the sheet, so Apply never scrolls out of reach on a long diff. */
  position: sticky;
  bottom: 0;
  z-index: 1;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px 12px;
  flex-wrap: wrap;
  min-width: 0;
  margin: 0 -24px;
  padding: 10px 24px 18px;
  border-top: 1px solid var(--n-fence);
  background: var(--n-sheet);

  @media (max-width: 768px) {
    margin: 0 -14px;
    padding: 10px 14px 14px;
  }

  @media (max-width: 640px) {
    padding-bottom: calc(14px + env(safe-area-inset-bottom, 0px));
  }
`

const FooterHint = styled.span`
  min-width: 0;
  font-family: ${SANS};
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
  color: var(--pp-text-soft);
`

const FooterActions = styled.div`
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;

  @media (max-width: 640px) {
    flex: 1 1 100%;

    > button {
      flex: 1 1 auto;
      min-width: 0;
    }
  }
`

const QuietBtn = styled.button`
  ${quiet}
  ${FOCUS_RING}
`

const PrimaryBtn = styled.button`
  ${quiet}
  ${primaryLook}
  ${FOCUS_RING}

  @media (max-width: 640px) {
    flex-grow: 2 !important;
    white-space: normal;
    text-align: center;
  }
`
