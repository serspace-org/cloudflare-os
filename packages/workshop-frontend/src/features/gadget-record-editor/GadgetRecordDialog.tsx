import { useRef, useState } from 'react'
import { Button, Dialog } from '@cloudflare/kumo'
import type { GadgetRecordForm } from '@gadgets/workshop-shared/gatekeeper'

const identifier = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= 256 && Array.from(value).every(char => char.charCodeAt(0) >= 32)

export function recordEditorTarget(binding: unknown, target: unknown) {
  if (!identifier(binding) || !target || typeof target !== 'object' || Array.isArray(target)) return null
  const { collection, type, recordId, parentId } = target as Record<string, unknown>
  if (!identifier(collection) || !identifier(type) ||
      (recordId !== undefined && !identifier(recordId)) || (parentId !== undefined && !identifier(parentId))) return null
  return { binding, target: { collection, type, ...(recordId && { recordId }), ...(parentId && { parentId }) } }
}

export function GadgetRecordDialog({ form, close, save }: {
  form: GadgetRecordForm
  close: () => void
  save: (fields: Record<string, string | null>) => Promise<unknown>
}) {
  const [values, setValues] = useState(() => new Map(form.fields.map(field => [field.name, field.value])))
  const [saving, setSaving] = useState(false)
  const inFlight = useRef(false)
  const [error, setError] = useState<string | null>(null)
  const change = (name: string, value: string) => setValues(previous => new Map(previous).set(name, value))
  return <Dialog.Root open onOpenChange={open => { if (!open && !inFlight.current) close() }}>
    <Dialog className="responsive-dialog !z-[1000] p-5" size="sm">
      <Dialog.Title>{form.title}</Dialog.Title>
      <form className="mt-4 space-y-4" onSubmit={async event => {
        event.preventDefault()
        if (!event.nativeEvent.isTrusted || inFlight.current) return
        inFlight.current = true
        setSaving(true)
        setError(null)
        try {
          await save(Object.fromEntries([...values].filter(([key, value]) =>
            form.fields.some(field => field.name === key && field.value !== value))))
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : 'Could not save the record.')
        } finally {
          inFlight.current = false
          setSaving(false)
        }
      }}>
        {form.fields.map(field => <label key={field.name} className="block space-y-1 text-sm">
          <span>{field.label}</span>
          {field.options ? <select className="block w-full rounded border border-kumo-line bg-kumo-base p-2"
            disabled={saving} value={values.get(field.name) ?? ''} onChange={event => change(field.name, event.target.value)}>
            {field.value === null && <option value="" disabled>Select a value</option>}
            {field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select> : <input className="block w-full rounded border border-kumo-line bg-kumo-base p-2"
            disabled={saving} value={values.get(field.name) ?? ''} onChange={event => change(field.name, event.target.value)} />}
        </label>)}
        {error && <p role="alert" className="text-kumo-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <Button type="button" disabled={saving} onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={saving || !values.size}>{saving ? 'Save in progress…' : 'Save'}</Button>
        </div>
      </form>
    </Dialog>
  </Dialog.Root>
}
