import type { LocalSymbolImport } from './import-path-resolver'
import type { TreeSitterGrammarId } from './language-grammar-registry'
import { withParsedTree } from './tree-sitter-runtime'

export async function findEcmascriptReexportAtCursor(
  grammarId: TreeSitterGrammarId,
  sourceText: string,
  lineNumber: number,
  column: number
): Promise<LocalSymbolImport | null> {
  if (!/\bexport\s+(?:type\s+)?\{/.test(sourceText)) {
    return null
  }
  return withParsedTree(
    grammarId,
    sourceText,
    (tree) => {
      const token = tree.rootNode.descendantForPosition({ row: lineNumber - 1, column: column - 1 })
      const binding = token?.parent
      const statement = binding?.parent?.parent
      if (binding?.type !== 'export_specifier' || statement?.type !== 'export_statement') {
        return null
      }
      const source = statement.childForFieldName('source')?.text
      const importedName =
        binding.childForFieldName('name')?.text ??
        binding.children.find((child) => child?.type === 'default')?.text
      if (!source || source.length > 514 || !importedName) {
        return null
      }
      return {
        specifier: source.slice(1, -1),
        importedName,
        ...(importedName === 'default' ? { isDefault: true } : {})
      }
    },
    null
  )
}
