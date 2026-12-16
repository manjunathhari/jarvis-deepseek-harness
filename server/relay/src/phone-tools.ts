/**
 * Dan's phone_* tools (docs/phone-hands.md): thin DSH wrappers around PhoneHands
 * (phone-hands.ts). Phase 2: look, open, and phone_do (tap, type, scroll, back), never a final
 * button (book, pay, order, cancel, send, sign in) and never a password or code.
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

export const PHONE_TOOL_NAMES = ['phone_apps', 'phone_look', 'phone_open', 'phone_do'] as const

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
      + 'Each item has a number (#n) for phone_do. '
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

  ctx.tools.register(defineTool({
    name: 'phone_do',
    description: 'One step in the app Dan last looked at on the user\'s phone (phone_look or phone_open, in the last minute): '
      + 'tap an item, type into a box, scroll, or go back. Name the item by its number (#n) from that look; '
      + 'every step answers with the new screen and new numbers. Only for what the user asked for in that app. '
      + 'Type only words the user gave or that plainly follow from the ask (a place, a search). '
      + 'Never a button that books, pays, orders, cancels, sends, signs in or verifies: the phone refuses those, '
      + 'so tell the user what it says (and the price) and ask them to tap it. Never type passwords, PINs, codes or card numbers. Free, no card.',
    parameters: {
      action: { type: 'string', required: true, enum: ['tap', 'type', 'scroll', 'back'] },
      item: { type: 'number', description: 'The item\'s number (#n) from the last look. Needed for tap and type; for scroll, the list to scroll (default: the first one).' },
      text: { type: 'string', description: 'For type: the words, one line, at most 200 characters. They replace what the box holds.' },
      dir: { type: 'string', enum: ['up', 'down'], description: 'For scroll: down (default) or up.' },
    },
    output,
    async execute(args, exec) {
      return await one(() => phone.act(args.action, { item: args.item, text: args.text, dir: args.dir }, exec.signal))
    },
  }))
}
