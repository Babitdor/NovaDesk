import { HighlightStyle } from '@codemirror/language'
import { tags } from '@lezer/highlight'

/// The editors' syntax colors, from the theme's --code-* tokens.
export const colors = HighlightStyle.define([
  { tag:tags.keyword, color:'var(--code-keyword)' },
  { tag:[tags.string, tags.special(tags.string)], color:'var(--code-string)' },
  { tag:[tags.number, tags.bool, tags.null], color:'var(--code-number)' },
  { tag:tags.comment, color:'var(--muted)', fontStyle:'italic' },
  { tag:[tags.function(tags.variableName), tags.definition(tags.variableName)], color:'var(--code-function)' },
  { tag:[tags.typeName, tags.className, tags.tagName], color:'var(--code-type)' },
  { tag:[tags.propertyName, tags.attributeName], color:'var(--code-property)' },
  { tag:tags.heading, color:'var(--accent)', fontWeight:'bold' },
  { tag:tags.link, color:'var(--code-property)', textDecoration:'underline' },
])
