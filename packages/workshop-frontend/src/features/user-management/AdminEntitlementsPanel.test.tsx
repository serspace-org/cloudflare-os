// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { RpcStub } from 'capnweb'
import type { AdminApi } from '@gadgets/workshop-shared/api'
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

function mockAdmin() {
  return {
    listUsers: vi.fn().mockResolvedValue({ users: [{ id: 'person', name: 'Person', isAdmin: false }] }),
    getUserModelEntitlement: vi.fn().mockResolvedValue({ policy: null, models: [] }),
    setUserModelEntitlement: vi.fn().mockResolvedValue(undefined),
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
  })
})
