import type { ConversationContentInput } from '../contracts/conversation';

export type ConversationImageInput = Omit<ConversationContentInput, 'offset'>;

/** Bound the complete ASCII data URL before converting stored bytes to a string. */
export function conversationImageUrl(value: string | Buffer): string {
  if (value.length > 24 * 1024 * 1024) throw new Error('Conversation image exceeds 24 MiB.');
  const url = value.toString();
  if (!/^data:image\/(?:avif|bmp|gif|heic|heif|jpe?g|png|webp);base64,[a-z\d+/]+={0,2}$/i.test(url)) {
    throw new Error('Invalid conversation image data.');
  }
  return url;
}
