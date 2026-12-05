/**
 * Canonical server-side secret redactor (one implementation shared across the entire admin server).
 *
 * Keeps linear-time (ReDoS-safe) parity with `evals/harbor/cap_harbor/integrity.py`'s `SECRET`
 * regex plus assistant header/quoted-value assignments so neither the assistant nor `/review`
 * duplicates secret patterns.
 */

const DATABRICKS_TOKEN_RE = /\b(?:dapi|dkea|dose)[A-Za-z0-9_-]{6,}\b/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const AWS_KEY_RE = /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g;
const GITHUB_TOKEN_RE = /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9_]{16,})\b/g;
const API_KEY_PREFIX_RE = /\bsk-(?:ant-[A-Za-z0-9_-]{16,}|[A-Za-z0-9_-]{20,})\b/g;
const PEM_PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]{0,32}PRIVATE KEY-----/g;
const JDBC_PASSWORD_RE = /(jdbc:[^\s"']*?(?:password|pwd)=)[^\s&;"']+/gi;
const DB_URI_CRED_RE = /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp|mssql):\/\/)[^\s:@/"']+:[^\s@/"']+@/gi;
const KV_SECRET_RE =
  /\b(token|secret|access_token|refresh_token|api_key|api-key|client_secret|password|passwd|x-forwarded-access-token)\s*([=:])\s*(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&"'<>]+)/gi;

export function redactSecrets(input: string, placeholder = '[REDACTED]'): string {
  if (!input) return '';
  return input
    .replace(DATABRICKS_TOKEN_RE, placeholder)
    .replace(BEARER_TOKEN_RE, `Bearer ${placeholder}`)
    .replace(AWS_KEY_RE, placeholder)
    .replace(GITHUB_TOKEN_RE, placeholder)
    .replace(API_KEY_PREFIX_RE, placeholder)
    .replace(PEM_PRIVATE_KEY_RE, placeholder)
    .replace(JDBC_PASSWORD_RE, (_match, prefix: string) => `${prefix}${placeholder}`)
    .replace(DB_URI_CRED_RE, (_match, scheme: string) => `${scheme}${placeholder}@`)
    .replace(KV_SECRET_RE, (_match, key: string, sep: string) => `${key}${sep}${placeholder}`);
}
