// The one reader of a `codex exec --json` event log, shared by autobuild, /build-app, the bug hunt and the
// native runtime (moved from graphs/autobuild/tool/lib/codex.mjs, CP-09b).
import { existsSync, readFileSync } from 'node:fs'

// The sentences Codex starts a declined turn's error with. Only the first has been seen in a saved run; the others are in
// the installed program (codex-cli 0.177.4).
const DECLINED = [
  'This content was flagged for possible cybersecurity risk.',
  'This request has been flagged for possible cybersecurity risk.',
  'This content was flagged for possible biological risk.',
  'This request has been flagged for possible biological risk.',
  "Invalid prompt: we've limited access to this content for safety reasons.",
]

/** Whether the message of a top-level `error` or `turn.failed` event says the provider declined the work. */
export const isDeclineMessage = message => typeof message === 'string' && DECLINED.some(sentence => message.startsWith(sentence))

/** Normalize only protocol events, never text inside a tool result or assistant message. */
export function readCodexResult(file) {
  if (!existsSync(file)) return null;
  let result = null;
  let providerRefusal;
  let lineNumber = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    lineNumber++;
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (!event || typeof event !== 'object') continue;
    const message = event.type === 'error' ? event.message : event.type === 'turn.failed' ? event.error?.message : null;
    if (!providerRefusal && isDeclineMessage(message)) {
      providerRefusal = { kind: 'provider_refusal', retryable: false, event: event.type, line: lineNumber };
    }
    if (event.type === "turn.completed") result = { subtype: "success", is_error: false, num_turns: 1, usage: event.usage };
    if (event.type === "turn.failed" || event.type === "error") {
      result = { subtype: "error_during_execution", is_error: true, result: event.error?.message ?? event.message ?? "Codex failed" };
    }
  }
  if (providerRefusal) return { ...result, subtype: 'error_during_execution', is_error: true,
    result: 'Provider declined this work; automatic retry is blocked.', providerRefusal };
  return result;
}
