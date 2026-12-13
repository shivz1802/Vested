/** Secrets must never reach the model, the UI, or stored AI output. */
const PATTERNS: [RegExp, string][] = [
  [/\b(?:sk|rk|pk)_(?:test|live)_[A-Za-z0-9]{8,}/g, '[REDACTED_STRIPE_KEY]'],
  [/\bwhsec_[A-Za-z0-9]{8,}/g, '[REDACTED_WEBHOOK_SECRET]'],
  [/\bsk-ant-[A-Za-z0-9_-]{8,}/g, '[REDACTED_API_KEY]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[REDACTED_AWS_KEY]'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '[REDACTED_GITHUB_TOKEN]'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g, '[REDACTED_JWT]'],
  [/(postgres(?:ql)?:\/\/[^:\s]+:)[^@\s]+@/g, '$1[REDACTED]@'],
  [/((?:password|passwd|secret|api[_-]?key|token)\s*[=:]\s*)["']?[^\s"',;]{6,}/gi, '$1[REDACTED]'],
];
export function redactSecrets(s: string): { text: string; count: number } {
  let count = 0, text = s;
  for (const [re, rep] of PATTERNS) { text = text.replace(re, (m, ...g) => { count++; return rep.replace('$1', typeof g[0] === 'string' ? g[0] : ''); }); }
  return { text, count };
}
export const redactDeep = <T>(v: T): T => JSON.parse(redactSecrets(JSON.stringify(v)).text);
