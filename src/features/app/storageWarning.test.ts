import { describe, expect, it } from 'vitest'
import { shouldShow, usedPercent, warningLevel } from './storageWarning'

describe('storage warning', () => {
  it('warns from 90% and steps up at 95%', () => {
    expect(warningLevel(89, 100)).toBe(0)
    expect(warningLevel(90, 100)).toBe(90)
    expect(warningLevel(95, 100)).toBe(95)
    expect(warningLevel(120, 100)).toBe(95)
  })

  it('never warns without a limit or a count', () => {
    expect(warningLevel(1e12, 0)).toBe(0)
    expect(warningLevel(null, 100)).toBe(0)
  })

  it('comes back after dismissal only at a higher step', () => {
    expect(shouldShow(90, 0)).toBe(true)
    expect(shouldShow(90, 90)).toBe(false)
    expect(shouldShow(95, 90)).toBe(true)
    expect(shouldShow(95, 95)).toBe(false)
    expect(shouldShow(0, 0)).toBe(false)
  })

  it('rounds down and caps at 100', () => {
    expect(usedPercent(929, 1000)).toBe(92)
    expect(usedPercent(1500, 1000)).toBe(100)
  })
})
