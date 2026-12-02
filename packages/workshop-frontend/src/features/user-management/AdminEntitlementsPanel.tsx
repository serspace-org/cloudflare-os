import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import type { AdminApi, AdminUserEntitlementView, AdminUserPage } from '@gadgets/workshop-shared/api'

export function AdminEntitlementsPanel({ admin }: { admin: RpcStub<AdminApi> }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<AdminUserPage>({ users: [] })
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function search(cursor?: string) {
    setBusy(true); setError('')
    try {
      const next = await admin.listUsers({ query, cursor, limit: 25 })
      setPage(previous => cursor ? { ...next, users: [...previous.users, ...next.users] } : next)
    } catch { setError('Could not load users. Try again.') }
    finally { setBusy(false) }
  }
  return <section className="bg-kumo-elevated border border-kumo-line rounded-xl p-6 space-y-4">
    <h2 className="text-lg font-semibold">Per-user model access</h2>
    <p className="text-sm text-kumo-subtle">Search existing accounts to assign a model allowlist and daily call limit. This does not grant Cloudflare Access admission.</p>
    <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void search() }}>
      <input aria-label="Find user" className="border rounded p-2 bg-transparent" value={query} maxLength={1000}
        disabled={busy} onChange={event => setQuery(event.target.value)} placeholder="Email or name" />
      <button className="border rounded px-3" disabled={busy}>Search users</button>
    </form>
    {error && <p role="alert">{error}</p>}
    <ul className="space-y-2">{page.users.map(user => <li key={user.id}>
      <button className="underline text-left break-all" onClick={() => setSelected(user.id)}>
        {user.name} — {user.id}{user.isAdmin ? ' (admin)' : ''}
      </button>
    </li>)}</ul>
    {page.nextCursor && <button disabled={busy} onClick={() => void search(page.nextCursor)}>Load more users</button>}
    {selected && <PolicyEditor key={selected} admin={admin} userId={selected} />}
  </section>
}

function PolicyEditor({ admin, userId }: { admin: RpcStub<AdminApi>; userId: string }) {
  const [view, setView] = useState<AdminUserEntitlementView | null>(null)
  const [ids, setIds] = useState<string[]>([])
  const [limit, setLimit] = useState('0')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [restore, setRestore] = useState(false)
  useEffect(() => {
    let cancelled = false
    admin.getUserModelEntitlement(userId).then(result => {
      if (cancelled) return
      setView(result); setIds(result.policy?.allowedModelIds ?? [])
      setLimit(String(result.policy?.dailyCallLimit ?? 0))
    }, () => { if (!cancelled) setMessage('Could not load this policy. Select the user again to retry.') })
    return () => { cancelled = true }
  }, [admin, userId])
  async function save(clear = false) {
    const dailyCallLimit = Number(limit)
    if (!clear && (limit.trim() === '' || !Number.isSafeInteger(dailyCallLimit) || dailyCallLimit < 0 || dailyCallLimit > 1_000_000)) {
      setMessage('Enter a whole-number limit between 0 and 1,000,000.'); return
    }
    setBusy(true); setMessage('')
    try {
      const policy = clear ? null : { allowedModelIds: ids, dailyCallLimit }
      await admin.setUserModelEntitlement(userId, policy)
      // Re-read the policy and its usage: the save may have been beaten by the user's own
      // calls, and the server's stored policy is what the next editor should show.
      const fresh = await admin.getUserModelEntitlement(userId)
      setView(fresh)
      setIds(fresh.policy?.allowedModelIds ?? [])
      setLimit(String(fresh.policy?.dailyCallLimit ?? 0))
      setRestore(false); setMessage('Policy saved.')
    } catch { setMessage('Policy was not saved. Check model availability and your admin access, then retry.') }
    finally { setBusy(false) }
  }
  const missing = ids.filter(id => !view?.models.some(model => model.id === id))
  return <div className="border-t border-kumo-line pt-4 space-y-3">
    <h3 className="font-semibold break-all">{userId}</h3>
    <p role="status">{message}</p>
    {!view ? <p>Loading policy…</p> : <>
      <p className="text-sm">{view.policy === null ? 'Legacy deployment defaults: no per-user policy assigned.' : 'An explicit per-user policy is assigned.'}</p>
      {view.policy !== null && (
        <p className="text-sm text-kumo-subtle">
          {view.usage.used} of {view.usage.limit} calls used today; resets at {new Date(view.usage.resetAt).toLocaleString()}.
          Each agent turn or model request counts as one call.
        </p>
      )}
      <fieldset disabled={busy} className="space-y-2">
        <legend>Allowed models (none selected denies all models)</legend>
        {[...view.models.map(model => ({ id: model.id, label: model.name })), ...missing.map(id => ({ id, label: `${id} (unavailable — remove before saving)` }))].map(model =>
          <label key={model.id} className="flex gap-2 items-start">
            <input type="checkbox" checked={ids.includes(model.id)} onChange={event => setIds(previous =>
              event.target.checked ? [...previous, model.id] : previous.filter(id => id !== model.id))} />
            <span className="break-all">{model.label}</span>
          </label>)}
        <label className="block">Daily call cap (UTC)
          <input aria-label="Daily call cap" type="number" min="0" max="1000000" step="1" value={limit}
            className="block border rounded p-2 bg-transparent" onChange={event => setLimit(event.target.value)} />
        </label>
        <p className="text-sm text-kumo-subtle">Saving assigns the allowlist and daily cap immediately; the cap is enforced server-side and resets at UTC midnight.</p>
        <button className="border rounded px-3 py-2" onClick={() => void save()}>Save policy</button>
      </fieldset>
      <button disabled={busy} className="underline" onClick={() => setRestore(!restore)}>Restore legacy defaults…</button>
      {restore && <div role="group" aria-label="Confirm restore">
        <p>Removing the per-user policy leaves the account unrestricted — the state of accounts created before per-user limits. It is not a deny-all policy, and it grants full model access to accounts that were created without one.</p>
        <button disabled={busy} className="border rounded p-2" onClick={() => void save(true)}>Confirm restore</button>
      </div>}
    </>}
  </div>
}
