/** Thrown when the selected provider does not offer an operation. Check `getCapabilities` first to avoid it. */
export class HarnessUnsupportedError extends Error {
  readonly code = 'unsupported' as const;
  constructor(readonly operation: string) {
    super(`${operation} is unavailable for this provider.`);
    this.name = 'HarnessUnsupportedError';
  }
}

/** The provider confirmed that the stored conversation is absent. */
export class ConversationNotFoundError extends Error {
  readonly code = 'CONVERSATION_NOT_FOUND' as const;
  constructor() {
    super('Conversation no longer available.');
    this.name = 'ConversationNotFoundError';
  }
}
