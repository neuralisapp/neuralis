/**
 * The host's scope-EXACT token store for the outbound MCP client — the ONE
 * implementation of `McpTokenStorePort` over the encrypted CredentialStore.
 *
 * - The hardened `mcp.<stem>.<field>` id shape is enforced on every operation
 *   (its OWN predicate, never the channel one); there is NO cascade between
 *   scopes — the caller names the exact address its row's level derives.
 * - Every read passes the credential-use gate on behalf of the ACTUAL caller
 *   (`actor`), and a read of a shared account (`projects/…`, `agents/…`) books
 *   an `mcp.credential_read` audit row naming that caller.
 * - Every mutation is audited. Scope AUTHORITY stays at the feature-gated
 *   call sites (flow initiation + the captured-flow callback) — never widen the
 *   call surface.
 */
import { isMcpBookkeepingCredentialId, isMcpSelfScopeCredentialId } from '@neuralis/package-system/contracts';
import type { McpCredentialActor, McpCredentialScopeRef, McpTokenStorePort } from '@neuralis/package-system/contracts';
import type { CredentialUseGate } from './credentialUseGate';

/** The CredentialStore methods the port reaches — one read/write/delete per scope kind. */
export type McpCredentialStoreSlice = {
  readUser(userId: string, credentialId: string): Promise<string | undefined>;
  read(projectId: string, credentialId: string): Promise<string | undefined>;
  readAgent(projectId: string, agentId: string, credentialId: string): Promise<string | undefined>;
  readGlobal(credentialId: string): Promise<string | undefined>;
  writeUser(userId: string, credentialId: string, plaintext: string): Promise<void>;
  write(projectId: string, credentialId: string, plaintext: string): Promise<void>;
  writeAgent(projectId: string, agentId: string, credentialId: string, plaintext: string): Promise<void>;
  writeGlobal(credentialId: string, plaintext: string): Promise<void>;
  deleteUser(userId: string, credentialId: string): Promise<boolean>;
  delete(projectId: string, credentialId: string): Promise<boolean>;
  deleteAgent(projectId: string, agentId: string, credentialId: string): Promise<boolean>;
  deleteGlobal(credentialId: string): Promise<boolean>;
};

export function createMcpTokenStore(deps: {
  store: () => McpCredentialStoreSlice;
  gatedCredentialRead: CredentialUseGate['gatedRead'];
  onAuditEvent: (event: { action: string; userId: string; target?: string; details?: Record<string, unknown> }) => void;
}): McpTokenStorePort {
  const { gatedCredentialRead, onAuditEvent } = deps;
const mcpScopeAddress = (scope: McpCredentialScopeRef): string => {
  switch (scope.kind) {
    case 'user': return `users/${scope.userId}`;
    case 'project': return `projects/${scope.projectId}`;
    case 'agent': return `agents/${scope.projectId}/${scope.agentId}`;
    case 'global': return 'global';
    default: { const never: never = scope; throw new Error(`unknown mcp scope ${String(never)}`); }
  }
};
const assertMcpCredentialId = (credentialId: string): void => {
  if (!isMcpSelfScopeCredentialId(credentialId)) {
    throw Object.assign(new Error(`mcp credential id not allowed: ${credentialId}`), {
      code: 'credential_id_not_allowed',
    });
  }
};
const readMcpAt = (scope: McpCredentialScopeRef, credentialId: string): Promise<string | undefined> => {
  const store = deps.store();
  switch (scope.kind) {
    case 'user': return store.readUser(scope.userId, credentialId);
    case 'project': return store.read(scope.projectId, credentialId);
    case 'agent': return store.readAgent(scope.projectId, scope.agentId, credentialId);
    case 'global': return store.readGlobal(credentialId);
    default: { const never: never = scope; throw new Error(`unknown mcp scope ${String(never)}`); }
  }
};
// The use gate books the ACTUAL caller, never the scope's holder: a shared
// account (projects/…, agents/…) is read for whoever streams, and its read
// leaves an audit row naming that person.
const mcpReadAttribution = (scope: McpCredentialScopeRef, actor: McpCredentialActor): { scopeKey: string; userId: string } => ({
  scopeKey: mcpScopeAddress(scope),
  userId: actor.userId,
});
const auditSharedMcpRead = (scope: McpCredentialScopeRef, credentialId: string, actor: McpCredentialActor): void => {
  if (scope.kind === 'user') return;
  onAuditEvent({
    action: 'mcp.credential_read',
    userId: actor.userId,
    target: credentialId,
    details: { scope: mcpScopeAddress(scope), account: 'shared' },
  });
};
const port: McpTokenStorePort = {
  async readScoped(scope, credentialId, actor) {
    assertMcpCredentialId(credentialId);
    // Use-limit gate: sidecar env/token reads never traverse the resolver,
    // so this is their (grant-time) counting point — without it the
    // "MCP-sidecar secrets count at grant time" statement would be false.
    return gatedCredentialRead(credentialId, mcpReadAttribution(scope, actor), async () => {
      const value = await readMcpAt(scope, credentialId);
      if (value !== undefined) auditSharedMcpRead(scope, credentialId, actor);
      return value;
    });
  },
  // ONE use: the first id is gated and counted; the rest are non-secret
  // bookkeeping read under its verdict (a token and its row binding are one
  // resolve, never two uses of the limit budget).
  async readScopedMany(scope, credentialIds, actor) {
    const [primary, ...bookkeeping] = credentialIds;
    if (!primary) return [];
    assertMcpCredentialId(primary);
    if (bookkeeping.some((id) => !isMcpBookkeepingCredentialId(id))) {
      throw Object.assign(new Error('mcp credential read: only bookkeeping fields ride a counted read'), {
        code: 'credential_id_not_allowed',
      });
    }
    let allowed = false;
    const first = await gatedCredentialRead(primary, mcpReadAttribution(scope, actor), async () => {
      allowed = true;
      const value = await readMcpAt(scope, primary);
      if (value !== undefined) auditSharedMcpRead(scope, primary, actor);
      return value;
    });
    if (!allowed) return credentialIds.map(() => undefined);
    return [first, ...(await Promise.all(bookkeeping.map((id) => readMcpAt(scope, id))))];
  },
  // A status read: no use gate, no audit — it answers `stored` and the
  // bookkeeping values only, so nothing it returns can authenticate.
  async peekScoped(scope, credentialIds) {
    for (const id of credentialIds) assertMcpCredentialId(id);
    return Promise.all(credentialIds.map(async (id) => {
      const value = await readMcpAt(scope, id);
      if (value === undefined) return { stored: false };
      return isMcpBookkeepingCredentialId(id) ? { stored: true, bookkeeping: value } : { stored: true };
    }));
  },
  async writeScoped(scope, credentialId, value, actorUserId) {
    assertMcpCredentialId(credentialId);
    if (typeof value !== 'string' || !value.trim() || value.length > 16384) {
      throw Object.assign(new Error('invalid credential value'), { code: 'invalid_value' });
    }
    const store = deps.store();
    switch (scope.kind) {
      case 'user': await store.writeUser(scope.userId, credentialId, value.trim()); break;
      case 'project': await store.write(scope.projectId, credentialId, value.trim()); break;
      case 'agent': await store.writeAgent(scope.projectId, scope.agentId, credentialId, value.trim()); break;
      case 'global': await store.writeGlobal(credentialId, value.trim()); break;
      default: { const never: never = scope; throw new Error(`unknown mcp scope ${String(never)}`); }
    }
    onAuditEvent({
      action: 'mcp.credential_write',
      userId: actorUserId,
      target: credentialId,
      details: { scope: mcpScopeAddress(scope) },
    });
  },
  async deleteScoped(scope, credentialId, actorUserId) {
    assertMcpCredentialId(credentialId);
    const store = deps.store();
    let deleted: boolean;
    switch (scope.kind) {
      case 'user': deleted = await store.deleteUser(scope.userId, credentialId); break;
      case 'project': deleted = await store.delete(scope.projectId, credentialId); break;
      case 'agent': deleted = await store.deleteAgent(scope.projectId, scope.agentId, credentialId); break;
      case 'global': deleted = await store.deleteGlobal(credentialId); break;
      default: { const never: never = scope; throw new Error(`unknown mcp scope ${String(never)}`); }
    }
    if (deleted) {
      onAuditEvent({
        action: 'mcp.credential_delete',
        userId: actorUserId,
        target: credentialId,
        details: { scope: mcpScopeAddress(scope) },
      });
    }
    return deleted;
  },
};
  return port;
}
