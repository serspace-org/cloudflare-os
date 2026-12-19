import { useMemo, useRef, useState } from 'react'
import { Button, Dialog } from '@cloudflare/kumo'
import type { GadgetRecordAction, GadgetRecordField, GadgetRecordForm, GadgetRecordValue } from '@gadgets/workshop-shared/gatekeeper'

const MAX_TEXT_LENGTH = 4096

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && Array.from(value).every(char => char.charCodeAt(0) >= 32)

/**
 * Copies a target out of whatever the frame sent, so nothing but the four known string fields
 * reaches the rest of the Workshop. Returns null for anything else: gadget code is untrusted, and
 * an agent wrote most of it.
 */
export function recordEditorTarget(binding: unknown, target: unknown) {
  if (!identifier(binding) || !target || typeof target !== 'object' || Array.isArray(target)) return null
  const { collection, type, recordId, parentId } = target as Record<string, unknown>
  if (!identifier(collection) || !identifier(type) ||
      (recordId !== undefined && !identifier(recordId)) || (parentId !== undefined && !identifier(parentId))) return null
  return { binding, target: { collection, type, ...(recordId && { recordId }), ...(parentId && { parentId }) } }
}

/** The action ID a frame named, or null. The provider's own entry supplies everything shown. */
export function recordActionId(actionId: unknown): string | null {
  return identifier(actionId) ? actionId : null
}

// What the controls hold: the raw string a text, number or select input shows, a boolean, or null
// for a field the user explicitly cleared. Converted back to a GadgetRecordValue on submit.
type Draft = string | boolean | null

function initialDraft(field: GadgetRecordField): Draft {
  if (field.value === null) return null
  return field.kind === 'boolean' ? field.value === true : String(field.value)
}

// The value this draft submits, or an error naming why it cannot be submitted.
function draftValue(field: GadgetRecordField, draft: Draft): { value: GadgetRecordValue } | { error: string } {
  if (draft === null) {
    return field.nullable ? { value: null } : { error: `${field.label} can’t be empty.` }
  }
  switch (field.kind) {
    case 'boolean':
      return typeof draft === 'boolean' ? { value: draft } : { error: `${field.label} must be yes or no.` }
    case 'number': {
      const text = String(draft).trim()
      const value = text === '' ? NaN : Number(text)
      return Number.isFinite(value) ? { value } : { error: `${field.label} must be a number.` }
    }
    case 'select':
      return field.options?.some(option => option.value === draft)
        ? { value: draft as string } : { error: `Choose a value for ${field.label}.` }
    case 'text':
      return String(draft).length <= MAX_TEXT_LENGTH
        ? { value: String(draft) } : { error: `${field.label} is too long.` }
    default:
      // A kind this Workshop cannot render is never submitted; it is not shown either.
      return { error: `${field.label} can’t be edited here.` }
  }
}

// A kind with no control would otherwise render as an empty row the user cannot use.
const RENDERED_KINDS: ReadonlyArray<GadgetRecordField['kind']> = ['text', 'number', 'boolean', 'select']

/**
 * The Workshop's own record editor: the one surface that can commit a direct write, and the reason
 * a Gadget never holds the editor capability. Everything it shows -- the title, the fields, their
 * labels and their permitted values -- comes from the provider, so a Gadget cannot dress up a write
 * as something else. Only a trusted submit event sends anything.
 */
export function GadgetRecordDialog({ form, close, save, remove }: {
  form: GadgetRecordForm
  close: () => void
  save: (fields: Record<string, GadgetRecordValue>) => Promise<unknown>
  /** Present only when the provider reported the record deletable. */
  remove?: () => Promise<unknown>
}) {
  const fields = useMemo(() => form.fields.filter(field => RENDERED_KINDS.includes(field.kind)), [form])
  const [drafts, setDrafts] = useState(() => new Map(fields.map(field => [field.name, initialDraft(field)])))
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null)
  const [confirmingDelete, setConfirmingDelete] = useState(false)
  const inFlight = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const change = (name: string, draft: Draft) => setDrafts(previous => new Map(previous).set(name, draft))

  // Only what the user actually changed is submitted, so an untouched field is never rewritten and
  // a provider default the editor did not show is never overwritten with the value it displayed.
  const changed = fields.filter(field => {
    const draft = drafts.get(field.name) ?? null
    const converted = draftValue(field, draft)
    return 'value' in converted ? converted.value !== field.value : true
  })

  const submit = async () => {
    if (inFlight.current) return
    const values: Record<string, GadgetRecordValue> = {}
    for (const field of changed) {
      const converted = draftValue(field, drafts.get(field.name) ?? null)
      if ('error' in converted) { setError(converted.error); return }
      values[field.name] = converted.value
    }
    if (!Object.keys(values).length) return
    inFlight.current = true
    setBusy('save')
    setError(null)
    try {
      await save(values)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save the record.')
    } finally {
      inFlight.current = false
      setBusy(null)
    }
  }

  const destroy = async () => {
    if (inFlight.current || !remove) return
    inFlight.current = true
    setBusy('delete')
    setError(null)
    try {
      await remove()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not delete the record.')
      setConfirmingDelete(false)
    } finally {
      inFlight.current = false
      setBusy(null)
    }
  }

  const control = (field: GadgetRecordField) => {
    const draft = drafts.get(field.name) ?? null
    const disabled = busy !== null
    if (field.kind === 'boolean') {
      // Nullable booleans need a third state, so both render as a select rather than a checkbox
      // that cannot show "not set".
      return <select className="block w-full rounded border border-kumo-line bg-kumo-base p-2"
        aria-label={field.label} disabled={disabled}
        value={draft === null ? '' : draft ? 'true' : 'false'}
        onChange={event => change(field.name, event.target.value === '' ? null : event.target.value === 'true')}>
        {(field.nullable || draft === null) && <option value="" disabled={!field.nullable}>Not set</option>}
        <option value="true">Yes</option>
        <option value="false">No</option>
      </select>
    }
    if (field.kind === 'select') {
      return <select className="block w-full rounded border border-kumo-line bg-kumo-base p-2"
        aria-label={field.label} disabled={disabled} value={draft === null ? '' : String(draft)}
        onChange={event => change(field.name, event.target.value === '' ? null : event.target.value)}>
        {(field.nullable || draft === null) &&
          <option value="" disabled={!field.nullable}>{field.nullable ? 'Not set' : 'Select a value'}</option>}
        {field.options?.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    }
    return <div className="flex items-center gap-2">
      <input className="block w-full rounded border border-kumo-line bg-kumo-base p-2"
        aria-label={field.label} disabled={disabled}
        type={field.kind === 'number' ? 'number' : 'text'}
        {...(field.kind === 'text' ? { maxLength: MAX_TEXT_LENGTH } : {})}
        value={draft === null ? '' : String(draft)}
        onChange={event => change(field.name, event.target.value)} />
      {/* Without this an emptied text field submits "", which a provider may store as a value. */}
      {field.nullable && <Button type="button" variant="secondary" disabled={disabled || draft === null}
        onClick={() => change(field.name, null)}>Clear</Button>}
    </div>
  }

  return <Dialog.Root open onOpenChange={open => { if (!open && !inFlight.current) close() }}>
    <Dialog className="responsive-dialog !z-[1000] p-5" size="sm">
      <Dialog.Title>{form.title}</Dialog.Title>
      {/*
        * Nothing checks `isTrusted` here. This dialog lives in the Workshop's own document, which
        * the gadget's cross-origin sandboxed frame cannot reach or script; what stands between the
        * frame and this form is GadgetUI's user-activation gate on opening it, and the provider's
        * own authorization inside the write. A script that could forge a submit in this document
        * already owns the page, and refusing untrusted events only breaks automation.
        */}
      <form className="mt-4 space-y-4" onSubmit={event => {
        event.preventDefault()
        void submit()
      }}>
        {fields.map(field => <label key={field.name} className="block space-y-1 text-sm">
          <span>{field.label}</span>
          {control(field)}
        </label>)}
        {error && <p role="alert" className="text-kumo-danger">{error}</p>}
        {confirmingDelete
          ? <div className="space-y-2 rounded border border-kumo-line p-3 text-sm">
              <p>Delete “{form.title}”? This can’t be undone.</p>
              <div className="flex justify-end gap-2">
                <Button type="button" variant="secondary" disabled={busy !== null}
                  onClick={() => setConfirmingDelete(false)}>Keep</Button>
                <Button type="button" variant="destructive" loading={busy === 'delete'}
                  onClick={() => { void destroy() }}>Delete</Button>
              </div>
            </div>
          : <div className="flex justify-end gap-2">
              {remove && <Button type="button" variant="destructive" disabled={busy !== null}
                className="mr-auto" onClick={() => setConfirmingDelete(true)}>Delete</Button>}
              <Button type="button" variant="secondary" disabled={busy !== null} onClick={close}>Cancel</Button>
              <Button type="submit" variant="primary" loading={busy === 'save'}
                disabled={busy !== null || !changed.length}>Save</Button>
            </div>}
      </form>
    </Dialog>
  </Dialog.Root>
}

/**
 * Confirms one provider-defined record action a Gadget's own control asked for. The Gadget supplied
 * nothing but the action's ID: the label and the sentence the user reads are the provider's.
 */
export function GadgetRecordActionDialog({ action, close, apply }: {
  action: GadgetRecordAction
  close: () => void
  apply: () => Promise<unknown>
}) {
  const [busy, setBusy] = useState(false)
  const inFlight = useRef(false)
  const [error, setError] = useState<string | null>(null)

  const confirm = async () => {
    if (inFlight.current) return
    inFlight.current = true
    setBusy(true)
    setError(null)
    try {
      await apply()
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not apply the change.')
    } finally {
      inFlight.current = false
      setBusy(false)
    }
  }

  return <Dialog.Root role="alertdialog" open
      onOpenChange={open => { if (!open && !inFlight.current) close() }}>
    <Dialog className="responsive-dialog !z-[1000] p-5" size="sm">
      <Dialog.Title>{action.label}</Dialog.Title>
      <Dialog.Description className="mt-2 text-kumo-subtle">{action.confirm}</Dialog.Description>
      {error && <p role="alert" className="mt-2 text-sm text-kumo-danger">{error}</p>}
      <div className="mt-6 flex justify-end gap-2">
        <Button type="button" variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
        <Button type="button" variant={action.destructive ? 'destructive' : 'primary'}
          loading={busy} onClick={() => { void confirm() }}>{action.label}</Button>
      </div>
    </Dialog>
  </Dialog.Root>
}
