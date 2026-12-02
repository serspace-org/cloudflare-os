// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AdminApi, UserModelEntitlement } from '@gadgets/workshop-shared/api'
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
  const button = [...container.querySelectorAll('button')].find(item => item.textContent === label)
  expect(button).toBeDefined()
  await act(async () => { button!.click() })
}

const usage = { used: 1, limit: 5, remaining: 4, resetAt: '2026-01-01T00:00:00.000Z' }

// The API as the server sees it: getUserModelEntitlement() reports what setUserModelEntitlement()
// last stored, so a save followed by the panel's re-read shows the saved policy and its usage.
function mockAdmin() {
  let policy: UserModelEntitlement | null = null
  return {
    listUsers: vi.fn<AdminApi['listUsers']>()
        .mockResolvedValue({ users: [{ id: 'person', name: 'Person', isAdmin: false }] }),
    getUserModelEntitlement: vi.fn<AdminApi['getUserModelEntitlement']>()
        .mockImplementation(async () => ({ policy, models: [], usage })),
    setUserModelEntitlement: vi.fn<AdminApi['setUserModelEntitlement']>()
        .mockImplementation(async (_userId, next) => { policy = next }),
  }
}

describe('AdminEntitlementsPanel', () => {
  it('loads an existing user and saves an explicit deny-all policy', async () => {
    const api = mockAdmin()
    await act(async () => { root.render(<AdminEntitlementsPanel admin={api as unknown as RpcStub<AdminApi>} />) })
    await click('Search users')
    await click('Person — person')
    await click('Save policy')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith('person', { allowedModelIds: [], dailyCallLimit: 0 })
    expect(container.textContent).toContain('Policy saved.')
    expect(container.textContent).toContain('An explicit per-user policy is assigned.')
    expect(container.textContent).toContain('1 of 5 calls used today')
  })

  it('requires confirmation before restoring legacy defaults', async () => {
    const api = mockAdmin()
    await act(async () => { root.render(<AdminEntitlementsPanel admin={api as unknown as RpcStub<AdminApi>} />) })
    await click('Search users')
    await click('Person — person')
    await click('Restore legacy defaults…')
    expect(api.setUserModelEntitlement).not.toHaveBeenCalled()
    await click('Confirm restore')
    expect(api.setUserModelEntitlement).toHaveBeenCalledWith('person', null)
    expect(container.textContent).toContain('Legacy deployment defaults')
  })
})
