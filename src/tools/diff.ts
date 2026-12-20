// Unified diff parser shared by cheatCheck and issueMatch (Person 2).
// Reads the output of `git diff` or GitHub's PR diff (Accept: application/vnd.github.diff).
// No dependencies. Every changed line also records the function it sits in, so issueMatch can
// tell which functions a PR really touched.

export type DiffLineKind = "add" | "del" | "ctx";

export type DiffLine = {
  kind: DiffLineKind;
  text: string;
  /** Line number on the old side (del and ctx lines). */
  oldLine?: number;
  /** Line number on the new side (add and ctx lines). */
  newLine?: number;
  /** Name of the function this line belongs to, when it can be worked out. */
  func?: string;
};

export type DiffHunk = {
  oldStart: number;
  newStart: number;
  /** Text after the second @@ (git puts the enclosing function there). */
  section: string;
  lines: DiffLine[];
};

export type FileStatus = "added" | "deleted" | "modified" | "renamed";

export type FileDiff = {
  oldPath: string | null;
  newPath: string | null;
  /** The new path, or the old path for a deleted file. */
  path: string;
  status: FileStatus;
  binary: boolean;
  hunks: DiffHunk[];
};

function unquote(path: string): string {
  const trimmed = path.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, "$1").replace(/\\t/g, "\t").replace(/\\n/g, "\n");
  }
  return trimmed;
}

/** "a/src/x.js" -> "src/x.js"; "/dev/null" -> null. */
function stripPrefix(raw: string): string | null {
  // `--- a/file.js\t2024-01-01 ...` (plain diff) carries a timestamp after a tab.
  const path = unquote(raw.split("\t")[0] ?? raw);
  if (path === "/dev/null") return null;
  if (path.startsWith("a/") || path.startsWith("b/")) return path.slice(2);
  return path;
}

const DEF_PATTERNS: RegExp[] = [
  // export default async function* name(
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)\s*\(/,
  // const name = (…) =>  /  const name = async function
  /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*(?::\s*[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
  // def name(   (Python)
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
  // func name(  /  func (r *T) name(   (Go)
  /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*\(/,
  // fn name(   (Rust)
  /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/,
  // class method:  async name(a, b) {
  /^\s*(?:(?:public|private|protected|static|async|override|readonly)\s+)*([A-Za-z_$][\w$]*)\s*\([^()]*\)\s*(?::\s*[^{]+)?\{\s*$/,
];

const NOT_FUNCTIONS = new Set(["if", "for", "while", "switch", "catch", "function", "return", "with", "else"]);

/** Name of the function defined on this line, if any. */
export function definedFunction(text: string): string | undefined {
  for (const pattern of DEF_PATTERNS) {
    const match = pattern.exec(text);
    const name = match?.[1];
    if (name !== undefined && !NOT_FUNCTIONS.has(name)) return name;
  }
  return undefined;
}

/** A closing brace at column 0 ends a top-level function. */
function endsTopLevelBlock(text: string): boolean {
  return /^\}\s*[;,]?\s*$/.test(text);
}

/** Parse a unified diff into files and hunks. Unknown lines between files are ignored. */
export function parseUnifiedDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = text.replace(/\r\n/g, "\n").split("\n");

  let file: FileDiff | null = null;
  let hunk: DiffHunk | null = null;
  let oldLeft = 0;
  let newLeft = 0;
  let oldNo = 0;
  let newNo = 0;
  let currentFunc: string | undefined;

  const startFile = (oldPath: string | null, newPath: string | null): FileDiff => {
    const created: FileDiff = {
      oldPath,
      newPath,
      path: newPath ?? oldPath ?? "",
      status: "modified",
      binary: false,
      hunks: [],
    };
    files.push(created);
    hunk = null;
    return created;
  };

  const settle = (target: FileDiff): void => {
    target.path = target.newPath ?? target.oldPath ?? target.path;
    if (target.oldPath === null && target.newPath !== null) target.status = "added";
    else if (target.newPath === null && target.oldPath !== null) target.status = "deleted";
    else if (target.oldPath !== null && target.newPath !== null && target.oldPath !== target.newPath) {
      target.status = "renamed";
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";

    // Inside a hunk: count lines down so "--- x" content is never read as a header.
    if (hunk !== null && file !== null && (oldLeft > 0 || newLeft > 0)) {
      const marker = line[0];
      const body = line.slice(1);
      if (marker === "\\") continue; // "\ No newline at end of file"
      if (marker === "+") {
        const entry: DiffLine = { kind: "add", text: body, newLine: newNo };
        const defined = definedFunction(body);
        if (defined !== undefined) currentFunc = defined;
        if (currentFunc !== undefined) entry.func = currentFunc;
        hunk.lines.push(entry);
        newNo += 1;
        newLeft -= 1;
        if (endsTopLevelBlock(body)) currentFunc = undefined;
        continue;
      }
      if (marker === "-") {
        const entry: DiffLine = { kind: "del", text: body, oldLine: oldNo };
        const defined = definedFunction(body);
        if (defined !== undefined) currentFunc = defined;
        if (currentFunc !== undefined) entry.func = currentFunc;
        hunk.lines.push(entry);
        oldNo += 1;
        oldLeft -= 1;
        if (endsTopLevelBlock(body)) currentFunc = undefined;
        continue;
      }
      if (marker === " " || line === "") {
        const entry: DiffLine = { kind: "ctx", text: body, oldLine: oldNo, newLine: newNo };
        const defined = definedFunction(body);
        if (defined !== undefined) currentFunc = defined;
        if (currentFunc !== undefined) entry.func = currentFunc;
        hunk.lines.push(entry);
        oldNo += 1;
        newNo += 1;
        oldLeft -= 1;
        newLeft -= 1;
        if (endsTopLevelBlock(body)) currentFunc = undefined;
        continue;
      }
      // Anything else ends the hunk early (truncated diff); fall through to header parsing.
      hunk = null;
    }

    if (line.startsWith("diff --git ")) {
      if (file !== null) settle(file);
      const match = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
      file = startFile(match?.[1] ?? null, match?.[2] ?? null);
      continue;
    }

    if (line.startsWith("--- ")) {
      const next = lines[i + 1] ?? "";
      if (next.startsWith("+++ ")) {
        const oldPath = stripPrefix(line.slice(4));
        const newPath = stripPrefix(next.slice(4));
        // A plain diff without a "diff --git" line starts a file here.
        if (file === null || file.hunks.length > 0) {
          if (file !== null) settle(file);
          file = startFile(oldPath, newPath);
        } else {
          file.oldPath = oldPath;
          file.newPath = newPath;
        }
        i += 1;
        continue;
      }
    }

    if (file === null) continue;

    if (line.startsWith("new file mode")) {
      file.oldPath = null;
      continue;
    }
    if (line.startsWith("deleted file mode")) {
      file.newPath = null;
      continue;
    }
    if (line.startsWith("rename from ")) {
      file.oldPath = unquote(line.slice("rename from ".length));
      continue;
    }
    if (line.startsWith("rename to ")) {
      file.newPath = unquote(line.slice("rename to ".length));
      continue;
    }
    if (line.startsWith("Binary files ") || line.startsWith("GIT binary patch")) {
      file.binary = true;
      continue;
    }

    const header = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/.exec(line);
    if (header) {
      oldNo = Number(header[1]);
      newNo = Number(header[3]);
      oldLeft = header[2] === undefined ? 1 : Number(header[2]);
      newLeft = header[4] === undefined ? 1 : Number(header[4]);
      const section = header[5] ?? "";
      currentFunc = definedFunction(section);
      hunk = { oldStart: oldNo, newStart: newNo, section, lines: [] };
      file.hunks.push(hunk);
    }
  }
  if (file !== null) settle(file);
  return files;
}

const TEST_PATH = [
  /(^|\/)(tests?|__tests__|specs?|e2e)\//i,
  /\.(test|spec)\.[cm]?[jt]sx?$/i,
  /(^|\/)test_[^/]+\.py$/i,
  /_test\.(py|go)$/i,
  /Tests?\.(java|kt|cs)$/,
];

/** Does this path hold tests? */
export function isTestFile(path: string): boolean {
  return TEST_PATH.some((pattern) => pattern.test(path));
}

const DOC_PATH = /\.(md|markdown|rst|txt|adoc)$/i;

/** Docs (README, CHANGELOG, ...) are not code. */
export function isDocFile(path: string): boolean {
  return DOC_PATH.test(path) || /(^|\/)(docs?)\//i.test(path) || /(^|\/)LICENSE$/i.test(path);
}

/** Code that is neither a test nor a doc. */
export function isSourceFile(path: string): boolean {
  return !isTestFile(path) && !isDocFile(path);
}

export function addedLines(file: FileDiff): DiffLine[] {
  return file.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === "add"));
}

export function removedLines(file: FileDiff): DiffLine[] {
  return file.hunks.flatMap((hunk) => hunk.lines.filter((line) => line.kind === "del"));
}

/** Number of added + removed lines that are not blank. */
export function changedLineCount(files: FileDiff[]): number {
  let total = 0;
  for (const file of files) {
    for (const hunk of file.hunks) {
      for (const line of hunk.lines) {
        if (line.kind !== "ctx" && line.text.trim() !== "") total += 1;
      }
    }
  }
  return total;
}
