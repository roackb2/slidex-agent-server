import assert from "node:assert/strict";
import test from "node:test";
import {
  ChatSessionAlreadyExistsError,
  ChatSessionRevisionConflictError,
  InvalidChatSessionCursorError,
  type ChatSession
} from "@roackb2/heddle";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SupabaseChatSessionRepository } from "./supabaseChatSessionRepository.js";
import { InMemoryAgentSessionDatabase } from "./inMemoryAgentSessionDatabase.js";


test("round-trips complete Heddle records without crossing the verified user boundary", async () => {
  const database = new InMemoryAgentSessionDatabase();
  const userA = repository(database, "00000000-0000-0000-0000-00000000000a");
  const userB = repository(database, "00000000-0000-0000-0000-00000000000b");
  const original = session("session-a", {
    workspaceId: "presentation-a",
    retention: "reusable",
    model: "gpt-5.4",
    reasoningEffort: "medium",
    context: {
      estimatedHistoryTokens: 42,
      archive: { count: 1, currentSummaryPath: "summary.md" }
    },
    archives: [{
      id: "archive-a",
      path: "archive-a.json",
      summaryPath: "archive-a.md",
      messageCount: 2,
      createdAt: "2026-07-16T00:01:00.000Z"
    }]
  });

  assert.deepEqual(await userA.create(original), { session: original, revision: 1 });
  assert.deepEqual(await userA.read(original.id), { session: original, revision: 1 });
  assert.equal(await userB.read(original.id), undefined);
  assert.equal(await userB.update({ session: original, expectedRevision: 1 }), undefined);
  assert.equal(await userB.delete({ sessionId: original.id, expectedRevision: 1 }), false);
  await assert.rejects(
    userA.create(original),
    ChatSessionAlreadyExistsError
  );
  assert.equal(database.unscopedQueryCount, 0);
});

test("uses atomic expected revisions for update and delete", async () => {
  const database = new InMemoryAgentSessionDatabase();
  const sessions = repository(database, "00000000-0000-0000-0000-00000000000a");
  const original = session("cas-session");
  await sessions.create(original);

  const updated = {
    ...original,
    name: "Updated session",
    updatedAt: "2026-07-16T00:05:00.000Z"
  };
  assert.deepEqual(
    await sessions.update({ session: updated, expectedRevision: 1 }),
    { session: updated, revision: 2 }
  );
  await assert.rejects(
    sessions.update({ session: original, expectedRevision: 1 }),
    ChatSessionRevisionConflictError
  );
  await assert.rejects(
    sessions.delete({ sessionId: original.id, expectedRevision: 1 }),
    ChatSessionRevisionConflictError
  );
  assert.equal(
    await sessions.delete({ sessionId: original.id, expectedRevision: 2 }),
    true
  );
  assert.equal(
    await sessions.delete({ sessionId: original.id, expectedRevision: 2 }),
    false
  );
});

test("lists with Heddle's stable order, opaque cursor, and catalog filters", async () => {
  const database = new InMemoryAgentSessionDatabase();
  const sessions = repository(database, "00000000-0000-0000-0000-00000000000a");
  await Promise.all([
    sessions.create(session("pinned-a", {
      pinned: true,
      workspaceId: "presentation-a",
      updatedAt: "2026-07-16T00:05:00.000Z"
    })),
    sessions.create(session("pinned-b", {
      pinned: true,
      workspaceId: "presentation-a",
      updatedAt: "2026-07-16T00:04:00.000Z"
    })),
    sessions.create(session("recent", {
      workspaceId: "presentation-a",
      updatedAt: "2026-07-16T00:06:00.000Z"
    })),
    sessions.create(session("same-a", {
      workspaceId: "presentation-b",
      updatedAt: "2026-07-16T00:03:00.000Z"
    })),
    sessions.create(session("same-b", {
      workspaceId: "presentation-b",
      updatedAt: "2026-07-16T00:03:00.000Z",
      archivedAt: "2026-07-16T00:07:00.000Z"
    }))
  ]);

  const first = await sessions.list({ limit: 2 });
  assert.deepEqual(first.items.map(({ id }) => id), ["pinned-a", "pinned-b"]);
  assert.ok(first.nextCursor);
  const second = await sessions.list({ limit: 2, cursor: first.nextCursor });
  assert.deepEqual(second.items.map(({ id }) => id), ["recent", "same-a"]);
  assert.ok(second.nextCursor);
  const third = await sessions.list({ limit: 2, cursor: second.nextCursor });
  assert.deepEqual(third.items.map(({ id }) => id), ["same-b"]);
  assert.equal(third.nextCursor, undefined);

  assert.deepEqual(
    (await sessions.list({
      limit: 10,
      workspaceId: "presentation-a",
      archived: false
    })).items.map(({ id }) => id),
    ["pinned-a", "pinned-b", "recent"]
  );
  assert.deepEqual(
    (await sessions.list({ limit: 10, archived: true })).items.map(({ id }) => id),
    ["same-b"]
  );
  await assert.rejects(
    sessions.list({ limit: 2, cursor: "not-a-cursor" }),
    InvalidChatSessionCursorError
  );
});

function repository(
  database: InMemoryAgentSessionDatabase,
  userId: string
): SupabaseChatSessionRepository {
  return new SupabaseChatSessionRepository(
    database as unknown as SupabaseClient,
    userId
  );
}

function session(
  id: string,
  overrides: Partial<ChatSession> = {}
): ChatSession {
  return {
    id,
    name: `Session ${id}`,
    pinned: false,
    history: [
      { role: "user", content: "Create a durable deck" },
      { role: "assistant", content: "The deck is ready." }
    ],
    messages: [
      { id: `${id}-user`, role: "user", text: "Create a durable deck" },
      { id: `${id}-assistant`, role: "assistant", text: "The deck is ready." }
    ],
    turns: [{
      id: `${id}-turn`,
      prompt: "Create a durable deck",
      outcome: "done",
      summary: "The deck is ready.",
      steps: 2,
      traceFile: `${id}.jsonl`,
      events: ["turn.completed"]
    }],
    createdAt: "2026-07-16T00:00:00.000Z",
    updatedAt: "2026-07-16T00:01:00.000Z",
    queuedPrompts: [{
      id: `${id}-queued`,
      prompt: "Tighten the conclusion",
      createdAt: "2026-07-16T00:01:00.000Z",
      updatedAt: "2026-07-16T00:01:00.000Z"
    }],
    ...overrides
  };
}
