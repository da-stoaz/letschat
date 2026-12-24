import { expect, it } from 'vitest'
import { addSample, formatTimeLeft, transferRate, type ProgressSample } from './transferRate'

const measure = (points: [seconds: number, bytes: number][]) =>
  points.reduce<ProgressSample[]>((samples, [seconds, bytes]) => addSample(samples, { atMs: seconds * 1000, bytes }), [])

it('measures speed over recent samples only', () => {
  expect(transferRate(measure([[0, 0], [1, 500]]))).toBeNull()
  expect(transferRate(measure([[0, 0], [1, 100], [2, 200]]))).toBe(100)
  // A resumed upload starts at what is already stored; that is not speed.
  expect(transferRate(measure([[0, 5000], [2, 5200]]))).toBe(100)
  expect(transferRate(measure([[0, 0], [10, 10_000], [20, 11_000]]))).toBe(100)
})

it('drops to zero when nothing moves and starts over after a failed part', () => {
  expect(transferRate(measure([[0, 0], [5, 900], [10, 900], [15, 900], [20, 900]]))).toBe(0)
  expect(transferRate(measure([[0, 0], [3, 900], [4, 300]]))).toBeNull()
})

it('formats the time left', () => {
  expect([3, 41, 56, 61, 3599, 3601, 7200].map(formatTimeLeft)).toEqual(
    ['a few seconds left', '45 s left', '1 min left', '2 min left', '1 h left', '1 h 1 min left', '2 h left'])
})
