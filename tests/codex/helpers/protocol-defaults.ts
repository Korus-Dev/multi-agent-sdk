// Keep fixtures structurally valid against both the pinned and sibling Codex schemas.
// The generated frame types at each call site still check the complete payload.
export const agentMessageDefaults = { memoryCitation: null, moderation: null, delivery: null, questions: null };
export const accountReadDefaults = { workspaceRouting: null, userId: null, requiresOpenaiAuth: true };
export const accountUpdateDefaults = { reason: null };
export const mcpEnvironment = { environmentId: null };
export const turnDefaults = { rootTurnId: null, clientTurnId: null };
