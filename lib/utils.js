const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,63}$/

export function normalizeAccountId(value) {
  const accountId = String(value ?? '').trim()
  if (accountId === '') return ''
  if (!ACCOUNT_ID_PATTERN.test(accountId)) {
    throw new Error('account_id 只能包含字母、数字、下划线和连字符，且不能以连字符开头，长度 1–64。')
  }
  return accountId
}

export function buildManagerArgs({ accountId = '', statusOnly = false } = {}) {
  const normalized = normalizeAccountId(accountId)
  const args = ['xmqb_manager.py', 'run']
  if (normalized) args.push(normalized)
  if (statusOnly) args.push('--status')
  return args
}

export function tail(text, maxChars = 6000) {
  const value = String(text ?? '')
  if (value.length <= maxChars) return value
  return `……（已截断，完整内容见日志文件）\n${value.slice(-maxChars)}`
}

export function redactSecrets(value) {
  let text = String(value ?? '')
  const names = '(?:cUserId|jrairstar_serviceToken|serviceToken|jrairstar_ph|jrairstar_slh|passToken)'
  text = text.replace(
    new RegExp(`(${names})(\\s*[=:]\\s*)([^;\\s,@]+)`, 'gi'),
    '$1$2[REDACTED]',
  )
  text = text.replace(
    new RegExp(`(["']?${names}["']?\\s*:\\s*["'])(.*?)(["'])`, 'gi'),
    '$1[REDACTED]$3',
  )
  return text
}

export function errorMessage(error) {
  return error instanceof Error ? error.message : String(error)
}
