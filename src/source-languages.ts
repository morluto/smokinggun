// Keep discovery, syntax parsing and semantic snapshot selection on the same set of inputs.
const grammars = {
  ".c": "c",
  ".h": "c",
  ".cc": "cpp",
  ".cpp": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".hh": "cpp",
  ".cs": "csharp",
  ".go": "go",
  ".java": "java",
  ".js": "javascript",
  ".jsx": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".kt": "kotlin",
  ".kts": "kotlin",
  ".php": "php",
  ".py": "python",
  ".rb": "ruby",
  ".rs": "rust",
  ".swift": "swift",
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
} as const;

export type GrammarName = (typeof grammars)[keyof typeof grammars];
const grammarByExtension = new Map(Object.entries(grammars));

export function extensionOf(path: string): string {
  const index = path.lastIndexOf(".");
  return index < 0 ? "" : path.slice(index).toLowerCase();
}

export function grammarLanguageForPath(path: string): GrammarName | undefined {
  return grammarByExtension.get(extensionOf(path));
}

export function isSupportedExtension(extension: string): boolean {
  return grammarByExtension.has(extension.toLowerCase());
}

// TSX has its own grammar but belongs to the TypeScript report language.
const languageByExtension = new Map(
  Object.entries(grammars).map(
    ([extension, grammar]) => [extension, grammar === "tsx" ? "typescript" : grammar] as const,
  ),
);

export function sourceLanguageForExtension(extension: string): string | undefined {
  return languageByExtension.get(extension.toLowerCase());
}

export const supportedLanguages: ReadonlySet<string> = new Set(languageByExtension.values());
export const typeScriptExtensions: ReadonlySet<string> = new Set(
  [...languageByExtension]
    .filter(([, language]) => language === "typescript" || language === "javascript")
    .map(([ext]) => ext),
);

export function isTypeScriptPath(path: string): boolean {
  return typeScriptExtensions.has(extensionOf(path));
}
