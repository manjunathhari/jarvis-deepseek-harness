/**
 * Dan's phone_* tools, phase 1 (docs/phone-hands.md): thin DSH wrappers around PhoneHands
 * (phone-hands.ts). Looking only: no tapping, typing or paying.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { PhoneHands } from './phone-hands.ts'

const output = {
  schema: {
    type: 'object', additionalProperties: false,
    properties: {
      ok: { type: 'boolean', required: true },
      message: { type: 'string', required: true },
    },
  },
  render: (_args: unknown, value: { ok: boolean; message: string }) => [{ type: 'text' as const, text: value.message }],
} as const

export const PHONE_TOOL_NAMES = ['phone_apps', 'phone_look', 'phone_open'] as const

export function registerPhoneTools(ctx: Context, phone: PhoneHands): void {
  // One phone job at a time: an open and the look after it must not interleave with another.
  let tail: Promise<unknown> = Promise.resolve()
  const one = <T>(job: () => Promise<T> | T): Promise<T> => {
    const run = tail.then(job, job)
    tail = run.catch(() => undefined)
    return run
  }
  ctx.tools.register(defineTool({
    name: 'phone_apps',
    description: 'List "Dan\'s apps": the apps the user put in Dan\'s folder on their Android phone. '
      + 'Dan may read only these apps\' screens. Free, no card.',
    parameters: {},
    output,
    async execute(_args, exec) { return await one(() => phone.listApps(exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_look',
    description: 'Read the screen of the app in front on the user\'s phone: its buttons, fields and text, '
      + 'only when that app is in Dan\'s apps. The phone must be unlocked. Free, no card. '
      + 'Looking only for now: Dan cannot tap, type or pay on the phone yet. '
      + 'Use it only when the user asks about what an app on their phone shows or names one of Dan\'s apps. '
      + 'Not for questions about Dan himself or the Dan app (what is new, settings, how Dan works): answer those from what Dan knows.',
    parameters: { app: { type: 'string', description: 'Only if this app (from Dan\'s apps) is in front.' } },
    output,
    async execute(args, exec) { return await one(() => phone.look(args.app, exec.signal)) },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_open',
    description: 'Bring an app from Dan\'s apps to the front on the user\'s phone and read its screen. '
      + 'Use it only when the user asked for something in that app; it takes over their screen. The phone must be unlocked.',
    parameters: { app: { type: 'string', required: true, description: 'The app\'s name as phone_apps lists it, e.g. "Rapido".' } },
    output,
    async execute(args, exec) { return await one(() => phone.open(args.app, exec.signal)) },
  }))
}
