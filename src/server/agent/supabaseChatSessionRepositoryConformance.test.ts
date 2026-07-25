import test from "node:test";
import {
  ChatSessionRepositoryConformance,
  type ChatSessionRepositoryConformanceHarness
} from "@roackb2/heddle";
import type { SupabaseClient } from "@supabase/supabase-js";
import { SupabaseChatSessionRepository } from "./supabaseChatSessionRepository.js";
import { InMemoryAgentSessionDatabase } from "./inMemoryAgentSessionDatabase.js";

/**
 * Certifies the Supabase session adapter against Heddle's own contract suite.
 *
 * Heddle owns the correctness matrix here so this adapter does not maintain a
 * second, subtly different one. Scope maps to the verified user boundary, which
 * is the isolation this adapter is responsible for.
 *
 * The in-memory database stands in for PostgREST. It applies the documented
 * canonical order with binary collation; whether a deployed column uses a
 * matching collation is a schema concern, not an adapter concern.
 */
const databases = new Map<string, InMemoryAgentSessionDatabase>();

function databaseFor(scopeId: string): InMemoryAgentSessionDatabase {
  const existing = databases.get(scopeId);
  if (existing) {
    return existing;
  }
  const created = new InMemoryAgentSessionDatabase();
  databases.set(scopeId, created);
  return created;
}

const harness: ChatSessionRepositoryConformanceHarness = {
  createRepository: (scopeId) => new SupabaseChatSessionRepository(
    databaseFor(scopeId) as unknown as SupabaseClient,
    `user-${scopeId}`
  ),
  cleanupScope: (scopeId) => {
    databases.delete(scopeId);
  },
  corruptSessionRecord: ({ scopeId, sessionId }) => {
    const row = databaseFor(scopeId).rows.get(sessionId);
    if (!row) {
      throw new Error(`Cannot corrupt missing test session: ${sessionId}`);
    }
    row.record = { id: sessionId, name: 42 };
  }
};

for (const scenario of ChatSessionRepositoryConformance.createScenarios(harness)) {
  test(`session repository conformance: ${scenario.name}`, async () => {
    await scenario.run();
  });
}
