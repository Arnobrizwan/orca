import type { Node } from '@vscode/tree-sitter-wasm'
import { resolveGrammarForFile, type TreeSitterGrammarId } from './language-grammar-registry'
import {
  MAX_PARSE_BYTES,
  nodeToSite,
  withParsedTree,
  type SymbolDefinitionSite
} from './tree-sitter-runtime'

export type BarrelReexportLink = {
  specifier: string
  exportedName: string
  isDefault: boolean
  isNamespace?: boolean
  isWildcard?: boolean
}

const MAX_REEXPORT_HOPS = 2
const MAX_STAR_REEXPORTS_PER_FILE = 8
const MAX_TOTAL_VISITED_FILES = 16
const NAMED_REEXPORT_PATTERN =
  /^[^\S\r\n]*export\s+(?:type\s+)?\{([^};]{0,2048})\}\s*from\s*['"]([^'"\n]{1,512})['"]/gm
const STAR_AS_REEXPORT_PATTERN =
  /^[^\S\r\n]*export\s+(?:type\s+)?\*\s+as\s+([$\w]+)\s+from\s*['"]([^'"\n]{1,512})['"]/gm
const STAR_REEXPORT_PATTERN = /^[^\S\r\n]*export\s+\*\s+from\s*['"]([^'"\n]{1,512})['"]/gm
const LOCAL_EXPORT_LIST_PATTERN =
  /^[^\S\r\n]*export\s+(?:type\s+)?\{([^};]{0,2048})\}(?!\s*from\b)/gm
const ALIAS_EXPORT_PATTERN = /^([$\w]+)\s+as\s+([$\w]+)$/

const POSSIBLE_EXPORT_LIST = /\bexport\s*(?:type\b|[{*]|\/[/*])/

function maskNonCode(sourceText: string, root: Node): string {
  let text = ''
  let end = 0
  for (const node of root.descendantsOfType(['comment', 'template_string'])) {
    if (!node || node.startIndex < end) {
      continue
    }
    text += sourceText.slice(end, node.startIndex)
    // Keep templates from acting as whitespace between export tokens.
    text += node.text.replace(/[^\r\n]/g, node.type === 'comment' ? ' ' : '#')
    end = node.endIndex
  }
  return text + sourceText.slice(end)
}

function isExportedBinding(name: Node): boolean {
  let binding = name
  let declaration = name.parent
  while (declaration?.type.endsWith('_pattern')) {
    binding = declaration
    declaration = declaration.parent
  }
  if (!declaration?.childForFieldName('name')?.equals(binding)) {
    return false
  }
  if (declaration.type === 'variable_declarator') {
    declaration = declaration.parent
  }
  if (declaration?.parent?.type === 'ambient_declaration') {
    declaration = declaration.parent
  }
  const statement = declaration?.parent
  return (
    statement?.type === 'export_statement' &&
    statement.parent?.type === 'program' &&
    !statement.children.some((child) => child?.type === 'default')
  )
}

function siteKey(site: SymbolDefinitionSite): string {
  return `${site.line}:${site.column}`
}

function readModuleExports(
  grammarId: TreeSitterGrammarId,
  sourceText: string,
  symbolName: string,
  requireExport: boolean
): Promise<{
  links: BarrelReexportLink[]
  localExport: string | null
  exportedBindings: Set<string>
}> {
  const maybeHasLinks = POSSIBLE_EXPORT_LIST.test(sourceText)
  const empty = { links: [], localExport: null, exportedBindings: new Set<string>() }
  if (!symbolName || (!maybeHasLinks && (!requireExport || !sourceText.includes('export')))) {
    return Promise.resolve(empty)
  }
  return withParsedTree(
    grammarId,
    sourceText,
    (tree, grammar) => {
      const cleanText = maybeHasLinks ? maskNonCode(sourceText, tree.rootNode) : ''
      const links = findReexportLinks(cleanText, symbolName)
      const localExport = findLocalExportName(cleanText, symbolName)
      const exportedBindings = new Set<string>()
      if (
        !localExport &&
        !links.some((link) => !link.isWildcard) &&
        (requireExport || links.length > 0) &&
        sourceText.includes(symbolName)
      ) {
        for (const { name, node } of grammar.query.captures(tree.rootNode)) {
          if (name === 'name' && node.text === symbolName && isExportedBinding(node)) {
            exportedBindings.add(siteKey(nodeToSite(node)))
          }
        }
      }
      return { links, localExport, exportedBindings }
    },
    empty
  )
}

function findLocalExportName(cleanText: string, symbolName: string): string | null {
  for (const match of cleanText.matchAll(LOCAL_EXPORT_LIST_PATTERN)) {
    for (const rawItem of match[1].split(',')) {
      const item = rawItem.replace(/^\s*type\s+/, '').trim()
      const alias = ALIAS_EXPORT_PATTERN.exec(item)
      if ((alias ? alias[2] : item) === symbolName) {
        return alias ? alias[1] : item
      }
    }
  }
  return null
}

export function findReexportLinksInText(sourceText: string, symbolName: string) {
  return readModuleExports('javascript', sourceText, symbolName, false).then(({ links }) => links)
}

function findReexportLinks(cleanText: string, symbolName: string): BarrelReexportLink[] {
  const links: BarrelReexportLink[] = []
  const seen = new Set<string>()
  const pushUnique = (link: BarrelReexportLink): void => {
    const key = `${link.specifier}\0${link.exportedName}\0${link.isDefault ? 1 : 0}\0${link.isNamespace ? 1 : 0}\0${link.isWildcard ? 1 : 0}`
    if (!seen.has(key)) {
      seen.add(key)
      links.push(link)
    }
  }

  for (const match of cleanText.matchAll(NAMED_REEXPORT_PATTERN)) {
    const body = match[1]
    const specifier = match[2]
    for (const rawItem of body.split(',')) {
      const item = rawItem.replace(/^\s*type\s+/, '').trim()
      if (!item) {
        continue
      }
      const alias = ALIAS_EXPORT_PATTERN.exec(item)
      if (alias) {
        if (alias[2] === symbolName) {
          const isDef = alias[1] === 'default'
          pushUnique({ specifier, exportedName: alias[1], isDefault: isDef })
        }
      } else if (item === symbolName) {
        pushUnique({ specifier, exportedName: item, isDefault: item === 'default' })
      }
    }
  }

  for (const match of cleanText.matchAll(STAR_AS_REEXPORT_PATTERN)) {
    if (match[1] === symbolName) {
      pushUnique({
        specifier: match[2],
        exportedName: symbolName,
        isDefault: false,
        isNamespace: true
      })
    }
  }

  if (symbolName !== 'default') {
    let starCount = 0
    for (const match of cleanText.matchAll(STAR_REEXPORT_PATTERN)) {
      if (starCount >= MAX_STAR_REEXPORTS_PER_FILE) {
        break
      }
      starCount += 1
      pushUnique({
        specifier: match[1],
        exportedName: symbolName,
        isDefault: false,
        isWildcard: true
      })
    }
  }

  return links
}

type ModuleTarget = { filePath: string; relativePath: string }

export type ResolveEcmascriptImportParams = {
  startFilePath: string
  startRelativePath: string
  startContent: string
  startGrammar: TreeSitterGrammarId
  symbolName: string
  resolveSpecifier: (
    fromRelativePath: string,
    specifier: string
  ) => Promise<{ filePath: string; relativePath: string } | null>
  readFile: (filePath: string) => Promise<{ content: string; isBinary?: boolean } | null>
  findDefinitions: (
    grammarId: TreeSitterGrammarId,
    sourceText: string,
    symbolName: string
  ) => Promise<SymbolDefinitionSite[]>
  findDefaultExport: (
    grammarId: TreeSitterGrammarId,
    sourceText: string
  ) => Promise<SymbolDefinitionSite[]>
  signal?: AbortSignal
  maxHops?: number
}

/** Resolves exports within the existing barrel hop and file budgets. */
export async function resolveEcmascriptImportDefinitions(
  params: ResolveEcmascriptImportParams
): Promise<(ModuleTarget & SymbolDefinitionSite)[]> {
  const maxHops = params.maxHops ?? MAX_REEXPORT_HOPS
  const visitedMaxHops = new Map<string, number>([
    [`${params.startFilePath}\0${params.symbolName}`, maxHops]
  ])
  let totalReads = 0

  const walk = async (
    currentTarget: ModuleTarget,
    currentContent: string,
    grammarId: TreeSitterGrammarId,
    symbolName: string,
    hopsLeft: number,
    requireExport: boolean
  ): Promise<(ModuleTarget & SymbolDefinitionSite)[]> => {
    if (params.signal?.aborted) {
      return []
    }
    const { links, localExport, exportedBindings } = await readModuleExports(
      grammarId,
      currentContent,
      symbolName,
      requireExport
    )
    if (params.signal?.aborted) {
      return []
    }
    const explicitLinks = links.filter((link) => !link.isWildcard)
    let fallback: SymbolDefinitionSite[] = []
    if (explicitLinks.length === 0) {
      const localName = localExport ?? symbolName
      const sites =
        localName === 'default'
          ? await params.findDefaultExport(grammarId, currentContent)
          : await params.findDefinitions(grammarId, currentContent, localName)
      if (params.signal?.aborted) {
        return []
      }
      if (localExport || (!requireExport && links.length === 0)) {
        return sites.map((site) => ({ ...currentTarget, ...site }))
      }
      const exportedSites = sites.filter((site) => exportedBindings.has(siteKey(site)))
      if (exportedSites.length > 0) {
        return exportedSites.map((site) => ({ ...currentTarget, ...site }))
      }
      fallback = requireExport ? [] : sites
    }

    for (const link of explicitLinks.length > 0 ? explicitLinks : links) {
      if (hopsLeft <= 0 || totalReads >= MAX_TOTAL_VISITED_FILES || params.signal?.aborted) {
        break
      }
      const nextTarget = await params.resolveSpecifier(currentTarget.relativePath, link.specifier)
      if (!nextTarget || params.signal?.aborted) {
        continue
      }
      const nextSymbol = link.isDefault ? 'default' : link.exportedName
      const visitKey = `${nextTarget.filePath}\0${nextSymbol}`
      const nextHops = hopsLeft - 1
      if ((visitedMaxHops.get(visitKey) ?? -1) >= nextHops) {
        continue
      }
      const nextGrammar = resolveGrammarForFile(nextTarget.relativePath)
      if (!nextGrammar || nextGrammar.family !== 'ecmascript') {
        continue
      }
      visitedMaxHops.set(visitKey, nextHops)
      if (link.isNamespace) {
        return [{ ...nextTarget, line: 1, column: 1, endLine: 1, endColumn: 1 }]
      }
      totalReads += 1
      const fileData = await params.readFile(nextTarget.filePath).catch(() => null)
      if (!fileData || fileData.isBinary || fileData.content.length > MAX_PARSE_BYTES) {
        continue
      }
      const deeper = await walk(
        nextTarget,
        fileData.content,
        nextGrammar.id,
        nextSymbol,
        nextHops,
        link.isWildcard === true
      )
      if (deeper.length > 0) {
        return deeper
      }
    }
    return params.signal?.aborted ? [] : fallback.map((site) => ({ ...currentTarget, ...site }))
  }

  return walk(
    { filePath: params.startFilePath, relativePath: params.startRelativePath },
    params.startContent,
    params.startGrammar,
    params.symbolName,
    maxHops,
    false
  )
}
