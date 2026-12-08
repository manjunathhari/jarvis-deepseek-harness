// Waiting for the device's window.ack, per window, oldest first: the app answers one window's
// frames in order. A list, not one slot: two overlapping commands for the same window (a tile
// reset while the room is still opening) used to overwrite each other, and the first then
// never settled, so Dan's reply hung forever (2026-12-08).

export interface AckResult { ok: boolean; error?: string }

export class WindowAcks {
  private readonly waiting = new Map<string, Array<(r: AckResult) => void>>()

  /** Wait for the next ack for this window; settles with a timeout error if none comes. */
  wait(windowId: string, timeoutMs: number): { done: Promise<AckResult>; drop: () => void } {
    let mine: (r: AckResult) => void = () => {}
    const done = new Promise<AckResult>((resolve) => {
      mine = resolve
      this.waiting.set(windowId, [...(this.waiting.get(windowId) ?? []), resolve])
      setTimeout(() => {
        if (this.remove(windowId, resolve)) resolve({ ok: false, error: 'the PC did not answer in time' })
      }, timeoutMs).unref()
    })
    return { done, drop: () => { this.remove(windowId, mine) } }
  }

  /** An ack from the device: it answers the oldest command still waiting for that window. */
  answer(windowId: string, result: AckResult): boolean {
    const first = this.waiting.get(windowId)?.[0]
    if (first === undefined) return false
    this.remove(windowId, first)
    first(result)
    return true
  }

  pending(windowId: string): number {
    return this.waiting.get(windowId)?.length ?? 0
  }

  private remove(windowId: string, fn: (r: AckResult) => void): boolean {
    const list = this.waiting.get(windowId)
    const i = list?.indexOf(fn) ?? -1
    if (list === undefined || i < 0) return false
    list.splice(i, 1)
    if (list.length === 0) this.waiting.delete(windowId)
    return true
  }
}
