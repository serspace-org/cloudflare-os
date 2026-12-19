// @vitest-environment jsdom
/* eslint-disable react/react-in-jsx-scope */

import { act, type ReactNode } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { newMessagePortRpcSession, RpcPromise, RpcStub, RpcTarget } from 'capnweb'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ConsoleLogEvent, GadgetClient, GadgetRecordActionInvoker, GadgetRecordEditor, UiBundle } from '@gadgets/workshop-shared/api'
import type { GadgetRecordAction, GadgetRecordForm, GadgetRecordSaveReceipt, GadgetRecordValue } from '@gadgets/workshop-shared/gatekeeper'

const testGlobal = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
const previousActEnvironment = testGlobal.IS_REACT_ACT_ENVIRONMENT
testGlobal.IS_REACT_ACT_ENVIRONMENT = true
afterAll(() => {
  if (previousActEnvironment === undefined) {
    delete testGlobal.IS_REACT_ACT_ENVIRONMENT
  } else {
    testGlobal.IS_REACT_ACT_ENVIRONMENT = previousActEnvironment
  }
})

// Stand-ins for the record dialogs' chrome: enough structure to click through a real dialog in
// jsdom, with the library's non-DOM props (variant, loading) dropped rather than forwarded.
vi.mock('@cloudflare/kumo', () => ({
  Banner: Object.assign(
    ({ description }: { description: ReactNode }) => description,
    { Action: () => null },
  ),
  Button: ({ children, loading, variant: _variant, disabled, ...rest }: {
    children?: ReactNode; loading?: boolean; variant?: string; disabled?: boolean
  } & Record<string, unknown>) => (
    <button {...rest} disabled={Boolean(disabled) || Boolean(loading)}>{children}</button>
  ),
  Dialog: Object.assign(
    ({ children }: { children: ReactNode }) => <dialog open>{children}</dialog>,
    {
      Root: ({ children, open }: { children: ReactNode; open?: boolean }) => (open ? children : null),
      Title: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
      Description: ({ children }: { children: ReactNode }) => <p>{children}</p>,
      Close: ({ render }: { render: (props: object) => ReactNode }) => render({}),
    },
  ),
  Loader: () => null,
  Text: ({ children }: { children: ReactNode }) => children,
}))

import GadgetUI, { type GadgetUiSource } from './GadgetUI'

interface TestGadget {
  read(): string
  child(): TestChild
  subscribe(callback: RpcStub<TestSubscriber>): TestSubscription
}

// The main object of the frame's session, as the runtime sees it.
interface TestFrameRoot {
  gadget: TestGadget
  host: {
    openAgentChat(chatToken: unknown): Promise<void>
    canSaveRecord(binding: unknown, target: unknown): Promise<boolean>
    editRecord(binding: unknown, target: unknown): Promise<unknown>
    listRecordActions(binding: unknown, target: unknown): Promise<unknown>
    applyRecordAction(binding: unknown, target: unknown, actionId: unknown): Promise<unknown>
  }
  reportConsole(level: ConsoleLogEvent['level'], message: string[],
                at?: { url?: string; line?: number; column?: number }): void
  escape(): void
}

interface TestChild {
  read(): string
}

interface TestSubscriber {
  update(value: string): void
}

interface TestSubscription {}

class TestChildTarget extends RpcTarget implements TestChild {
  constructor(private value: string) {
    super()
  }

  read() {
    return this.value
  }
}

class TestSubscriptionTarget extends RpcTarget implements TestSubscription {
  constructor(private unsubscribe: () => void) {
    super()
  }

  [Symbol.dispose]() {
    this.unsubscribe()
  }
}

class TestGadgetTarget extends RpcTarget implements TestGadget {
  private subscribers = new Set<RpcStub<TestSubscriber>>()

  constructor(private value: string, private onDispose?: () => void) {
    super()
  }

  read() {
    return this.value
  }

  child() {
    return new TestChildTarget(this.value)
  }

  async subscribe(callback: RpcStub<TestSubscriber>) {
    const subscriber = callback.dup()
    this.subscribers.add(subscriber)
    const unsubscribe = () => {
      if (this.subscribers.delete(subscriber)) subscriber[Symbol.dispose]()
    }
    subscriber.onRpcBroken(unsubscribe)
    try {
      await subscriber.update(this.value)
      return new TestSubscriptionTarget(unsubscribe)
    } catch (error) {
      unsubscribe()
      throw error
    }
  }

  [Symbol.dispose]() {
    for (const subscriber of this.subscribers) subscriber[Symbol.dispose]()
    this.subscribers.clear()
    this.onDispose?.()
  }
}

class TestGadgetClientTarget extends RpcTarget {
  constructor(private value: string) {
    super()
  }

  connectToGadget() {
    return new TestGadgetTarget(this.value)
  }
}

class TestCallbacks extends RpcTarget implements TestSubscriber {
  closed = false

  constructor(private values: string[], private reconnect: () => void) {
    super()
  }

  update(value: string) {
    this.values.push(value)
  }

  [Symbol.dispose]() {
    if (!this.closed) this.reconnect()
  }
}

function fakeGadget(
  value: string,
  bundle: string | UiBundle,
  connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>(
    async () => new RpcStub(new TestGadgetTarget(value)) as unknown as RpcStub<TestGadget>,
  ),
) {
  const getUiBundle = vi.fn<() => Promise<UiBundle | null>>(
    async () => typeof bundle === 'string' ? { jsCode: bundle } : bundle,
  )
  return {
    connectToGadget,
    getUiBundle,
    stub: { connectToGadget, getUiBundle } as unknown as RpcStub<GadgetClient>,
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise
    reject = rejectPromise
  })
  return { promise, reject, resolve }
}

function dispatchIframeHandshake(iframe: HTMLIFrameElement, port: MessagePort) {
  window.dispatchEvent(new MessageEvent('message', {
    data: 'handshake',
    origin: 'null',
    source: iframe.contentWindow,
    ports: [port],
  }))
}

// The iframe page's import map, from module key to data: URL.
function importMapOf(iframe: HTMLIFrameElement | null): Record<string, string> {
  const json = iframe?.srcdoc.match(/<script type="importmap">(.*?)<\/script>/)?.[1]
  if (!json) return {}
  const { imports }: { imports: Record<string, string> } = JSON.parse(json)
  return imports
}

// The source of every gadget module the page of the iframe in `container` maps, decoded from its
// data: URLs.
function loadedCode(container: HTMLElement): string {
  const { capnweb: _, ...imports } = importMapOf(container.querySelector('iframe'))
  return Object.values(imports).map(url => {
    const binary = atob(url.slice(url.indexOf(',') + 1))
    return new TextDecoder().decode(Uint8Array.from(binary, c => c.charCodeAt(0)))
  }).join('\n')
}

describe('GadgetUI RPC recovery', () => {
  let container: HTMLDivElement
  let root: Root
  const childSessions: RpcStub<TestFrameRoot>[] = []

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    vi.useRealTimers()
    for (const session of childSessions.splice(0)) session[Symbol.dispose]()
    await act(async () => root.unmount())
    container.remove()
  })

  // Connects as the frame's runtime does, returning the gadget it reaches through the session's
  // main object.
  function connectIframe(iframe: HTMLIFrameElement) {
    const { port1, port2 } = new MessageChannel()
    const root = newMessagePortRpcSession<TestFrameRoot>(port1)
    childSessions.push(root)
    dispatchIframeHandshake(iframe, port2)
    return root.gadget
  }

  it('lays out gadget UI against the device-width viewport', async () => {
    const gadget = fakeGadget('responsive', 'document.body.textContent = "responsive"')
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" />)
    })

    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(container.querySelector('iframe')!.srcdoc).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    )
  })

  it('keeps the iframe while redirecting calls to the replacement gadget client', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const firstIframe = container.querySelector('iframe')!
    const firstChild = connectIframe(firstIframe)
    await expect(firstChild.read()).resolves.toBe('first')
    await expect((firstChild as any).child().read()).resolves.toBe('first')

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })

    await vi.waitFor(() => expect(replacement.connectToGadget).toHaveBeenCalledOnce())
    expect(container.querySelector('iframe')).toBe(firstIframe)
    await expect(firstChild.read()).resolves.toBe('replacement')
    await expect((firstChild as any).child().read()).resolves.toBe('replacement')
  })

  it('queues calls while the replacement connection is pending', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const connection = deferred<RpcStub<TestGadget>>()
    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
      vi.fn(() => connection.promise),
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(replacement.connectToGadget).toHaveBeenCalledOnce())

    const read = child.read()
    const replacementStub = new RpcStub(
      new TestGadgetTarget('replacement'),
    ) as unknown as RpcStub<TestGadget>
    connection.resolve(replacementStub)

    await expect(read).resolves.toBe('replacement')
    expect(container.querySelector('iframe')).toBe(iframe)
  })

  it('abandons queued calls when a code reload replaces the iframe', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" reloadTrigger={0} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const connection = deferred<RpcStub<TestGadget>>()
    const connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>()
      .mockReturnValueOnce(connection.promise)
      .mockResolvedValueOnce(
        new RpcStub(new TestGadgetTarget('reloaded')) as unknown as RpcStub<TestGadget>,
      )
    const replacement = fakeGadget('replacement', 'unused', connectToGadget)
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" reloadTrigger={0} />)
    })
    const read = child.read()

    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" reloadTrigger={1} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(iframe))
    const reloadedChild = connectIframe(container.querySelector('iframe')!)
    await expect(read).rejects.toBeDefined()
    await expect(reloadedChild.read()).resolves.toBe('reloaded')
  })

  it('re-subscribes disposed callbacks without restoring an intentional unsubscribe', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    const values: string[] = []
    let callbacks: TestCallbacks | undefined
    let subscription: RpcStub<TestSubscription> | undefined
    let subscribeCount = 0
    const subscribe = async () => {
      callbacks = new TestCallbacks(values, () => void subscribe())
      subscription = await child.subscribe(callbacks) as unknown as RpcStub<TestSubscription>
      subscribeCount++
    }
    await subscribe()
    expect(values).toEqual(['first'])

    const replacement = fakeGadget('replacement', 'unused')
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(values).toEqual(['first', 'replacement']))
    expect(container.querySelector('iframe')).toBe(iframe)

    callbacks!.closed = true
    subscription![Symbol.dispose]()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(subscribeCount).toBe(2)
  })

  it('reloads after a replacement timeout and disposes the late capability', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const connection = deferred<RpcStub<TestGadget>>()
    const replacement = fakeGadget('replacement', 'unused', vi.fn(() => connection.promise))
    vi.useFakeTimers()
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    expect(replacement.connectToGadget).toHaveBeenCalledOnce()
    const read = child.read()

    await act(async () => vi.advanceTimersByTimeAsync(5_000))
    vi.useRealTimers()
    await expect(read).rejects.toBeDefined()
    expect(container.querySelector('iframe')).not.toBe(iframe)

    const disposed = vi.fn<() => void>()
    connection.resolve(
      new RpcStub(new TestGadgetTarget('late', disposed)) as unknown as RpcStub<TestGadget>,
    )
    await connection.promise
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce())
  })

  it('keeps the iframe for as long as the replacement gadget client is unresolved', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    // As during an outage: a client pipelined on a connection that has not been made yet.
    const connection = deferred<RpcStub<GadgetClient>>()
    const pending = new RpcPromise<GadgetClient>(connection.promise)
    vi.useFakeTimers()
    await act(async () => {
      root.render(<GadgetUI gadget={pending} height="100px" />)
    })
    const read = child.read()
    await act(async () => vi.advanceTimersByTimeAsync(60_000))
    vi.useRealTimers()
    expect(container.querySelector('iframe')).toBe(iframe)

    connection.resolve(
      new RpcStub(new TestGadgetClientTarget('restored')) as unknown as RpcStub<GadgetClient>,
    )
    await expect(read).resolves.toBe('restored')
    expect(container.querySelector('iframe')).toBe(iframe)
  })

  it('connects a replacement gadget client after a handshake on a failed one', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const failed = fakeGadget(
      'failed',
      'document.body.textContent = "bundle"',
      vi.fn(async () => { throw new Error('workspace failed to reopen') }),
    )
    await act(async () => {
      root.render(<GadgetUI gadget={failed.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    dispatchIframeHandshake(container.querySelector('iframe')!, new MessageChannel().port2)
    await vi.waitFor(() => expect(container.querySelector('iframe')).toBeNull())
    consoleError.mockRestore()

    const replacement = fakeGadget('replacement', 'unused')
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    const child = connectIframe(container.querySelector('iframe')!)
    await expect(child.read()).resolves.toBe('replacement')
    expect(replacement.getUiBundle).not.toHaveBeenCalled()
  })

  it('ignores a superseded replacement connection', async () => {
    const first = fakeGadget('first', 'document.body.textContent = "first"')
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const child = connectIframe(iframe)
    await expect(child.read()).resolves.toBe('first')

    const staleConnection = deferred<RpcStub<TestGadget>>()
    const stale = fakeGadget('stale', 'unused', vi.fn(() => staleConnection.promise))
    await act(async () => root.render(<GadgetUI gadget={stale.stub} height="100px" />))
    await vi.waitFor(() => expect(stale.connectToGadget).toHaveBeenCalledOnce())

    const current = fakeGadget('current', 'unused')
    await act(async () => root.render(<GadgetUI gadget={current.stub} height="100px" />))
    await vi.waitFor(() => expect(current.connectToGadget).toHaveBeenCalledOnce())
    await expect(child.read()).resolves.toBe('current')

    const disposed = vi.fn<() => void>()
    staleConnection.resolve(
      new RpcStub(new TestGadgetTarget('stale', disposed)) as unknown as RpcStub<TestGadget>,
    )
    await staleConnection.promise
    await vi.waitFor(() => expect(disposed).toHaveBeenCalledOnce())
    expect(container.querySelector('iframe')).toBe(iframe)
    await expect(child.read()).resolves.toBe('current')
  })

  it('ignores an old bundle that resolves after the gadget client is replaced', async () => {
    const oldBundle = deferred<UiBundle>()
    const first = fakeGadget('first', 'unused')
    first.getUiBundle.mockReturnValue(oldBundle.promise)
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => {
      expect(loadedCode(container)).toContain('replacement')
    })

    await act(async () => {
      oldBundle.resolve({ jsCode: 'document.body.textContent = "stale"' })
      await oldBundle.promise
    })

    expect(loadedCode(container)).toContain('replacement')
    expect(loadedCode(container)).not.toContain('stale')
  })

  it('retries a failed bundle load on the replacement gadget client', async () => {
    const first = fakeGadget('first', 'unused')
    first.getUiBundle.mockRejectedValue(new Error('RPC session was disconnected'))
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.textContent).toContain('RPC session was disconnected'))

    const replacement = fakeGadget('replacement', 'document.body.textContent = "recovered"')
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(loadedCode(container)).toContain('recovered'))
  })

  it('ignores an old bundle while its replacement is hidden', async () => {
    const oldBundle = deferred<UiBundle>()
    const first = fakeGadget('first', 'unused')
    first.getUiBundle.mockReturnValue(oldBundle.promise)
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" isVisible={false} />)
    })
    expect(replacement.getUiBundle).not.toHaveBeenCalled()

    await act(async () => {
      oldBundle.resolve({ jsCode: 'document.body.textContent = "stale"' })
      await oldBundle.promise
    })

    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" isVisible />)
    })
    await vi.waitFor(() => {
      expect(replacement.getUiBundle).toHaveBeenCalledOnce()
      expect(loadedCode(container)).toContain('replacement')
    })
    expect(loadedCode(container)).not.toContain('stale')
  })

  it('disposes a connection that resolves after the gadget client is replaced', async () => {
    const oldConnection = deferred<RpcStub<TestGadget>>()
    const first = fakeGadget(
      'first',
      'document.body.textContent = "first"',
      vi.fn(() => oldConnection.promise),
    )
    await act(async () => {
      root.render(<GadgetUI gadget={first.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const firstIframe = container.querySelector('iframe')!
    dispatchIframeHandshake(firstIframe, new MessageChannel().port2)

    const replacement = fakeGadget(
      'replacement',
      'document.body.textContent = "replacement"',
    )
    await act(async () => {
      root.render(<GadgetUI gadget={replacement.stub} height="100px" />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(firstIframe))

    const disposed = vi.fn<() => void>()
    await act(async () => {
      oldConnection.resolve(
        new RpcStub(new TestGadgetTarget('stale', disposed)) as unknown as RpcStub<TestGadget>,
      )
      await oldConnection.promise
    })
    expect(disposed).toHaveBeenCalledOnce()

    const replacementChild = connectIframe(container.querySelector('iframe')!)
    await expect(replacementChild.read()).resolves.toBe('replacement')
  })

  it('ignores a handshake rejection from an iframe that was reloaded', async () => {
    const oldConnection = deferred<RpcStub<TestGadget>>()
    const connectToGadget = vi.fn<() => Promise<RpcStub<TestGadget>>>()
      .mockReturnValueOnce(oldConnection.promise)
      .mockResolvedValueOnce(
        new RpcStub(new TestGadgetTarget('reloaded')) as unknown as RpcStub<TestGadget>,
      )
    const gadget = fakeGadget(
      'initial',
      'document.body.textContent = "bundle"',
      connectToGadget,
    )
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={0} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const oldIframe = container.querySelector('iframe')!
    dispatchIframeHandshake(oldIframe, new MessageChannel().port2)

    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={1} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(oldIframe))

    await act(async () => {
      oldConnection.reject(new Error('old connection lost'))
      await oldConnection.promise.catch(() => {})
    })
    expect(container.querySelector('iframe')).not.toBeNull()

    const reloadedChild = connectIframe(container.querySelector('iframe')!)
    await expect(reloadedChild.read()).resolves.toBe('reloaded')
  })
})

// GadgetEditor auto-switches to the code tab only while this reports true, so a gadget whose UI
// is merely reloading must never report it.
describe('GadgetUI no-UI placeholder reporting', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  it('reports the placeholder only once a load confirms there is no UI, and retracts it', async () => {
    const gadget = fakeGadget('draft', 'document.body.textContent = "ui"')
    const noUi = deferred<UiBundle | null>()
    gadget.getUiBundle.mockReturnValueOnce(noUi.promise)
    const onNoUiChange = vi.fn<(showsNoUi: boolean) => void>()
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onNoUiChange={onNoUiChange} />,
    )

    await act(async () => render(0))
    expect(onNoUiChange).not.toHaveBeenCalled()

    await act(async () => {
      noUi.resolve(null)
      await noUi.promise
    })
    await vi.waitFor(() => expect(onNoUiChange).toHaveBeenLastCalledWith(true))

    await act(async () => render(1))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(onNoUiChange).toHaveBeenLastCalledWith(false)
  })

  it('retracts the placeholder as soon as a reload starts', async () => {
    const gadget = fakeGadget('draft', 'document.body.textContent = "ui"')
    gadget.getUiBundle.mockResolvedValueOnce(null)
    const onNoUiChange = vi.fn<(showsNoUi: boolean) => void>()
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onNoUiChange={onNoUiChange} />,
    )

    await act(async () => render(0))
    await vi.waitFor(() => expect(onNoUiChange).toHaveBeenLastCalledWith(true))

    const reload = deferred<UiBundle | null>()
    gadget.getUiBundle.mockReturnValueOnce(reload.promise)
    await act(async () => render(1))
    expect(onNoUiChange).toHaveBeenLastCalledWith(false)

    await act(async () => {
      reload.resolve({ jsCode: 'document.body.textContent = "ui v2"' })
      await reload.promise
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    expect(onNoUiChange).toHaveBeenLastCalledWith(false)
  })

  it('never reports the placeholder while an existing UI reloads', async () => {
    const gadget = fakeGadget('live', 'document.body.textContent = "ui"')
    const reload = deferred<UiBundle | null>()
    const onNoUiChange = vi.fn<(showsNoUi: boolean) => void>()
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onNoUiChange={onNoUiChange} />,
    )

    await act(async () => render(0))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())

    gadget.getUiBundle.mockReturnValueOnce(reload.promise)
    await act(async () => render(1))
    await act(async () => {
      reload.resolve({ jsCode: 'document.body.textContent = "ui v2"' })
      await reload.promise
    })
    await vi.waitFor(() => expect(loadedCode(container)).toContain('v2'))
    expect(onNoUiChange).not.toHaveBeenCalled()
  })
})

describe('GadgetUI bundle errors and modules', () => {
  let container: HTMLDivElement
  let root: Root

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    await act(async () => root.unmount())
    container.remove()
  })

  // Renders a gadget serving `bundle`, returning the console the UI reports to.
  const renderBundle = async (bundle: UiBundle) => {
    const onConsoleLog = vi.fn<(log: ConsoleLogEvent) => void>()
    const gadget = fakeGadget('unused', bundle)
    await act(async () => {
      root.render(<GadgetUI gadget={gadget.stub} height="100px" onConsoleLog={onConsoleLog} />)
    })
    return onConsoleLog
  }

  it('shows a failed load in place of the frame, reports it, and reloads on the next code change', async () => {
    const missingImport = 'client.js:1: "./missing.js" resolves to missing.js, which does not exist'
    const onConsoleLog = vi.fn<(log: ConsoleLogEvent) => void>()
    const gadget = fakeGadget('unused', 'document.body.textContent = "v1"')
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger} onConsoleLog={onConsoleLog} />,
    )
    await act(async () => render(0))
    await vi.waitFor(() => expect(loadedCode(container)).toContain('v1'))

    gadget.getUiBundle.mockRejectedValueOnce(new Error(missingImport))
    await act(async () => render(1))
    await vi.waitFor(() => expect(container.textContent).toContain(missingImport))
    expect(container.querySelector('iframe')).toBeNull()
    expect(onConsoleLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', message: [missingImport] }),
    )

    gadget.getUiBundle.mockResolvedValueOnce({ jsCode: 'document.body.textContent = "v2"' })
    await act(async () => render(2))
    await vi.waitFor(() => expect(loadedCode(container)).toContain('v2'))
  })

  // Browsers other than Chrome may name a module by its data: URL rather than its sourceURL.
  it('names the file of an error reported by data: URL', async () => {
    const onConsoleLog = await renderBundle({ modules: [
      { path: 'client.js', code: 'import "gadget:ui/list.js"' },
      { path: 'ui/list.js', code: 'setTimeout(() => {\n  throw new Error("boom")\n})' },
    ] })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!

    // As the frame's runtime reports it.
    const { port1, port2 } = new MessageChannel()
    using frame = newMessagePortRpcSession<TestFrameRoot>(port1)
    dispatchIframeHandshake(iframe, port2)
    await frame.reportConsole('error', ['Uncaught', 'Error: boom'],
        { url: importMapOf(iframe)['gadget:ui/list.js'], line: 2, column: 9 })

    expect(onConsoleLog).toHaveBeenCalledWith(
      expect.objectContaining({ level: 'error', message: ['Uncaught', 'Error: boom', 'at ui/list.js:2:9'] }),
    )
  })

  it('loads a module whose path contains </script>', async () => {
    await renderBundle({ modules: [
      { path: 'client.js', code: 'import "gadget:</script>.js"' },
      { path: '</script>.js', code: 'document.body.textContent = "escaped"' },
    ] })

    await vi.waitFor(() => expect(loadedCode(container)).toContain('"escaped"'))
  })
})

describe('GadgetUI host', () => {
  let container: HTMLDivElement
  let root: Root
  const childSessions: RpcStub<TestFrameRoot>[] = []

  beforeEach(() => {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  })

  afterEach(async () => {
    for (const session of childSessions.splice(0)) session[Symbol.dispose]()
    await act(async () => root.unmount())
    container.remove()
  })

  type RecordMethods = Pick<GadgetUiSource,
      'canSaveRecord' | 'openRecordEditor' | 'listRecordActions' | 'openRecordAction'>

  // Renders the gadget and connects to it as the frame's runtime does, returning the host.
  async function renderHost(
      onOpenAgentChat?: (chatToken: string, signal: AbortSignal) => Promise<void>,
      recordMethods?: RecordMethods,
      chatId?: number) {
    const gadget = fakeGadget('value', 'document.body.textContent = "ui"')
    await act(async () => {
      const source = recordMethods ? {
        getUiBundle: (...args: Parameters<GadgetClient['getUiBundle']>) => gadget.stub.getUiBundle(...args),
        connectToGadget: (...args: Parameters<GadgetClient['connectToGadget']>) => gadget.stub.connectToGadget(...args),
        ...recordMethods,
      } : gadget.stub
      root.render(<GadgetUI gadget={source} height="100px" chatId={chatId}
        onOpenAgentChat={onOpenAgentChat} />)
    })
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const { port1, port2 } = new MessageChannel()
    const frameRoot = newMessagePortRpcSession<TestFrameRoot>(port1)
    childSessions.push(frameRoot)
    dispatchIframeHandshake(container.querySelector('iframe')!, port2)
    await expect(frameRoot.gadget.read()).resolves.toBe('value')
    return frameRoot.host
  }

  // jsdom has no UserActivation, and GadgetUI refuses a write request without one.
  function withUserActivation(active: boolean) {
    Object.defineProperty(navigator, 'userActivation', {
      configurable: true, value: { isActive: active, hasBeenActive: active },
    })
    return () => { Reflect.deleteProperty(navigator, 'userActivation') }
  }

  const RECORD_TARGET = { collection: 'company', type: 'task', recordId: 'one' }

  // A provider form covering every kind the dialog renders, so a submission exercises each one.
  const RECORD_FORM: GadgetRecordForm = {
    title: 'Ship the thing',
    revision: '7',
    deletable: true,
    fields: [
      { name: 'title', label: 'Title', kind: 'text', value: 'Ship the thing' },
      { name: 'notes', label: 'Notes', kind: 'text', value: 'draft', nullable: true },
      { name: 'estimate', label: 'Estimate', kind: 'number', value: 3 },
      { name: 'done', label: 'Done', kind: 'boolean', value: false },
      {
        name: 'status', label: 'Status', kind: 'select', value: 'open',
        options: [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }],
      },
    ],
  }

  const RECORD_ACTION: GadgetRecordAction = {
    id: 'complete', label: 'Mark done', confirm: 'Marks this task done in the company domain.',
  }

  // A test double for the editor the Workshop holds. `using` needs the disposer.
  function fakeEditor(form: GadgetRecordForm, outcome: {
    save?: (fields: Record<string, GadgetRecordValue>) => Promise<GadgetRecordSaveReceipt>
    remove?: () => Promise<void>
  } = {}) {
    const save = vi.fn<(fields: Record<string, GadgetRecordValue>) => Promise<GadgetRecordSaveReceipt>>(
      outcome.save ?? (async () => ({ recordId: 'one', revision: '8' })))
    const remove = vi.fn<() => Promise<void>>(outcome.remove ?? (async () => {}))
    return {
      save,
      remove,
      stub: {
        getForm: () => form,
        save: (fields: Record<string, GadgetRecordValue>) => save(fields),
        delete: () => remove(),
        [Symbol.dispose]() {},
      } as unknown as RpcStub<GadgetRecordEditor>,
    }
  }

  function fakeInvoker(action: GadgetRecordAction) {
    const apply = vi.fn<() => Promise<GadgetRecordSaveReceipt>>(
      async () => ({ recordId: 'one', revision: '8' }))
    return {
      apply,
      stub: {
        describe: () => action,
        apply: () => apply(),
        [Symbol.dispose]() {},
      } as unknown as RpcStub<GadgetRecordActionInvoker>,
    }
  }

  // The dialog's control for one provider field, found by the label the provider supplied.
  function field(label: string) {
    const found = container.querySelector<HTMLInputElement | HTMLSelectElement>(`[aria-label="${label}"]`)
    if (!found) throw new Error(`No control for ${label}`)
    return found
  }

  async function setField(label: string, value: string) {
    const control = field(label)
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        control instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype,
        'value')!.set!
      setter.call(control, value)
      control.dispatchEvent(new Event('change', { bubbles: true }))
    })
  }

  function button(name: string) {
    const found = [...container.querySelectorAll('button')]
      .find(candidate => candidate.textContent?.trim() === name)
    if (!found) throw new Error(`No ${name} button`)
    return found
  }

  async function click(name: string) {
    const target = button(name)
    await act(async () => { target.dispatchEvent(new MouseEvent('click', { bubbles: true })) })
  }

  it('lets the frame query permission but refuses to open a writer without user activation', async () => {
    const restore = withUserActivation(false)
    try {
      const canSaveRecord = vi.fn<NonNullable<GadgetUiSource['canSaveRecord']>>(async () => true)
      const openRecordEditor = vi.fn<NonNullable<GadgetUiSource['openRecordEditor']>>(async () => null)
      const listRecordActions = vi.fn<NonNullable<GadgetUiSource['listRecordActions']>>(async () => [RECORD_ACTION])
      const openRecordAction = vi.fn<NonNullable<GadgetUiSource['openRecordAction']>>(async () => null)
      const host = await renderHost(undefined,
        { canSaveRecord, openRecordEditor, listRecordActions, openRecordAction })
      await expect(host.canSaveRecord('DOMAIN', { ...RECORD_TARGET, actor: 'not trusted' })).resolves.toBe(true)
      expect(canSaveRecord).toHaveBeenCalledExactlyOnceWith('DOMAIN', RECORD_TARGET)
      await expect(host.canSaveRecord('DOMAIN', { ...RECORD_TARGET, recordId: ['one'] })).resolves.toBe(false)
      await expect(host.listRecordActions('DOMAIN', RECORD_TARGET)).resolves.toEqual([RECORD_ACTION])
      await expect(host.editRecord('DOMAIN', RECORD_TARGET)).resolves.toBeNull()
      await expect(host.applyRecordAction('DOMAIN', RECORD_TARGET, 'complete')).resolves.toBeNull()
      expect(openRecordEditor).not.toHaveBeenCalled()
      expect(openRecordAction).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })

  it('refuses every record write while the frame runs code a chat only proposed', async () => {
    const restore = withUserActivation(true)
    try {
      const canSaveRecord = vi.fn<NonNullable<GadgetUiSource['canSaveRecord']>>(async () => true)
      const openRecordEditor = vi.fn<NonNullable<GadgetUiSource['openRecordEditor']>>(
        async () => fakeEditor(RECORD_FORM).stub)
      const listRecordActions = vi.fn<NonNullable<GadgetUiSource['listRecordActions']>>(async () => [RECORD_ACTION])
      const openRecordAction = vi.fn<NonNullable<GadgetUiSource['openRecordAction']>>(
        async () => fakeInvoker(RECORD_ACTION).stub)
      // chatId is what a preview of proposed, unaccepted code is rendered with. The bindings behind
      // it are the accepted ones, so a write here would reach the real data.
      const host = await renderHost(undefined,
        { canSaveRecord, openRecordEditor, listRecordActions, openRecordAction }, 12)

      await expect(host.canSaveRecord('DOMAIN', RECORD_TARGET)).resolves.toBe(false)
      await expect(host.listRecordActions('DOMAIN', RECORD_TARGET)).resolves.toEqual([])
      await expect(host.editRecord('DOMAIN', RECORD_TARGET)).resolves.toBeNull()
      await expect(host.applyRecordAction('DOMAIN', RECORD_TARGET, 'complete')).resolves.toBeNull()
      expect(canSaveRecord).not.toHaveBeenCalled()
      expect(listRecordActions).not.toHaveBeenCalled()
      expect(openRecordEditor).not.toHaveBeenCalled()
      expect(openRecordAction).not.toHaveBeenCalled()
      expect(container.querySelector('dialog')).toBeNull()
    } finally {
      restore()
    }
  })

  it("submits only the fields the user changed, in the form's own types", async () => {
    const restore = withUserActivation(true)
    try {
      const editor = fakeEditor(RECORD_FORM)
      const host = await renderHost(undefined, { openRecordEditor: async () => editor.stub })
      const opened = host.editRecord('DOMAIN', RECORD_TARGET)
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      // The provider's title, not the gadget's.
      expect(container.querySelector('h2')?.textContent).toBe('Ship the thing')
      // Nothing changed yet, so there is nothing to save.
      expect(button('Save').disabled).toBe(true)

      await setField('Estimate', '5')
      await setField('Done', 'true')
      await setField('Status', 'closed')
      // Clearing a nullable text field sends null, not "".
      await click('Clear')
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })

      await expect(opened).resolves.toEqual({ recordId: 'one', revision: '8' })
      expect(editor.save).toHaveBeenCalledExactlyOnceWith(
        { estimate: 5, done: true, status: 'closed', notes: null })
      // The receipt closes the dialog.
      expect(container.querySelector('dialog')).toBeNull()
    } finally {
      restore()
    }
  })

  it('deletes only after its own confirmation, and only when the provider allows it', async () => {
    const restore = withUserActivation(true)
    try {
      const editor = fakeEditor(RECORD_FORM)
      const host = await renderHost(undefined, { openRecordEditor: async () => editor.stub })
      const opened = host.editRecord('DOMAIN', RECORD_TARGET)
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())

      await click('Delete')
      expect(editor.remove).not.toHaveBeenCalled()
      await click('Keep')
      expect(editor.remove).not.toHaveBeenCalled()
      await click('Delete')
      await click('Delete')
      expect(editor.remove).toHaveBeenCalledOnce()
      // A deletion returns no receipt, and the editor closes.
      await expect(opened).resolves.toBeNull()
    } finally {
      restore()
    }
  })

  it('offers no deletion for a form the provider did not mark deletable', async () => {
    const restore = withUserActivation(true)
    try {
      const editor = fakeEditor({ ...RECORD_FORM, deletable: undefined })
      const host = await renderHost(undefined, { openRecordEditor: async () => editor.stub })
      void host.editRecord('DOMAIN', RECORD_TARGET)
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      expect(() => button('Delete')).toThrow('No Delete button')
    } finally {
      restore()
    }
  })

  it("confirms a provider action in the provider's own words before applying it", async () => {
    const restore = withUserActivation(true)
    try {
      const invoker = fakeInvoker(RECORD_ACTION)
      const openRecordAction = vi.fn<NonNullable<GadgetUiSource['openRecordAction']>>(
        async () => invoker.stub)
      const host = await renderHost(undefined, { openRecordAction })
      const applied = host.applyRecordAction('DOMAIN', RECORD_TARGET, 'complete')
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      expect(openRecordAction).toHaveBeenCalledExactlyOnceWith('DOMAIN', RECORD_TARGET, 'complete')
      expect(container.textContent).toContain('Marks this task done in the company domain.')
      expect(invoker.apply).not.toHaveBeenCalled()

      await click('Mark done')
      await expect(applied).resolves.toEqual({ recordId: 'one', revision: '8' })
      expect(invoker.apply).toHaveBeenCalledOnce()
    } finally {
      restore()
    }
  })

  it('declining a provider action applies nothing', async () => {
    const restore = withUserActivation(true)
    try {
      const invoker = fakeInvoker(RECORD_ACTION)
      const host = await renderHost(undefined, { openRecordAction: async () => invoker.stub })
      const applied = host.applyRecordAction('DOMAIN', RECORD_TARGET, 'complete')
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      await click('Cancel')
      await expect(applied).resolves.toBeNull()
      expect(invoker.apply).not.toHaveBeenCalled()
    } finally {
      restore()
    }
  })

  it('refuses a second write request while one dialog is already open', async () => {
    const restore = withUserActivation(true)
    try {
      const editor = fakeEditor(RECORD_FORM)
      const openRecordEditor = vi.fn<NonNullable<GadgetUiSource['openRecordEditor']>>(
        async () => editor.stub)
      const host = await renderHost(undefined, { openRecordEditor })
      const first = host.editRecord('DOMAIN', RECORD_TARGET)
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      await expect(host.editRecord('DOMAIN', RECORD_TARGET)).resolves.toBeNull()
      expect(openRecordEditor).toHaveBeenCalledOnce()
      await click('Cancel')
      await expect(first).resolves.toBeNull()
    } finally {
      restore()
    }
  })

  it('surfaces a provider refusal and leaves the editor open to retry', async () => {
    const restore = withUserActivation(true)
    try {
      const editor = fakeEditor(RECORD_FORM, {
        save: async () => { throw new Error('This value is not available in the editor.') },
      })
      const host = await renderHost(undefined, { openRecordEditor: async () => editor.stub })
      const opened = host.editRecord('DOMAIN', RECORD_TARGET)
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      await setField('Estimate', '5')
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      expect(container.querySelector('[role="alert"]')?.textContent)
        .toBe('This value is not available in the editor.')
      expect(container.querySelector('dialog')).not.toBeNull()
      await click('Cancel')
      await expect(opened).resolves.toBeNull()
    } finally {
      restore()
    }
  })

  it('refuses a number field the user left unparseable, without calling the provider', async () => {
    const restore = withUserActivation(true)
    try {
      const editor = fakeEditor(RECORD_FORM)
      const host = await renderHost(undefined, { openRecordEditor: async () => editor.stub })
      void host.editRecord('DOMAIN', RECORD_TARGET)
      await vi.waitFor(() => expect(container.querySelector('dialog')).not.toBeNull())
      await setField('Estimate', '')
      await act(async () => {
        container.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      })
      expect(editor.save).not.toHaveBeenCalled()
      expect(container.querySelector('[role="alert"]')?.textContent).toBe('Estimate must be a number.')
    } finally {
      restore()
    }
  })

  it('hands openAgentChat() to the page with the token', async () => {
    const onOpenAgentChat = vi.fn<(chatToken: string, signal: AbortSignal) => Promise<void>>(async () => {})
    const host = await renderHost(onOpenAgentChat)

    await host.openAgentChat('tok-a')
    expect(onOpenAgentChat).toHaveBeenCalledWith('tok-a', expect.any(AbortSignal))
  })

  it('refuses a token that is not a string, and does nothing without a handler', async () => {
    const onOpenAgentChat = vi.fn<(chatToken: string, signal: AbortSignal) => Promise<void>>(async () => {})
    const host = await renderHost(onOpenAgentChat)
    await expect(host.openAgentChat(7)).rejects.toThrow('chatToken must be a string.')
    expect(onOpenAgentChat).not.toHaveBeenCalled()

    await act(async () => root.unmount())
    root = createRoot(container)
    const unhandled = await renderHost()
    await expect(unhandled.openAgentChat('tok-a')).resolves.toBeUndefined()
  })

  it("aborts a request still in progress once the frame's session ends", async () => {
    let signal!: AbortSignal
    const opened = deferred<void>()
    const host = await renderHost(async (_chatToken, requestSignal) => {
      signal = requestSignal
      await opened.promise
    })
    void host.openAgentChat('tok-a').catch(() => {})
    await vi.waitFor(() => expect(signal).toBeDefined())
    expect(signal.aborted).toBe(false)

    await act(async () => root.unmount())
    expect(signal.aborted).toBe(true)
    opened.resolve()
    root = createRoot(container)
  })

  it('aborts a request still in progress once the frame disposes its session', async () => {
    let signal!: AbortSignal
    const opened = deferred<void>()
    const host = await renderHost(async (_chatToken, requestSignal) => {
      signal = requestSignal
      await opened.promise
    })
    void host.openAgentChat('tok-a').catch(() => {})
    await vi.waitFor(() => expect(signal).toBeDefined())

    childSessions.pop()![Symbol.dispose]()
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
    opened.resolve()
  })

  it('aborts a request still in progress once a reload replaces its frame', async () => {
    let signal!: AbortSignal
    const opened = deferred<void>()
    const onOpenAgentChat = async (_chatToken: string, requestSignal: AbortSignal) => {
      signal = requestSignal
      await opened.promise
    }
    const gadget = fakeGadget('value', 'document.body.textContent = "ui"')
    const render = (reloadTrigger: number) => root.render(
      <GadgetUI gadget={gadget.stub} height="100px" reloadTrigger={reloadTrigger}
        onOpenAgentChat={onOpenAgentChat} />,
    )
    await act(async () => render(0))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBeNull())
    const iframe = container.querySelector('iframe')!
    const { port1, port2 } = new MessageChannel()
    const frameRoot = newMessagePortRpcSession<TestFrameRoot>(port1)
    childSessions.push(frameRoot)
    dispatchIframeHandshake(iframe, port2)
    await expect(frameRoot.gadget.read()).resolves.toBe('value')
    void frameRoot.host.openAgentChat('tok-a').catch(() => {})
    await vi.waitFor(() => expect(signal).toBeDefined())

    // No new frame has connected yet, so only the replacement itself can end the request.
    await act(async () => render(1))
    await vi.waitFor(() => expect(container.querySelector('iframe')).not.toBe(iframe))
    expect(signal.aborted).toBe(true)
    opened.resolve()
  })
})
