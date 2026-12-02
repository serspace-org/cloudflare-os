// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AdminApi, AdminSettingsView, UserModelEntitlement } from '@gadgets/workshop-shared/api'
import { AdminEntitlementsPanel } from './AdminEntitlementsPanel'

let container: HTMLDivElement
let root: Root
beforeEach(() => {
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => { await act(async () => root.unmount()); container.remove() })

async function click(label: string) {
  const button = [...container.querySelectorAll('button')]
      .find(item => item.textContent?.trim() === label)
  expect(button, `no button labelled "${label}"`).toBeDefined()
  await act(async () => { button!.click() })
}

function checkbox(label: string) {
  const found = [...container.querySelectorAll('label')]
      .find(item => item.textContent?.includes(label))
  expect(found, `no choice labelled "${label}"`).toBeDefined()
  return found!.querySelector('input[type=checkbox]') as HTMLInputElement
}

const usage = {
  used: 1, limit: 5, remaining: 4, resetAt: '2026-01-01T00:00:00.000Z',
  spentUsd: 4.5, spendLimitUsd: 5, remainingUsd: 0.5,
}

// Only what the panel reads: the deployment's own catalog, one model enabled and one off.
const gatewayModels = { models: [
  { id: 'enabled-model', name: 'Enabled Model', mode: 'enabled' },
  { id: 'off-model', name: 'Off Model', mode: 'disabled' },
] } as unknown as AdminSettingsView['gatewayModels']

// The API as the server sees it: getUserModelEntitlement() reports what setUserModelEntitlement()
// last stored, so a save followed by the panel's re-read shows the saved policy and its usage.
function mockAdmin(policy: UserModelEntitlement | null = null) {
  let stored = policy
  return {
    listUsers: vi.fn<AdminApi['listUsers']>()
        .mockResolvedValue({ users: [{ id: 'person', name: 'Person', isAdmin: false }] }),
    getUserModelEntitlement: vi.fn<AdminApi['getUserModelEntitlement']>()
        .mockImplementation(async () => ({ policy: stored, usage })),
    setUserModelEntitlement: vi.fn<AdminApi['setUserModelEntitlement']>()
        .mockImplementation(async (_userId, next) => { stored = next }),
  }
}

async function open(api: ReturnType<typeof mockAdmin>) {
  await act(async () => {
    root.render(<AdminEntitlementsPanel
      admin={api as unknown as RpcStub<AdminApi>}
      gatewayModels={gatewayModels} />)
  })
  await click('Search users')
  await click('Person — person')
}

describe('AdminEntitlementsPanel', () => {
  it('saves an explicit deny-all policy and reports the stored usage', async () => {
    const api = mockAdmin()
    await open(api)
    expect(container.textContent).toContain('No per-user policy')
    await click('Save policy')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith(
      'person', { allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: null })
    expect(container.textContent).toContain('Policy saved.')
    // An account allowed nothing says so, and shows no request count: it never reaches its cap.
    expect(container.textContent).toContain('No model is allowed')
    expect(container.textContent).not.toContain('requests used today')
  })

  it("offers the deployment's enabled models and saves the chosen ones", async () => {
    const api = mockAdmin()
    await open(api)
    expect(container.textContent).toContain('Enabled Model')
    // A model the deployment has turned off is not a choice.
    expect(container.textContent).not.toContain('Off Model')
    await act(async () => { checkbox('Enabled Model').click() })
    await click('Save policy')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith(
      'person', { allowedModelIds: ['enabled-model'], dailyCallLimit: 0, spendLimitUsd: null })
  })

  it('keeps an allowed id the catalog does not name, rather than dropping it', async () => {
    const api = mockAdmin({ allowedModelIds: ['byok-model'], dailyCallLimit: 3, spendLimitUsd: 20 })
    await open(api)
    expect(container.textContent).toContain("byok-model (not in the deployment's catalog)")
    expect(checkbox('byok-model').checked).toBe(true)
    expect(container.textContent).toContain('This account may run one model.')
    expect(container.textContent).toContain('Requests today')
    expect(container.textContent).toContain('1 of 5')
    await click('Save policy')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith(
      'person', { allowedModelIds: ['byok-model'], dailyCallLimit: 3, spendLimitUsd: 20 })
  })

  it('requires confirmation before removing a policy, and says it is a grant', async () => {
    const api = mockAdmin({ allowedModelIds: [], dailyCallLimit: 0, spendLimitUsd: 0 })
    await open(api)
    await click('Remove this policy…')
    expect(api.setUserModelEntitlement).not.toHaveBeenCalled()
    expect(container.textContent).toContain('grants full model access')
    await click('Remove policy')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith('person', null)
    expect(container.textContent).toContain('No per-user policy')
  })

  it('shows what is left of the allowance, and warns when it is nearly gone', async () => {
    const api = mockAdmin({ allowedModelIds: ['enabled-model'], dailyCallLimit: 5, spendLimitUsd: 5 })
    await open(api)
    // $4.50 of $5: an admin should see the number and that it is close, without doing the sum.
    expect(container.textContent).toContain('$4.50 of $5.00')
    expect(container.textContent).toContain('nearly used up')
    const meter = [...container.querySelectorAll('[role=meter]')]
        .find(node => node.getAttribute('aria-label') === 'Spent of allowance')
    expect(meter?.getAttribute('aria-valuenow')).toBe('90')
  })

  it('treats an empty allowance as no cap, not as zero', async () => {
    const api = mockAdmin({ allowedModelIds: ['enabled-model'], dailyCallLimit: 5, spendLimitUsd: null })
    await open(api)
    expect(container.textContent).toContain('no cap')
    // Raising it is the whole point, so a typed value must reach the server as a number.
    const field = container.querySelector('#entitlement-spend') as HTMLInputElement
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!
          .set!.call(field, '25.50')
      field.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('Save policy')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith(
      'person', { allowedModelIds: ['enabled-model'], dailyCallLimit: 5, spendLimitUsd: 25.5 })
  })
})
