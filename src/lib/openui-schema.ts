/// The OpenUI Lang library: names, descriptions and prop schemas, with no
/// framework code so scripts/openui-prompt.mjs can load it. The renderers are in
/// components/genui/OpenUI.tsx; every widget is one the fenced blocks already
/// draw, and is checked by the same validator (lib/genui.ts).

import { createLibrary, defineComponent } from '@openuidev/lang-core'
import { z } from 'zod/v4'

const items = <T extends z.ZodRawShape>(shape: T) => z.array(z.object(shape))
const text = z.string()

/// Key order is argument order in OpenUI Lang, so optional keys come last.
export const WIDGETS = {
  Chart: { lang: 'chart', description: 'A chart.', props: z.object({ type: z.enum(['bar', 'line', 'area', 'pie', 'donut']), labels: z.array(text), series: items({ name: text, data: z.array(z.number()) }), title: text.optional(), unit: text.optional() }) },
  Table: { lang: 'table', description: 'A sortable, filterable table.', props: z.object({ columns: z.array(text), rows: z.array(z.array(z.union([text, z.number()]))), title: text.optional() }) },
  Cards: { lang: 'cards', description: 'Side by side cards, for comparing things.', props: z.object({ items: items({ title: text, body: text.optional(), badge: text.optional(), bullets: z.array(text).optional(), stats: items({ label: text, value: text }).optional() }), title: text.optional() }) },
  Callout: { lang: 'callout', description: 'A highlighted note.', props: z.object({ tone: z.enum(['info', 'success', 'warning', 'danger']), title: text, body: text }) },
  Timeline: { lang: 'timeline', description: 'Steps in order.', props: z.object({ items: items({ title: text, time: text.optional(), body: text.optional(), status: z.enum(['done', 'active', 'todo']).optional() }), title: text.optional() }) },
  Progress: { lang: 'progress', description: 'Progress bars.', props: z.object({ items: items({ label: text, value: z.number(), max: z.number().optional() }), title: text.optional() }) },
  Form: { lang: 'form', description: 'A form. The answers come back as the user\'s next message.', props: z.object({ title: text, fields: items({ name: text, label: text, type: z.enum(['text', 'number', 'textarea', 'select', 'radio', 'checkbox', 'slider', 'date']), options: z.array(text).optional() }), submit: text.optional() }) },
  Choices: { lang: 'choices', description: 'Buttons. A click sends that label as the user\'s next message.', props: z.object({ options: z.array(text), prompt: text.optional() }) },
} as const

export type WidgetName = keyof typeof WIDGETS

/// Builds the library around whatever draws each component: real renderers in
/// the app, `null` when only the prompt is wanted.
export function buildLibrary<C>(draw: (name: WidgetName | 'Text' | 'Section' | 'Stack') => C) {
  const define = (name: WidgetName | 'Text' | 'Section' | 'Stack', description: string, props: z.ZodObject) =>
    defineComponent({ name, description, props, component: draw(name) as never })
  const leaves = [
    define('Text', 'Markdown text.', z.object({ markdown: text })),
    ...(Object.keys(WIDGETS) as WidgetName[]).map((name) => define(name, WIDGETS[name].description, WIDGETS[name].props)),
  ]
  const section = define('Section', 'A titled group.', z.object({ title: text, children: z.array(z.union(leaves.map((leaf) => leaf.ref))) }))
  const stack = define('Stack', 'The root of every program. "row" puts children side by side.', z.object({
    children: z.array(z.union([...leaves, section].map((child) => child.ref))),
    direction: z.enum(['column', 'row']).optional(),
  }))
  return createLibrary({ root: 'Stack', components: [stack, section, ...leaves] })
}
