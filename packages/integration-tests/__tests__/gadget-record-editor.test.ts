// Direct, user-initiated record writes through a Gadget: who the provider is asked to write as,
// what the Workshop refuses before it ever asks, and what a committed write is fenced by.

import { afterAll, beforeAll, expect, it } from "vitest";
import type { RpcStub } from "capnweb";
import type {
  AuthenticatedApi, GadgetClient, GadgetRecordActionInvoker, GadgetRecordEditor, Overseer, PublicApi,
  WorkpieceId,
} from "@gadgets/workshop-shared/api";
import type { GadgetRecordValue } from "@gadgets/workshop-shared/gatekeeper";
import type { GadgetWrite } from "../fixtures/gatekeeper-test/src/test-gatekeeper.js";
import {
  startTestGatekeeperHarness, TEST_VENDOR_ID, testControl, type Harness,
} from "../src/harness.js";
import { NetworkInterceptor } from "../src/network-interceptor.js";
import {
  accountLabel, connect, listConnectedAccounts, MAX_OBSERVER_PROMPTS, nextUsernames,
  ObserverConfigRecorder, signUp, stubFor, waitFor, type ConnectedAccount,
} from "../src/rpc-client.js";

let harness: Harness;
const network = new NetworkInterceptor();

beforeAll(async () => {
  network.install();
  harness = await startTestGatekeeperHarness();
});

afterAll(async () => {
  try {
    await harness?.server.close();
    expect(network.getUnmockedCalls()).toEqual([]);
  } finally {
    network.uninstall();
  }
});

const thingUrl = (name: string) => `https://gadgets-test.example/things/${name}`;
const TARGET = { collection: "things", type: "thing", recordId: "one" };

async function provisionAccount(api: RpcStub<AuthenticatedApi>): Promise<ConnectedAccount> {
  await api.provisionAmbientAccount(TEST_VENDOR_ID);
  return waitFor("the test account to be provisioned", async () =>
    (await listConnectedAccounts(api)).find(a => a.vendorId === TEST_VENDOR_ID) ?? null);
}

/** The direct record writes one binding's provider committed, in order. */
async function writes(resourceUrl: string): Promise<GadgetWrite[]> {
  return (await testControl<{ writes: GadgetWrite[] }>(harness, "gadget-writes", { resourceUrl }))
    .writes;
}

async function setRecordAccess(label: string, allowed: boolean): Promise<void> {
  await testControl(harness, "gadget-record-access", { label, allowed });
}

type Fixture = Disposable & {
  owner: string;
  account: ConnectedAccount;
  workspaceId: string;
  overseer: RpcStub<Overseer>;
  gadget: RpcStub<GadgetClient>;
  gadgetId: WorkpieceId;
  gatekeeperId: number;
  url: string;
};

/** A workspace with one gadget bound to one record-capable test connection. */
async function newFixture(publicApi: RpcStub<PublicApi>, name: string): Promise<Fixture> {
  const [owner] = nextUsernames(name);
  const api = await signUp(publicApi, owner!);
  const account = await provisionAccount(api);
  const overseer = await api.newWorkspace();
  const url = thingUrl(name);
  using gatekeeper = await overseer.newGatekeeper(account.id, url);
  if (!gatekeeper) throw new Error("Failed to create the test connection");
  const gatekeeperId = await gatekeeper.getId();
  const gadget = await overseer.createGadget("App", undefined, "APP");
  const gadgetId = await gadget.getId();
  await gadget.bind("DATA", gatekeeperId);
  return {
    owner: owner!, account, workspaceId: (await overseer.getMetadata()).id, overseer, gadget,
    gadgetId, gatekeeperId, url,
    [Symbol.dispose]() {
      for (const stub of [gadget, overseer, api] as Disposable[]) stub[Symbol.dispose]();
    },
  };
}

it("writes as the signed-in user's own account, naming the gadget they were looking at",
    async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordowner");

  await expect(fixture.gadget.canSaveRecord("DATA", TARGET)).resolves.toBe(true);
  using editor = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;
  expect(editor).not.toBeNull();
  const form = await editor.getForm();
  // The provider's own form reaches the trusted dialog intact, kinds and all.
  expect(form).toMatchObject({
    title: "Thing one", revision: "1", deletable: true,
    fields: [
      { name: "title", label: "Title", kind: "text", value: "Thing one" },
      { name: "note", label: "Note", kind: "text", value: null, nullable: true },
      { name: "size", label: "Size", kind: "number", value: 3 },
      { name: "done", label: "Done", kind: "boolean", value: false },
      { name: "status", label: "Status", kind: "select", value: "open" },
    ],
  });

  await expect(editor.save({ size: 5, done: true, status: "closed", note: "hello" }))
    .resolves.toEqual({ recordId: "one", revision: "2" });
  expect(await writes(fixture.url)).toMatchObject([{
    actor: accountLabel(fixture.account),
    gadget: expect.stringContaining(String(fixture.gadgetId)),
    kind: "save",
    fields: { size: 5, done: true, status: "closed", note: "hello" },
  }]);
});

it("refuses a value, a field or a null the provider's own form did not offer", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordvalues");
  using editor = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;

  const refused = "This value is not available in the editor.";
  // Not a field of this form.
  await expect(editor.save({ secret: "x" } as Record<string, GadgetRecordValue>)).rejects.toThrow(refused);
  // Not one of the select's options.
  await expect(editor.save({ status: "deleted" })).rejects.toThrow(refused);
  // Wrong type for the kind the provider declared.
  await expect(editor.save({ size: "five" } as unknown as Record<string, GadgetRecordValue>))
    .rejects.toThrow(refused);
  await expect(editor.save({ done: "yes" } as unknown as Record<string, GadgetRecordValue>))
    .rejects.toThrow(refused);
  // Clearing a field the provider did not mark nullable.
  await expect(editor.save({ title: null })).rejects.toThrow(refused);
  // Nothing reached the provider.
  expect(await writes(fixture.url)).toEqual([]);

  // What the form did offer still works, including an explicit null for the nullable field.
  await expect(editor.save({ note: null, status: "closed" }))
    .resolves.toEqual({ recordId: "one", revision: "2" });
});

it("retrying one submission repeats one request, and changing the values mints another",
    async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordretry");
  using editor = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;

  const first = await editor.save({ size: 5 });
  // The same values again: the provider sees the same request ID and replays its receipt rather
  // than committing twice. A provider that compared values would see identical ones.
  await expect(editor.save({ size: 5 })).resolves.toEqual(first);
  const committed = await writes(fixture.url);
  expect(committed).toHaveLength(1);

  // Different values are a different request, so an idempotent provider cannot answer them with
  // the first commit's receipt.
  await expect(editor.save({ size: 6 })).rejects.toThrow("This record changed");
  const retried = await writes(fixture.url);
  expect(retried).toHaveLength(1);
  expect(retried[0]!.requestId).toBe(committed[0]!.requestId);
});

it("fences a save on the revision the editor showed", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordstale");
  using stale = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;
  using fresh = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;

  await expect(fresh.save({ size: 9 })).resolves.toEqual({ recordId: "one", revision: "2" });
  // The first editor still shows revision 1, which no longer exists.
  await expect(stale.save({ size: 4 })).rejects.toThrow("This record changed");
});

it("deletes only what the provider marked deletable", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recorddelete");
  using editor = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;
  await expect(editor.delete()).resolves.toBeUndefined();
  expect(await writes(fixture.url)).toMatchObject([{ kind: "delete", recordId: "one" }]);

  // A creation has no record to delete, and the provider reports it undeletable.
  const creation = { collection: "things", type: "thing" };
  await expect(fixture.gadget.openRecordEditor("DATA", creation)).resolves.toBeNull();
});

it("applies only an action the provider is offering right now", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordaction");

  await expect(fixture.gadget.listRecordActions("DATA", TARGET)).resolves.toEqual([
    { id: "complete", label: "Mark done", confirm: "Marks this thing done." },
  ]);
  // An ID the provider never offered opens nothing, so nothing is ever confirmed for it.
  await expect(fixture.gadget.openRecordAction("DATA", TARGET, "drop")).resolves.toBeNull();

  using invoker =
      await fixture.gadget.openRecordAction("DATA", TARGET, "complete") as RpcStub<GadgetRecordActionInvoker>;
  // The user is asked to confirm the provider's own words.
  await expect(invoker.describe()).resolves.toEqual(
    { id: "complete", label: "Mark done", confirm: "Marks this thing done." });
  await expect(invoker.apply()).resolves.toEqual({ recordId: "one", revision: "2" });
  expect(await writes(fixture.url)).toMatchObject([
    { kind: "action", actionId: "complete", actor: accountLabel(fixture.account) },
  ]);

  // Done already: the provider stops offering it, and a retained invoker cannot apply it again --
  // the provider rechecks what it is offering now rather than trusting the forwarded action ID.
  await expect(fixture.gadget.listRecordActions("DATA", TARGET)).resolves.toEqual([]);
  await expect(invoker.apply()).rejects.toThrow("That change is not available.");
  expect(await writes(fixture.url)).toHaveLength(1);
});

it("offers nothing through a binding the provider has not accepted for this account", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recorddenied");
  await setRecordAccess(accountLabel(fixture.account), false);

  await expect(fixture.gadget.canSaveRecord("DATA", TARGET)).resolves.toBe(false);
  await expect(fixture.gadget.openRecordEditor("DATA", TARGET)).resolves.toBeNull();
  await expect(fixture.gadget.listRecordActions("DATA", TARGET)).resolves.toEqual([]);
  await expect(fixture.gadget.openRecordAction("DATA", TARGET, "complete")).resolves.toBeNull();
  expect(await writes(fixture.url)).toEqual([]);
});

it("offers nothing for a binding name the gadget does not have", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordunbound");

  await expect(fixture.gadget.canSaveRecord("MISSING", TARGET)).resolves.toBe(false);
  await expect(fixture.gadget.openRecordEditor("MISSING", TARGET)).resolves.toBeNull();
  await expect(fixture.gadget.listRecordActions("MISSING", TARGET)).resolves.toEqual([]);
});

it("refuses a save once the binding it was opened against is repointed", async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordrebind");
  using editor = await fixture.gadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;

  using other = await fixture.overseer.newGatekeeper(
      fixture.account.id, thingUrl("recordrebind-other"));
  if (!other) throw new Error("Failed to create the other connection");
  await fixture.gadget.rebind("DATA", fixture.gatekeeperId, await other.getId());

  await expect(editor.save({ size: 5 })).rejects.toThrow("The connection changed");
  expect(await writes(fixture.url)).toEqual([]);
});

it("writes as the collaborator who is looking, not as the account that opened the connection",
    async () => {
  using publicApi = connect(harness.url);
  using fixture = await newFixture(publicApi, "recordcollab");

  const [viewer] = nextUsernames("recordviewer");
  using viewerApi = await signUp(publicApi, viewer!);
  const viewerAccount = await provisionAccount(viewerApi);
  if (!await fixture.overseer.addCollaborator(viewer!, { gadgetId: fixture.gadgetId })) {
    throw new Error(`Failed to share with ${viewer}`);
  }
  using callback =
      stubFor(new ObserverConfigRecorder().alwaysChoose(viewerAccount.id, MAX_OBSERVER_PROMPTS));
  using viewerWs = await viewerApi.openWorkspace(fixture.workspaceId, undefined, callback);
  using viewerGadget = await viewerWs.getGadget(fixture.gadgetId, callback);

  using editor = await viewerGadget.openRecordEditor("DATA", TARGET) as RpcStub<GadgetRecordEditor>;
  expect(editor).not.toBeNull();
  await expect(editor.save({ size: 7 })).resolves.toEqual({ recordId: "one", revision: "2" });
  // The provider was asked to write as the viewer's OWN Serspace-side account.
  expect(await writes(fixture.url)).toMatchObject([{ actor: accountLabel(viewerAccount) }]);

  // Revoking only the viewer's record access leaves the owner's intact.
  await setRecordAccess(accountLabel(viewerAccount), false);
  await expect(viewerGadget.canSaveRecord("DATA", TARGET)).resolves.toBe(false);
  await expect(fixture.gadget.canSaveRecord("DATA", TARGET)).resolves.toBe(true);
});
