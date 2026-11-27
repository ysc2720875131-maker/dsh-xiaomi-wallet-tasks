import assert from 'node:assert/strict'
import test from 'node:test'
import { shouldTrigger, validateDailyTime, validateTimeZone, zonedParts } from '../lib/time.js'

const base = {
  dailyTime: '08:00',
  timeZone: 'Asia/Shanghai',
  catchUp: true,
  lastAttemptDate: null,
}

test('按指定时区判断每日触发时间', () => {
  const atEight = new Date('2026-11-27T00:00:00.000Z')
  assert.deepEqual(zonedParts(atEight, base.timeZone), {
    date: '2026-11-27', time: '08:00', second: '00',
  })
  assert.equal(shouldTrigger(atEight, base), true)
  assert.equal(shouldTrigger(new Date('2026-11-26T23:59:59.000Z'), base), false)
})

test('补跑可配置，且当天不会重复触发', () => {
  const afterEight = new Date('2026-11-27T02:30:00.000Z')
  assert.equal(shouldTrigger(afterEight, base), true)
  assert.equal(shouldTrigger(afterEight, { ...base, catchUp: false }), false)
  assert.equal(shouldTrigger(afterEight, { ...base, lastAttemptDate: '2026-11-27' }), false)
})

test('拒绝无效时间和时区', () => {
  assert.throws(() => validateDailyTime('24:00'))
  assert.throws(() => validateDailyTime('8:00'))
  assert.equal(validateDailyTime('23:59'), '23:59')
  assert.equal(validateTimeZone('Asia/Shanghai'), 'Asia/Shanghai')
  assert.throws(() => validateTimeZone('Mars/Olympus'))
})
