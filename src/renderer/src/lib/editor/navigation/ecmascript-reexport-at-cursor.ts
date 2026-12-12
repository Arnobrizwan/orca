import type { Node } from '@vscode/tree-sitter-wasm'
import type { LocalSymbolImport } from './import-path-resolver'
import type { TreeSitterGrammarId } from './language-grammar-registry'
import { isOversizedOrMinifiedSource, withParsedTree } from './tree-sitter-runtime'

const MAX_REEXPORT_CONTEXT_CHARS = 2_000

export async function findEcmascriptReexportAtCursor(
  grammarId: TreeSitterGrammarId,
  sourceText: string,
  lineNumber: number,
  column: number
): Promise<LocalSymbolImport | null> {
  const row = lineNumber - 1
  const cursorColumn = column - 1
  if (row < 0 || cursorColumn < 0) {
    return null
  }
  const input = isOversizedOrMinifiedSource(sourceText)
    ? sliceAroundCursor(sourceText, row, cursorColumn)
    : { text: sourceText, row }
  if (!input || !/\bexport\s+(?:type\s+)?\{/.test(input.text)) {
    return null
  }
  return withParsedTree(
    grammarId,
    input.text,
    (tree) => findReexportInTree(tree.rootNode, input.row, cursorColumn),
    null
  )
}

function findReexportInTree(root: Node, row: number, column: number): LocalSymbolImport | null {
  for (const tokenColumn of [column, column - 1]) {
    if (tokenColumn < 0) {
      break
    }
    const token = root.descendantForPosition({ row, column: tokenColumn })
    if (!token) {
      continue
    }
    // Monaco still selects the word at its right edge, but not after intervening whitespace.
    if (tokenColumn !== column) {
      const end = token.endPosition
      if (end.row !== row || end.column !== column) {
        continue
      }
    }
    const binding = token.parent
    const statement = binding?.parent?.parent
    if (binding?.type !== 'export_specifier' || statement?.type !== 'export_statement') {
      continue
    }
    const name =
      binding.childForFieldName('name') ??
      binding.children.find((child) => child?.type === 'default')
    const alias = binding.childForFieldName('alias')
    if (!name || (!token.equals(name) && !(alias && token.equals(alias)))) {
      continue
    }
    const source = statement.childForFieldName('source')?.text
    const importedName = name.text
    if (!source || source.length > 514 || !importedName) {
      return null
    }
    return {
      specifier: source.slice(1, -1),
      importedName,
      ...(importedName === 'default' ? { isDefault: true } : {})
    }
  }
  return null
}

function sliceAroundCursor(
  sourceText: string,
  row: number,
  column: number
): { text: string; row: number } | null {
  let lineStart = 0
  for (let i = 0; i < row; i++) {
    const newline = sourceText.indexOf('\n', lineStart)
    if (newline === -1) {
      return null
    }
    lineStart = newline + 1
  }
  const cursor = lineStart + column
  const start = Math.max(0, cursor - MAX_REEXPORT_CONTEXT_CHARS)
  const end = Math.min(sourceText.length, cursor + MAX_REEXPORT_CONTEXT_CHARS)
  const window = sourceText.slice(start, end)
  // Keep complete lines to preserve the cursor column and avoid cutting the selected token.
  const first = start === 0 || sourceText[start - 1] === '\n' ? 0 : window.indexOf('\n') + 1
  const last =
    end === sourceText.length || sourceText[end] === '\n' ? window.length : window.lastIndexOf('\n')
  if (start + first > lineStart || start + last < cursor) {
    return null
  }
  return {
    text: window.slice(first, last),
    row: window.slice(first, lineStart - start).split('\n').length - 1
  }
}
