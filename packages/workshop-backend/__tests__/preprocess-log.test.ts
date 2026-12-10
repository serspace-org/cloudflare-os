// The preprocess-log rows a turn posts around itself: the committed prompt ("input"), the
// request the agent is about to send ("agentStart"), and the turn's end ("settled"). They are
// display-only -- rendered by the client, never part of model context -- so this checks both
// what lands and where: input follows the user's message, agentStart precedes the reply, and
// settled is the chat's last row while the reply stays the last model-relevant one. A human-only
// chat (no model) never starts a turn, so it traces nothing.

import {describe, expect, it, vi} from "vitest";
import {env} from "cloudflare:workers";
import {runInDurableObject} from "cloudflare:test";
import type {OverseerDurableObject} from "../src/overseer";
import type {AiChatMessage} from "@gadgets/workshop-shared/api";

declare module "cloudflare:workers" { interface ProvidedEnv {
  TEST_OVERSEER: DurableObjectNamespace<OverseerDurableObject>;
  TEST_USER: DurableObjectNamespace<import("../src/user").UserDurableObject>;
}}
const USER = {type: "user" as const, id: "test-user", name: "Test"};
const MODEL = {
  profile: {type: "agent" as const, id: "claude", name: "Claude"},
  config: {provider: "anthropic" as const, model: "claude", apiToken: "test-key",
    apiUrl: "https://preprocess-log.test"},
};

// Answers each model request with "Done." (see durable-decision-resume's inference stub).
function answerDone(): () => number {
  let count = 0;
  const fetch = globalThis.fetch;
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.origin !== MODEL.config.apiUrl) return fetch(input, init);
    count++;
    const events = [
      {type: "message_start", message: {id: "preprocess", type: "message", role: "assistant",
        model: MODEL.profile.id, content: [], stop_reason: null, stop_sequence: null,
        usage: {input_tokens: 1, output_tokens: 1}}},
      {type: "content_block_start", index: 0, content_block: {type: "text", text: ""}},
      {type: "content_block_delta", index: 0, delta: {type: "text_delta", text: "Done."}},
      {type: "content_block_stop", index: 0},
      {type: "message_delta", delta: {stop_reason: "end_turn", stop_sequence: null},
        usage: {output_tokens: 1}},
      {type: "message_stop"},
    ];
    return Promise.resolve(new Response(events.map(e =>
      `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""),
      {headers: {"content-type": "text/event-stream"}}));
  });
  return () => count;
}

describe("preprocess log rows", () => {
  it("traces a turn's input, agentStart, and settled around its reply, display-only", () =>
    runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
      const impl = instance.impl;
      const requests = answerDone();
      const chatId = await impl.newChat(env.TEST_USER.getByName(crypto.randomUUID()),
          {profile: USER, aiModel: MODEL}, "Hello", "auto");
      await impl.waitForAllAgentsToComplete();
      expect(requests()).toBe(1);

      const rows: AiChatMessage[] = [...impl.storage.chats.list()].filter(m => m.chatId === chatId);
      const traces = rows.filter(m => m.type === "preprocessLog");
      expect(traces.map(t => [t.type, t.stage, t.author.type])).toEqual([
        ["preprocessLog", "input", "user"],
        ["preprocessLog", "agentStart", "agent"],
        ["preprocessLog", "settled", "agent"],
      ]);
      // The input row traces the committed prompt; agentStart the model and context the pass
      // assembled; settled the outcome.
      expect(traces[0]).toMatchObject({detail: 'prompt: "Hello"'});
      expect(traces[1].detail).toMatch(/^model claude: \d+ history messages, \d+ tools$/);
      expect(traces[2]).toMatchObject({detail: "outcome: ok"});
      // Settled is the chat's last row; the reply is the last model-relevant one, and the
      // model's history never saw the traces (the model answered with no mention of them).
      expect(rows.at(-1)).toBe(traces[2]);
      expect(rows.filter(m => m.type !== "preprocessLog").at(-1))
          .toMatchObject({type: "message", message: "Done.", author: MODEL.profile});
      expect(impl.storage.chatMeta.get(chatId)?.activeAgent).toBeUndefined();
      vi.restoreAllMocks();
    }));

  it("traces nothing in a human-only chat: no turn starts, so no input rows", () =>
    runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
      const impl = instance.impl;
      const chatId = await impl.newChat(env.TEST_USER.getByName(crypto.randomUUID()),
          {profile: USER}, "First note", "auto");
      await impl.sendChatMessage(env.TEST_USER.getByName(crypto.randomUUID()),
          {profile: USER}, chatId, "Second note");
      const rows: AiChatMessage[] = [...impl.storage.chats.list()].filter(m => m.chatId === chatId);
      expect(rows.filter(m => m.type === "preprocessLog")).toEqual([]);
      expect(rows.map(m => m.type)).toEqual(["message", "message"]);
    }));

  it("posts no rows when WORKSHOP_PREPROCESS_LOG is off, and a deployment never sets it", () =>
    runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
      const impl = instance.impl;
      impl.env = { ...impl.env, WORKSHOP_PREPROCESS_LOG: "off" };
      const requests = answerDone();
      const chatId = await impl.newChat(env.TEST_USER.getByName(crypto.randomUUID()),
          {profile: USER, aiModel: MODEL}, "Hello", "auto");
      await impl.waitForAllAgentsToComplete();
      expect(requests()).toBe(1);

      const rows: AiChatMessage[] = [...impl.storage.chats.list()].filter(m => m.chatId === chatId);
      expect(rows.filter(m => m.type === "preprocessLog")).toEqual([]);
      expect(rows.map(m => m.type)).toEqual(["message", "message"]);
      vi.restoreAllMocks();
    }));

  it("follows WORKSHOP_ENVIRONMENT when the var is unset: a local instance traces, a deployment does not", () =>
    runInDurableObject(env.TEST_OVERSEER.getByName(crypto.randomUUID()), async instance => {
      const impl = instance.impl;
      // The pool sets no WORKSHOP_ENVIRONMENT (see vitest.config.ts), so an unset var is a
      // deployment's: no rows.
      impl.env = { ...impl.env, WORKSHOP_PREPROCESS_LOG: undefined };
      let chatId = await impl.newChat(env.TEST_USER.getByName(crypto.randomUUID()),
          {profile: USER, aiModel: MODEL}, "Hello", "auto");
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chats.list()].filter(m => m.chatId === chatId && m.type === "preprocessLog"))
          .toEqual([]);

      // The integration harness's WORKSHOP_ENVIRONMENT "test" without the var: the rows are on.
      impl.env = { ...impl.env, WORKSHOP_ENVIRONMENT: "test" };
      chatId = await impl.newChat(env.TEST_USER.getByName(crypto.randomUUID()),
          {profile: USER, aiModel: MODEL}, "Hello again", "auto");
      await impl.waitForAllAgentsToComplete();
      expect([...impl.storage.chats.list()].filter(m => m.chatId === chatId && m.type === "preprocessLog")
          .map(t => t.stage)).toEqual(["input", "agentStart", "settled"]);
      vi.restoreAllMocks();
    }));
});
