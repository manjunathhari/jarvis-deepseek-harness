/**
 * Dan's phone_* tools (docs/phone-hands.md): thin DSH wrappers around PhoneHands
 * (phone-hands.ts). Phase 2: look, open, and phone_do (tap, type, scroll, back), never a final
 * button and never a password or code. Phase 3: phone_confirm_tap presses a book, order, pay or
 * cancel button only on the user's yes in the phone's own box, prices checked again first.
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type { PhoneHands, PlanStep } from './phone-hands.ts'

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

export const PHONE_TOOL_NAMES = ['phone_apps', 'phone_look', 'phone_open', 'phone_do', 'phone_run', 'phone_confirm_tap'] as const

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
      + 'only an item marked [tap] can be tapped (the node or a parent is clickable); its words say what it does. '
      + 'every step answers with the new screen and new numbers. Only for what the user asked for in that app. '
      + 'Type only words the user gave or that plainly follow from the ask (a place, a search). '
      + 'To find an item in a long list, type what is wanted into a search or filter box on the screen rather than scrolling to hunt for it. '
      + 'Never a button that books, pays, orders, cancels, sends, signs in or verifies: the phone refuses those '
      + '(for book, order, pay or cancel see phone_confirm_tap). Never type passwords, PINs, codes or card numbers. Free, no card.',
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

  ctx.tools.register(defineTool({
    name: 'phone_run',
    description: 'A short plan of 2 to 5 steps in the app Dan last looked at on the user\'s phone, run by the phone in one go '
      + '(much faster than one phone_do per step). The first step may name an item by its number (#n) from that look; '
      + 'every later step names its item by the exact words it shows (text, label or hint, e.g. "Where to?"), because the numbers change after each step. '
      + 'Give a step "expect": words its next screen must show (e.g. "Bike"), so the phone stops if the app went somewhere else. '
      + 'The phone checks every step like phone_do (never a final button, never a password or code box) on a fresh read of the screen, '
      + 'and stops at the first thing that is not as planned: no item with those exact words, more than one, the expected words missing, another app in front. '
      + 'It answers with each step\'s outcome and the screen where it stopped or ended; carry on from there. '
      + 'Plan only what the user asked for; stop before book, pay, order or cancel (that is phone_confirm_tap). Free, no card.',
    parameters: {
      steps: {
        type: 'array', required: true, description: '1 to 5 steps, in order.',
        items: {
          type: 'object', additionalProperties: false,
          properties: {
            do: { type: 'string', required: true, enum: ['tap', 'type', 'scroll', 'back'] },
            item: { type: 'number', description: 'First step only: the item\'s number (#n) from the last look.' },
            find: { type: 'string', description: 'The item\'s exact words on the screen (one line, at most 80 characters). For tap and type when there is no item number.' },
            text: { type: 'string', description: 'For type: the words, one line, at most 200 characters.' },
            dir: { type: 'string', enum: ['up', 'down'], description: 'For scroll.' },
            expect: { type: 'string', description: 'Words the screen must show after this step (one line, at most 80 characters).' },
          },
        },
      },
    },
    output,
    async execute(args, exec) {
      const raw = Array.isArray(args.steps) ? args.steps as Record<string, unknown>[] : []
      const steps = raw.map(s => {
        const { item, ...rest } = (s ?? {}) as Record<string, unknown>
        return (item === undefined ? rest : { ...rest, ref: item }) as unknown as PlanStep
      })
      return await one(() => phone.runPlan(steps, exec.signal))
    },
  }))

  ctx.tools.register(defineTool({
    name: 'phone_confirm_tap',
    description: 'Press a final button (book, order, pay, cancel) in the app Dan last looked at on the user\'s phone, by its number (#n) from that look. '
      + 'Only when the user asked for exactly this in this conversation (e.g. "book the Rapido bike"), and only after telling them the price and what the button does. '
      + 'The phone itself then shows the user a yes box with the app, the button and the prices; nothing is tapped unless they tap yes there, '
      + 'and the phone checks the button and every price again after the yes (a changed price taps nothing). '
      + 'Never for sign-in, verify, send, delete, wallet top-up or agree buttons: those stay the user\'s. '
      + 'If the user says no on the phone, do not ask again unless they bring it up. Answers with the screen after the tap.',
    parameters: {
      item: { type: 'number', required: true, description: 'The button\'s number (#n) from the last look, at most a minute old.' },
      note: { type: 'string', description: 'One short line shown in the phone\'s yes box, e.g. "Bike to MG Road, about 12 min" (at most 160 characters).' },
    },
    output,
    async execute(args, exec) { return await one(() => phone.press(args.item, args.note, exec.signal)) },
  }))
}
