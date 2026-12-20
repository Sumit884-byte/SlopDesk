// Small, dependency-free parser for command lines like "npm test".
// Kept in its own file so both the verifier and its tests can import it without cycles.

export type ParsedCommand = { command: string; args: string[] };

/** Split a command line into a command and its arguments. Understands single and double quotes. */
export function parseCommand(line: string): ParsedCommand {
  const text = line.trim();
  if (text === "") throw new Error("Empty command: cannot run an empty command line.");

  const tokens: string[] = [];
  let current = "";
  let quote: string | null = null;
  let hasToken = false;

  for (const ch of text) {
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
    } else if (/\s/.test(ch)) {
      if (hasToken || current !== "") {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
    } else {
      current += ch;
      hasToken = true;
    }
  }
  if (hasToken || current !== "") tokens.push(current);

  const [command, ...args] = tokens;
  if (command === undefined || command === "") {
    throw new Error(`Empty command: cannot run "${line}".`);
  }
  return { command, args };
}
