export function validateDailyTime(value) {
  const match = /^(\d{2}):(\d{2})$/.exec(String(value))
  if (!match || Number(match[1]) > 23 || Number(match[2]) > 59) {
    throw new Error('dailyTime 必须是 00:00–23:59 之间的 HH:mm。')
  }
  return String(value)
}

export function validateTimeZone(value) {
  const timeZone = String(value || '').trim()
  if (!timeZone) throw new Error('timeZone 不能为空。')
  try {
    new Intl.DateTimeFormat('zh-CN', { timeZone }).format(new Date())
  } catch {
    throw new Error(`无效 IANA 时区：${timeZone}`)
  }
  return timeZone
}

export function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date)
  const values = Object.fromEntries(parts.map(part => [part.type, part.value]))
  return {
    date: `${values.year}-${values.month}-${values.day}`,
    time: `${values.hour}:${values.minute}`,
    second: values.second,
  }
}

export function shouldTrigger(date, { dailyTime, timeZone, catchUp, lastAttemptDate }) {
  const current = zonedParts(date, timeZone)
  if (current.date === lastAttemptDate || current.time < dailyTime) return false
  return current.time === dailyTime || catchUp
}

export function compactLocalStamp(date, timeZone) {
  const current = zonedParts(date, timeZone)
  return `${current.date.replaceAll('-', '')}-${current.time.replace(':', '')}${current.second}`
}
