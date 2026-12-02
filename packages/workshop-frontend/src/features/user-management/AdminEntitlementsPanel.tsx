import { useEffect, useState } from 'react'
import type { RpcStub } from 'capnweb'
import { Button, Input, Loader } from '@cloudflare/kumo'
import { UserGear } from '@phosphor-icons/react'
import type {
  AdminApi, AdminSettingsView, AdminUserEntitlementView, AdminUserPage,
} from '@gadgets/workshop-shared/api'
import { logRpcFailure } from '../../rpcErrors'

/** The deployment's own model catalog, as the Access tab already holds it. */
type GatewayModels = AdminSettingsView['gatewayModels']

/** The largest cap AdminApi.setUserModelEntitlement() accepts (see UserModelEntitlement). */
const MAX_DAILY_CALLS = 1_000_000

/**
 * Per-user model access, in the Access tab beside the sign-up controls: a deployment admin finds
 * an account, chooses which models it may run, and caps its model requests per UTC day. The
 * backend enforces both; nothing here is a client-side restriction.
 *
 * The model choices are the deployment's own catalog. An account's own added models are not shown:
 * reporting those is the audited AdminUserView.listModels()'s job (`cf-os api`), so one already
 * allowed appears here as its id alone.
 */
export function AdminEntitlementsPanel(
    { admin, gatewayModels }: { admin: RpcStub<AdminApi>; gatewayModels: GatewayModels }) {
  const [query, setQuery] = useState('')
  const [page, setPage] = useState<AdminUserPage>({ users: [] })
  const [selected, setSelected] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function search(cursor?: string) {
    setBusy(true)
    setError('')
    try {
      const next = await admin.listUsers({ query, cursor, limit: 25 })
      setPage((previous) => (cursor ? { ...next, users: [...previous.users, ...next.users] } : next))
    } catch (err) {
      logRpcFailure('admin.listUsers', err)
      setError('Could not load users. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="bg-kumo-elevated border border-kumo-line rounded-xl p-6">
      <div className="flex items-center gap-4">
        <div className="w-9 h-9 rounded-lg flex-shrink-0 flex items-center justify-center bg-kumo-tint">
          <UserGear size={18} className="text-kumo-subtle" />
        </div>
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-semibold text-kumo-strong">Per-user model access</h2>
          <p className="text-sm text-kumo-subtle mt-0.5">
            Choose which models an account may run and how many model requests it may make each
            day. Enforced on the server. This does not decide who may sign in: if Cloudflare Access
            protects this deployment, admission stays in the Access policy.
          </p>
        </div>
      </div>

      <form
        className="flex flex-wrap items-center gap-2 mt-5"
        onSubmit={(event) => {
          event.preventDefault()
          void search()
        }}
      >
        <Input
          aria-label="Find user"
          value={query}
          maxLength={1000}
          disabled={busy}
          placeholder="Email or name"
          onChange={(event) => setQuery(event.target.value)}
        />
        <Button type="submit" variant="secondary" size="sm" loading={busy}>
          Search users
        </Button>
      </form>

      {error && (
        <p role="alert" className="text-sm text-kumo-danger mt-3">
          {error}
        </p>
      )}

      {page.users.length > 0 && (
        <ul className="mt-4 space-y-1">
          {page.users.map((user) => (
            <li key={user.id}>
              <Button
                variant={user.id === selected ? 'primary' : 'ghost'}
                size="sm"
                onClick={() => setSelected(user.id)}
              >
                <span className="break-all">
                  {user.name} — {user.id}
                  {user.isAdmin ? ' (admin)' : ''}
                </span>
              </Button>
            </li>
          ))}
        </ul>
      )}

      {page.nextCursor && (
        <Button
          variant="ghost"
          size="sm"
          className="mt-2"
          disabled={busy}
          onClick={() => void search(page.nextCursor)}
        >
          Load more users
        </Button>
      )}

      {selected && (
        <PolicyEditor key={selected} admin={admin} userId={selected} gatewayModels={gatewayModels} />
      )}
    </div>
  )
}

function PolicyEditor({ admin, userId, gatewayModels }: {
  admin: RpcStub<AdminApi>
  userId: string
  gatewayModels: GatewayModels
}) {
  const [view, setView] = useState<AdminUserEntitlementView | null>(null)
  const [ids, setIds] = useState<string[]>([])
  const [limit, setLimit] = useState('0')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const [restore, setRestore] = useState(false)
  const [draftId, setDraftId] = useState('')

  useEffect(() => {
    let cancelled = false
    admin.getUserModelEntitlement(userId).then((result) => {
      if (cancelled) return
      setView(result)
      setIds(result.policy?.allowedModelIds ?? [])
      setLimit(String(result.policy?.dailyCallLimit ?? 0))
    }, (err: unknown) => {
      logRpcFailure('admin.getUserModelEntitlement', err)
      if (cancelled) return
      setFailed(true)
      setMessage('Could not load this policy. Select the user again to retry.')
    })
    return () => {
      cancelled = true
    }
  }, [admin, userId])

  async function save(clear = false) {
    const dailyCallLimit = Number(limit)
    if (!clear && (limit.trim() === '' || !Number.isSafeInteger(dailyCallLimit) ||
        dailyCallLimit < 0 || dailyCallLimit > MAX_DAILY_CALLS)) {
      setFailed(true)
      setMessage('Enter a whole-number limit between 0 and 1,000,000.')
      return
    }
    setBusy(true)
    setMessage('')
    try {
      await admin.setUserModelEntitlement(userId, clear ? null : { allowedModelIds: ids, dailyCallLimit })
      // Re-read the policy and its usage: the save may have been beaten by the user's own calls,
      // and the server's stored policy is what the next editor should show.
      const fresh = await admin.getUserModelEntitlement(userId)
      setView(fresh)
      setIds(fresh.policy?.allowedModelIds ?? [])
      setLimit(String(fresh.policy?.dailyCallLimit ?? 0))
      setRestore(false)
      setFailed(false)
      setMessage('Policy saved.')
    } catch (err) {
      logRpcFailure('admin.setUserModelEntitlement', err)
      setFailed(true)
      setMessage('Policy was not saved. Check model availability and your admin access, then retry.')
    } finally {
      setBusy(false)
    }
  }

  // The deployment's enabled models, plus any already-allowed id the catalog does not name: one the
  // user added, or one the deployment has since stopped offering. Either way it stays visible, so
  // clearing it is a deliberate act rather than a silent loss.
  const offered = (gatewayModels?.models ?? [])
      .filter((model) => model.mode !== 'disabled')
      .map((model) => ({ id: model.id, label: model.name }))
  const extra = ids.filter((id) => !offered.some((model) => model.id === id))
      .map((id) => ({ id, label: `${id} (not in the deployment's catalog)` }))

  return (
    <div className="border-t border-kumo-line mt-5 pt-5 space-y-3">
      <h3 className="font-semibold text-kumo-strong break-all">{userId}</h3>
      <p role="status" className={`text-sm ${failed ? 'text-kumo-danger' : 'text-kumo-subtle'}`}>
        {message}
      </p>

      {!view ? (
        failed ? null : <Loader />
      ) : (
        <>
          <p className="text-sm">
            {view.policy === null
              ? 'No per-user policy: this account keeps the deployment defaults.'
              : view.policy.allowedModelIds.length === 0
                ? 'No model is allowed: this account cannot run a model until one is added below.'
                : `This account may run ${view.policy.allowedModelIds.length === 1
                    ? 'one model' : `${view.policy.allowedModelIds.length} models`}.`}
          </p>

          {/* Only once a model is allowed is a request count meaningful: an account allowed
            * nothing never reaches its cap. */}
          {view.policy !== null && view.policy.allowedModelIds.length > 0 && (
            <p className="text-sm text-kumo-subtle">
              {view.usage.used} of {view.usage.limit} requests used today; the count resets at{' '}
              {new Date(view.usage.resetAt).toLocaleString()} (UTC midnight). One agent turn, and
              each call a gadget makes through a model binding, counts as one. Chat titles and
              other automatic requests are not counted.
            </p>
          )}

          <fieldset disabled={busy} className="space-y-2">
            <legend className="text-sm font-medium">
              Allowed models (none selected denies every model)
            </legend>
            {offered.length === 0 && extra.length === 0 && (
              <p className="text-sm text-kumo-subtle">
                This deployment offers no catalog of its own, so there is nothing to tick. Add the
                model by its ID below, or save with nothing allowed to deny every model.
              </p>
            )}
            {[...offered, ...extra].map((model) => (
              <label key={model.id} className="flex gap-2 items-start text-sm">
                <input
                  type="checkbox"
                  checked={ids.includes(model.id)}
                  onChange={(event) =>
                    setIds((previous) =>
                      event.target.checked
                        ? [...previous, model.id]
                        : previous.filter((id) => id !== model.id))}
                />
                <span className="break-all">{model.label}</span>
              </label>
            ))}

            {/* A model the user added is not reported here (that is the audited user view's job),
              * and a deployment outside AI Gateway mode has no catalog at all -- so an allowed
              * model can always be named by its ID. assignModelEntitlement() refuses one the
              * account cannot actually run. */}
            <div className="pt-1">
              <label htmlFor="entitlement-model-id" className="block text-sm font-medium mb-1">
                Allow a model by ID
              </label>
              <div className="flex flex-wrap items-center gap-2">
                <Input
                  id="entitlement-model-id"
                  aria-label="Model ID to allow"
                  value={draftId}
                  maxLength={200}
                  placeholder="my-own-model"
                  onChange={(event) => setDraftId(event.target.value)}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={draftId.trim() === '' || ids.includes(draftId.trim())}
                  onClick={() => {
                    setIds((previous) => [...previous, draftId.trim()])
                    setDraftId('')
                  }}
                >
                  Add model
                </Button>
              </div>
            </div>

            <div className="pt-2">
              <label htmlFor="entitlement-daily-cap" className="block text-sm font-medium mb-1">
                Model requests per day
              </label>
              <Input
                id="entitlement-daily-cap"
                aria-label="Daily model request cap"
                type="number"
                min="0"
                max={String(MAX_DAILY_CALLS)}
                step="1"
                value={limit}
                onChange={(event) => setLimit(event.target.value)}
              />
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <Button variant="primary" size="sm" loading={busy} onClick={() => void save()}>
                Save policy
              </Button>
            </div>
          </fieldset>

          {/* Only an account that has a policy has one to remove. */}
          {view.policy !== null && (
            <Button
              variant="ghost"
              size="sm"
              disabled={busy}
              onClick={() => setRestore(!restore)}
            >
              Remove this policy…
            </Button>
          )}

          {view.policy !== null && restore && (
            <div role="group" aria-label="Confirm removal" className="space-y-2">
              <p className="text-sm text-kumo-subtle">
                Removing the policy leaves this account <strong>unrestricted</strong> — the state of
                accounts that predate per-user limits. It is not a deny-all policy: for an account
                created with one, removing it grants full model access. To deny every model instead,
                save with no model selected.
              </p>
              <Button variant="destructive" size="sm" disabled={busy} onClick={() => void save(true)}>
                Remove policy
              </Button>
            </div>
          )}
        </>
      )}
    </div>
  )
}
