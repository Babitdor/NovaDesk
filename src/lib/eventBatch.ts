import type { AgentEvent } from './events'

export function batchAgentEvents(deliver: (event: AgentEvent) => void, schedule: (flush: () => void) => void) {
  let queued: Extract<AgentEvent, { type:'messageDelta' | 'messagePreview' | 'finalAnswerDelta' | 'reasoningDelta' }> | null = null
  let scheduled = false
  const flush = () => {
    scheduled = false
    const event = queued
    queued = null
    if (event) deliver(event)
  }
  return (event: AgentEvent) => {
    if (event.type !== 'reasoningDelta' && event.type !== 'messageDelta' && event.type !== 'messagePreview' && event.type !== 'finalAnswerDelta') {
      flush()
      deliver(event)
      return
    }
    if (queued && queued.type !== event.type) flush()
    queued = queued ? { ...queued, text:queued.text + event.text } : { ...event }
    if (!scheduled) { scheduled = true; schedule(flush) }
  }
}

/// Runs `flush` on the next frame, or after `ms` if no frame comes. A hidden or
/// minimised window pauses animation frames, and a batch waiting on one would
/// hold the transcript, the approval card and read-aloud until the window is
/// shown again; the timer is the floor, the frame is the usual path.
export function frameOrTimeout(flush: () => void, ms = 100) {
  let done = false
  const run = () => {
    if (done) return
    done = true
    clearTimeout(timer)
    cancelAnimationFrame(frame)
    flush()
  }
  const frame = requestAnimationFrame(run)
  const timer = setTimeout(run, ms)
}
