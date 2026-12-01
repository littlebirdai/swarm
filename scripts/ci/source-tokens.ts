export type Token =
  | { kind: "id"; text: string }
  | { kind: "str"; text: string }
  | { kind: "tpl"; parts: Array<string | Token[]> }
  | { kind: "punct"; text: string };

const REGEX_PREFIX = new Set([
  "(",
  ",",
  "=",
  ":",
  "[",
  "!",
  "&",
  "|",
  "?",
  "{",
  "}",
  ";",
  "+",
  "-",
  "*",
  "%",
  "<",
  ">",
  "~",
  "^",
  "=>",
]);
const REGEX_KEYWORDS = new Set(["return", "typeof", "case", "do", "else"]);
const PUNCT =
  /=>|\.\.\.|\?\?|\?\.|[=!]==?|&&|\|\||[{}()[\];,.<>+\-*/%&|^!~?:=@#]/y;
const IDENT = /[A-Za-z_$][\w$]*/y;
const NUMBER = /\d[\w.]*/y;
const SPACE = /\s+/y;

function readQuoted(source: string, start: number): [string, number] {
  const quote = source[start];
  let text = "";
  let at = start + 1;
  while (at < source.length && source[at] !== quote) {
    if (source[at] === "\\") {
      text += source[at + 1] ?? "";
      at += 2;
    } else if (source[at] === "\n") {
      break;
    } else {
      text += source[at++];
    }
  }
  return [text, at + 1];
}

function readTemplate(source: string, start: number): [Token, number] {
  const parts: Array<string | Token[]> = [];
  let text = "";
  let at = start + 1;
  while (at < source.length && source[at] !== "`") {
    if (source[at] === "\\") {
      text += source[at + 1] ?? "";
      at += 2;
    } else if (source[at] === "$" && source[at + 1] === "{") {
      parts.push(text);
      text = "";
      const [inner, next] = tokenizeUntilBrace(source, at + 2);
      parts.push(inner);
      at = next;
    } else {
      text += source[at++];
    }
  }
  parts.push(text);
  return [{ kind: "tpl", parts }, at + 1];
}

function skipRegex(source: string, start: number): number {
  let at = start + 1;
  let inClass = false;
  while (at < source.length && source[at] !== "\n") {
    const char = source[at];
    if (char === "\\") at += 2;
    else {
      if (char === "[") inClass = true;
      else if (char === "]") inClass = false;
      else if (char === "/" && !inClass) break;
      at++;
    }
  }
  at++;
  while (at < source.length && /[a-z]/.test(source[at])) at++;
  return at;
}

function regexAllowed(tokens: Token[]): boolean {
  const last = tokens.at(-1);
  if (!last) return true;
  if (last.kind === "punct") return REGEX_PREFIX.has(last.text);
  return last.kind === "id" && REGEX_KEYWORDS.has(last.text);
}

function tokenizeUntilBrace(source: string, start: number): [Token[], number] {
  return lex(source, start, true);
}

function lex(
  source: string,
  start: number,
  stopAtBrace: boolean,
): [Token[], number] {
  const tokens: Token[] = [];
  let depth = 0;
  let at = start;
  while (at < source.length) {
    const char = source[at];
    SPACE.lastIndex = at;
    if (SPACE.exec(source)) {
      at = SPACE.lastIndex;
      continue;
    }
    if (char === "/" && source[at + 1] === "/") {
      const end = source.indexOf("\n", at);
      at = end === -1 ? source.length : end;
      continue;
    }
    if (char === "/" && source[at + 1] === "*") {
      const end = source.indexOf("*/", at + 2);
      at = end === -1 ? source.length : end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const [text, next] = readQuoted(source, at);
      tokens.push({ kind: "str", text });
      at = next;
      continue;
    }
    if (char === "`") {
      const [token, next] = readTemplate(source, at);
      tokens.push(token);
      at = next;
      continue;
    }
    if (char === "/" && regexAllowed(tokens)) {
      at = skipRegex(source, at);
      tokens.push({ kind: "str", text: "" });
      continue;
    }
    IDENT.lastIndex = at;
    const ident = IDENT.exec(source);
    if (ident) {
      tokens.push({ kind: "id", text: ident[0] });
      at = IDENT.lastIndex;
      continue;
    }
    NUMBER.lastIndex = at;
    if (NUMBER.exec(source)) {
      tokens.push({ kind: "str", text: "" });
      at = NUMBER.lastIndex;
      continue;
    }
    PUNCT.lastIndex = at;
    const punct = PUNCT.exec(source);
    const text = punct ? punct[0] : char;
    at = punct ? PUNCT.lastIndex : at + 1;
    if (stopAtBrace) {
      if (text === "{") depth++;
      if (text === "}") {
        if (depth === 0) return [tokens, at];
        depth--;
      }
    }
    tokens.push({ kind: "punct", text });
  }
  return [tokens, at];
}

export function tokenize(source: string): Token[] {
  return lex(source, 0, false)[0];
}

export const OPEN = new Set(["(", "[", "{"]);
export const CLOSE = new Set([")", "]", "}"]);

export function isPunct(token: Token | undefined, text: string): boolean {
  return token?.kind === "punct" && token.text === text;
}

const pairs = new WeakMap<Token[], Int32Array>();

export function matching(tokens: Token[], open: number): number {
  let table = pairs.get(tokens);
  if (!table) {
    table = new Int32Array(tokens.length).fill(tokens.length);
    const stack: number[] = [];
    for (let at = 0; at < tokens.length; at++) {
      const token = tokens[at];
      if (token.kind !== "punct") continue;
      if (OPEN.has(token.text)) stack.push(at);
      else if (CLOSE.has(token.text) && stack.length > 0)
        table[stack.pop()!] = at;
    }
    pairs.set(tokens, table);
  }
  return table[open];
}

export function splitTopLevel(
  tokens: Token[],
  start: number,
  end: number,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let from = start;
  let depth = 0;
  for (let at = start; at < end; at++) {
    const token = tokens[at];
    if (token.kind !== "punct") continue;
    if (OPEN.has(token.text)) depth++;
    else if (CLOSE.has(token.text)) depth--;
    else if (token.text === "," && depth === 0) {
      ranges.push([from, at]);
      from = at + 1;
    }
  }
  if (from < end) ranges.push([from, end]);
  return ranges;
}
