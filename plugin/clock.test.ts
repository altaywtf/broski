import { expect, test } from "bun:test"
import { ServiceClock } from "./service"

const t = 1_900_000_000_000
const date = (time: number) => new Headers({ date: new Date(time).toUTCString() })
const connection = new AbortController().signal

test("cached dates cannot promote a cancellation before enrollment", () => {
  const clock = new ServiceClock()
  clock.sample(date(t - 1000), t + 100, t + 200, connection)
  expect(clock.compare(t - 50, t)).toBe("unknown")
  expect(clock.compare(t + 899, t)).toBe("unknown")
  expect(clock.compare(t + 900, t)).toBe("after")
  clock.sample(date(t), t + 300, t + 500, connection)
  // The opening response limits the upper bound; the closing one limits the lower.
  expect(clock.compare(t - 501, t)).toBe("before")
  expect(clock.compare(t - 500, t)).toBe("unknown")
  expect(clock.compare(t + 900, t)).toBe("after")
})

test("a failed sample invalidates the whole inspection", () => {
  for (const [headers, received] of [
    [new Headers(), t], [new Headers({ date: "invalid" }), t],
    [new Headers({ date: new Date(t).toUTCString(), age: "1" }), t],
    [date(t), t - 1], [date(t + 3000), t],
  ] as const) {
    const clock = new ServiceClock()
    clock.sample(date(t), t, t, connection)
    clock.sample(headers, t, received, connection)
    clock.sample(date(t), t, t, connection)
    expect(clock.reason).toContain("clock")
    expect(clock.compare(t + 10000, t)).toBe("unknown")
  }
})

test("a closed or replaced connection cannot finish an inspection", () => {
  const closed = new AbortController()
  for (const replace of [true, false]) {
    const clock = new ServiceClock()
    clock.sample(date(t), t, t, closed.signal)
    expect(clock.reason).toBe("")
    if (replace) clock.sample(date(t), t, t, connection)
    else closed.abort()
    expect(clock.reason).toContain("connection")
  }
})
