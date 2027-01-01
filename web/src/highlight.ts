import shell from '@shikijs/langs/shellscript'
import yaml from '@shikijs/langs/yaml'
import { createCssVariablesTheme, createHighlighterCoreSync } from 'shiki/core'
// The page may not compile WebAssembly, so this is Shiki's engine in plain JavaScript.
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'

export type Language = 'shellscript' | 'yaml'
const shiki = createHighlighterCoreSync({ engine: createJavaScriptRegexEngine(), langs: [shell, yaml], themes: [createCssVariablesTheme({ name: 'panel', variablePrefix: '--code-' })] })

/** The text line by line, in pieces of one color. Put together again they are the text. */
export const highlight = (text: string, lang: Language) =>
  shiki.codeToTokensBase(text, { lang, theme: 'panel' }).map((line) => line.map(({ content, color }) => ({ content, color })))
