// Writes the OpenUI Lang guide the agents are given (src-tauri/src/agent/openui.txt).
// Run `npm run openui:prompt` after changing src/lib/openui-schema.ts.
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { generateSystemPrompt } from '@openuidev/lang-core'

import { buildLibrary } from '../src/lib/openui-schema.ts'

export const openuiPrompt = () => generateSystemPrompt({
  library: buildLibrary(() => null).toSpec(),
  promptOptions: {
    preamble: 'OpenUI layouts: this chat also renders a fenced block tagged ```openui-lang as a live layout written in OpenUI Lang. Use one only to combine several components in one view (a dashboard, a report, a side by side comparison); for a single chart, table or form use the blocks above, and answer ordinary questions in plain Markdown. Text goes outside the fence as usual. Every block is a complete program with its own root.',
  },
})

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(new URL('../src-tauri/src/agent/openui.txt', import.meta.url), openuiPrompt())
}
