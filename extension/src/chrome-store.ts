/// <reference types="chrome" />
/** chrome.storage.local wrapped in the KeyValueStore the background core expects. */
import type { KeyValueStore } from './background-core.js';
import { parseReplyFor } from './shared.js';
import type { Failure, ReplyFor, Request } from './shared.js';

export const chromeStore: KeyValueStore = {
  get: (keys) => chrome.storage.local.get(keys),
  set: (items) => chrome.storage.local.set(items),
};

/** Promise wrapper around runtime.sendMessage that surfaces lastError and validates the reply shape. */
export function sendToBackground<R extends Request>(msg: R): Promise<ReplyFor<R> | Failure> {
  return new Promise((resolve, reject) => {
    try {
      chrome.runtime.sendMessage(msg, (reply: unknown) => {
        const err = chrome.runtime.lastError;
        if (err) {
          reject(new Error(err.message ?? 'extension messaging failed'));
          return;
        }
        const validated = parseReplyFor<R['type']>(msg.type, reply);
        if (!validated) {
          reject(new Error(reply === undefined ? 'no response' : 'unexpected reply from background'));
          return;
        }
        resolve(validated);
      });
    } catch (err) {
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
