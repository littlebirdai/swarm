import { existsSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import {
  CLOSE,
  isPunct,
  matching,
  OPEN,
  splitTopLevel,
  type Token,
  tokenize,
} from "./source-tokens";

export type PathValue = { text: string; partial: boolean };

export type TextReads = { files: string[]; dirs: string[] };

export type ModuleLookup = (
  spec: string,
  fromFile: string,
) => { file: string; text: string } | null;

const PATH_BUILDERS = new Set([
  "join",
  "resolve",
  "dirname",
  "fileURLToPath",
  "URL",
  "relative",
  "basename",
  "extname",
  "normalize",
  "toString",
]);
const DIRECTORY_SINK =
  /^(readdir|readdirSync|opendir|opendirSync|scan|scanSync|glob|globSync|walk\w*)$/;
const PATH_MODULES = new Set(["node:path", "path", "node:path/posix", "pathe"]);
const PATH_NAMESPACE = /^(path|posix|nodePath|pathe|win32)$/i;
const NOT_CALLS = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "function",
  "return",
  "typeof",
  "await",
]);
const STOP_AT = new Set([
  "?",
  "??",
  "||",
  "&&",
  "===",
  "!==",
  "==",
  "!=",
  "<",
  ">",
  "-",
  "*",
  "%",
  ":",
  "=>",
  "=",
  ";",
]);

type Scope = {
  file: string;
  home?: Scope;
  tokens: Token[];
  bindings: Map<string, [number, number]>;
  imports: Map<string, { spec: string; name: string }>;
};

export class PathEvaluator {
  private scopes = new Map<string, Scope>();
  private exportCache = new Map<string, PathValue | null>();
  readonly kindOf: PathKind = pathKinds();

  constructor(
    private readonly root: string,
    private readonly lookup: ModuleLookup,
  ) {}

  scopeOf(file: string, text: string): Scope {
    let scope = this.scopes.get(file);
    if (scope) return scope;
    const tokens = tokenize(text);
    scope = { file, tokens, bindings: new Map(), imports: new Map() };
    collectDeclarations(scope);
    this.scopes.set(file, scope);
    return scope;
  }

  evaluate(
    scope: Scope,
    start: number,
    end: number,
    depth = 0,
  ): PathValue | null {
    if (depth > 12 || start >= end) return null;
    for (let at = start; at < end; at++) {
      const token = scope.tokens[at];
      if (token.kind === "punct") {
        if (OPEN.has(token.text)) at = matching(scope.tokens, at);
        else if (STOP_AT.has(token.text)) return null;
      }
    }
    const terms = splitOn(scope.tokens, start, end, "+");
    let result: PathValue | null = null;
    for (const [from, to] of terms) {
      const value = this.term(scope, from, to, depth);
      if (!value) return result ? { text: result.text, partial: true } : null;
      result = result
        ? { text: result.text + value.text, partial: value.partial }
        : value;
      if (result.partial) return result;
    }
    return result;
  }

  private term(
    scope: Scope,
    start: number,
    end: number,
    depth: number,
  ): PathValue | null {
    const tokens = scope.tokens;
    let at = start;
    if (isPunct(tokens[at], "(")) {
      const close = matching(tokens, at);
      return close + 1 === end
        ? this.evaluate(scope, at + 1, close, depth + 1)
        : null;
    }
    if (
      tokens[at]?.kind === "id" &&
      (tokens[at] as { text: string }).text === "await"
    )
      at++;
    const token = tokens[at];
    if (!token) return null;
    if (token.kind === "str")
      return at + 1 === end ? { text: token.text, partial: false } : null;
    if (token.kind === "tpl")
      return at + 1 === end ? this.template(scope, token, depth) : null;
    if (token.kind !== "id") return null;
    const isNew = token.text === "new";
    if (isNew) at++;
    const names: string[] = [];
    while (tokens[at]?.kind === "id") {
      names.push((tokens[at] as { text: string }).text);
      if (isPunct(tokens[at + 1], ".") || isPunct(tokens[at + 1], "?."))
        at += 2;
      else {
        at++;
        break;
      }
    }
    const dotted = names.join(".");
    let value: PathValue | null;
    let consumedCall = false;
    if (isPunct(tokens[at], "(")) {
      const close = matching(tokens, at);
      value = this.call(scope, names, at, close, depth);
      at = close + 1;
      consumedCall = true;
    } else {
      value = this.name(scope, dotted, depth);
    }
    if (!consumedCall && !value && names.length > 1) {
      const head = this.name(scope, names.slice(0, -1).join("."), depth);
      if (head && ["pathname", "href"].includes(names.at(-1)!)) value = head;
    }
    while (value && at < end && isPunct(tokens[at], ".")) {
      const prop = tokens[at + 1];
      if (prop?.kind !== "id" || !["pathname", "href"].includes(prop.text))
        return null;
      at += 2;
    }
    return at === end ? value : null;
  }

  private template(
    scope: Scope,
    token: Extract<Token, { kind: "tpl" }>,
    depth: number,
  ): PathValue {
    let text = "";
    for (const part of token.parts) {
      if (typeof part === "string") text += part;
      else {
        const inner: Scope = {
          ...scope,
          tokens: part,
          home: scope.home ?? scope,
        };
        const value = this.evaluate(inner, 0, part.length, depth + 1);
        if (!value) return { text, partial: true };
        text += value.text;
        if (value.partial) return { text, partial: true };
      }
    }
    return { text, partial: false };
  }

  private name(scope: Scope, dotted: string, depth: number): PathValue | null {
    const here = dirname(scope.file);
    if (
      ["import.meta.dir", "import.meta.dirname", "__dirname"].includes(dotted)
    )
      return { text: here, partial: false };
    if (
      [
        "import.meta.path",
        "import.meta.filename",
        "__filename",
        "import.meta.url",
      ].includes(dotted)
    )
      return { text: scope.file, partial: false };
    const binding = scope.bindings.get(dotted);
    if (binding)
      return this.evaluate(
        scope.home ?? scope,
        binding[0],
        binding[1],
        depth + 1,
      );
    const imported = scope.imports.get(dotted);
    if (imported)
      return this.exported(imported.spec, imported.name, scope.file, depth);
    return null;
  }

  private exported(
    spec: string,
    name: string,
    from: string,
    depth: number,
  ): PathValue | null {
    const module = this.lookup(spec, from);
    if (!module) return null;
    const key = `${module.file}#${name}`;
    if (this.exportCache.has(key)) return this.exportCache.get(key)!;
    this.exportCache.set(key, null);
    const scope = this.scopeOf(module.file, module.text);
    const value = this.name(scope, name, depth + 1);
    this.exportCache.set(key, value);
    return value;
  }

  private call(
    scope: Scope,
    names: string[],
    open: number,
    close: number,
    depth: number,
  ): PathValue | null {
    const callee = names.at(-1)!;
    const namespace = names.slice(0, -1).join(".");
    const args = splitTopLevel(scope.tokens, open + 1, close);
    const arg = (index: number) => {
      const range = args[index];
      return range ? this.evaluate(scope, range[0], range[1], depth + 1) : null;
    };
    if (names.join(".") === "process.cwd")
      return { text: packageDir(this.root, scope.file), partial: false };
    if (callee === "fileURLToPath" || callee === "toString") {
      if (callee === "toString") {
        const head = this.name(scope, namespace, depth);
        return head;
      }
      return arg(0);
    }
    if (callee === "URL") {
      const target = arg(0);
      const base = args.length > 1 ? arg(1) : null;
      if (!target || target.partial)
        return base && target ? joinUrl(base, target) : null;
      if (!base) return null;
      return joinUrl(base, target);
    }
    if (namespace && !PATH_NAMESPACE.test(namespace)) return null;
    if (
      !namespace &&
      !PATH_MODULES.has((scope.home ?? scope).imports.get(callee)?.spec ?? "")
    )
      return null;
    if (args.length === 0) return null;
    if (callee === "dirname") {
      const value = arg(0);
      return value && !value.partial
        ? { text: dirname(value.text), partial: false }
        : null;
    }
    if (callee === "join" || callee === "resolve") {
      let text = "";
      for (let index = 0; index < args.length; index++) {
        const value = arg(index);
        if (!value)
          return index === 0 ? null : { text: `${text}/`, partial: true };
        text =
          callee === "resolve" && isAbsolute(value.text)
            ? value.text
            : index === 0
              ? value.text
              : join(text, value.text);
        if (value.partial) return { text, partial: true };
      }
      return {
        text: callee === "resolve" ? resolve(text) : join(text),
        partial: false,
      };
    }
    return null;
  }
}

function joinUrl(base: PathValue, target: PathValue): PathValue {
  const dir = base.text.endsWith("/") ? base.text : dirname(base.text);
  return { text: join(dir, target.text), partial: target.partial };
}

function splitOn(
  tokens: Token[],
  start: number,
  end: number,
  operator: string,
): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let from = start;
  for (let at = start; at < end; at++) {
    const token = tokens[at];
    if (token.kind === "punct" && OPEN.has(token.text))
      at = matching(tokens, at);
    else if (isPunct(token, operator)) {
      ranges.push([from, at]);
      from = at + 1;
    }
  }
  ranges.push([from, end]);
  return ranges;
}

function expressionEnd(tokens: Token[], start: number): number {
  for (let at = start; at < tokens.length; at++) {
    const token = tokens[at];
    if (token.kind !== "punct") continue;
    if (OPEN.has(token.text)) at = matching(tokens, at);
    else if (token.text === ";" || token.text === "," || CLOSE.has(token.text))
      return at;
  }
  return tokens.length;
}

function collectDeclarations(scope: Scope): void {
  const tokens = scope.tokens;
  for (let at = 0; at < tokens.length; at++) {
    const token = tokens[at];
    if (token.kind !== "id") continue;
    if (["const", "let", "var"].includes(token.text)) {
      const name = tokens[at + 1];
      if (name?.kind !== "id") continue;
      let eq = at + 2;
      if (isPunct(tokens[eq], ":")) {
        while (
          eq < tokens.length &&
          !isPunct(tokens[eq], "=") &&
          !isPunct(tokens[eq], ";")
        ) {
          if (
            tokens[eq].kind === "punct" &&
            OPEN.has((tokens[eq] as { text: string }).text)
          )
            eq = matching(tokens, eq);
          eq++;
        }
      }
      if (!isPunct(tokens[eq], "=")) continue;
      if (!scope.bindings.has(name.text))
        scope.bindings.set(name.text, [eq + 1, expressionEnd(tokens, eq + 1)]);
    } else if (token.text === "import" && isPunct(tokens[at + 1], "{")) {
      const close = matching(tokens, at + 1);
      const from = tokens[close + 1];
      const spec = tokens[close + 2];
      if (from?.kind !== "id" || from.text !== "from" || spec?.kind !== "str")
        continue;
      for (const [start, end] of splitTopLevel(tokens, at + 2, close)) {
        const parts = tokens
          .slice(start, end)
          .filter((part) => part.kind === "id") as Array<{ text: string }>;
        const names = parts
          .map((part) => part.text)
          .filter((name) => name !== "type");
        if (names.length === 0) continue;
        const local =
          names.length === 3 && names[1] === "as" ? names[2] : names[0];
        scope.imports.set(local, { spec: spec.text, name: names[0] });
      }
    }
  }
}

export function packageDir(root: string, file: string): string {
  for (let dir = dirname(file); dir.startsWith(root); dir = dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    if (dir === root) break;
  }
  return root;
}

const PATH_LIKE = /^[\w@.$-][\w@.$/-]*$/;

const FILE_NAME = /\.[A-Za-z0-9]+$/;

export type PathKind = (path: string) => "file" | "dir" | null;

export function pathKinds(): PathKind {
  const kinds = new Map<string, "file" | "dir" | null>();
  return (path) => {
    let kind = kinds.get(path);
    if (kind !== undefined) return kind;
    try {
      const stat = statSync(path);
      kind = stat.isFile() ? "file" : stat.isDirectory() ? "dir" : null;
    } catch {
      kind = null;
    }
    kinds.set(path, kind);
    return kind;
  };
}

function inside(root: string, path: string): boolean {
  return (
    path.startsWith(`${root}${sep}`) &&
    !path.includes(`${sep}node_modules${sep}`)
  );
}

function existingDirPrefix(
  kindOf: PathKind,
  root: string,
  path: string,
): string {
  for (let dir = path; dir.startsWith(root); dir = dirname(dir)) {
    if (kindOf(dir) === "dir") return dir;
    if (dir === root) break;
  }
  return root;
}

type CallSite = {
  names: string[];
  open: number;
  close: number;
  start: number;
  builder: boolean;
  initializer: boolean;
};

function isBuilder(names: string[]): boolean {
  if (names.length === 1) return PATH_BUILDERS.has(names[0]);
  return (
    PATH_BUILDERS.has(names.at(-1)!) &&
    PATH_NAMESPACE.test(names.slice(0, -1).join("."))
  );
}

function callSites(tokens: Token[]): CallSite[] {
  const all: CallSite[] = [];
  for (let at = 1; at < tokens.length; at++) {
    if (!isPunct(tokens[at], "(") || tokens[at - 1].kind !== "id") continue;
    const names = [(tokens[at - 1] as { text: string }).text];
    let back = at - 2;
    while (isPunct(tokens[back], ".") && tokens[back - 1]?.kind === "id") {
      names.unshift((tokens[back - 1] as { text: string }).text);
      back -= 2;
    }
    let before = tokens[back];
    if (
      before?.kind === "id" &&
      (before.text === "function" || before.text === "async")
    )
      continue;
    if (NOT_CALLS.has(names[0]) && names.length === 1) continue;
    let start = back + 1;
    if (before?.kind === "id" && before.text === "new") {
      start = back;
      before = tokens[--back];
    }
    const builder = isBuilder(names);
    const initializer = builder && isPunct(before, "=");
    all.push({
      names,
      open: at,
      close: matching(tokens, at),
      start,
      builder,
      initializer,
    });
  }
  const builders = all.filter((site) => site.builder);
  return all.filter(
    (site) =>
      !site.initializer &&
      (!site.builder ||
        !builders.some(
          (outer) =>
            outer !== site && outer.open < site.open && site.open < outer.close,
        )),
  );
}

function arrayLiterals(tokens: Token[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (let at = 0; at < tokens.length; at++) {
    if (!isPunct(tokens[at], "[")) continue;
    const before = tokens[at - 1];
    if (before?.kind === "id" || isPunct(before, ")") || isPunct(before, "]"))
      continue;
    ranges.push([at + 1, matching(tokens, at)]);
  }
  return ranges;
}

function propertyValues(tokens: Token[]): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  for (let at = 1; at < tokens.length; at++) {
    if (!isPunct(tokens[at], "{")) continue;
    const before = tokens[at - 1];
    if (!isPunct(before, "(") && !isPunct(before, ",")) continue;
    const close = matching(tokens, at);
    for (const [start, end] of splitTopLevel(tokens, at + 1, close)) {
      if (tokens[start]?.kind === "id" && isPunct(tokens[start + 1], ":"))
        ranges.push([start + 2, end]);
    }
  }
  return ranges;
}

function stringLiterals(tokens: Token[], out: string[] = []): string[] {
  for (const token of tokens) {
    if (token.kind === "str") out.push(token.text);
    else if (token.kind === "tpl") {
      if (token.parts.length === 1) out.push(token.parts[0] as string);
      for (const part of token.parts)
        if (typeof part !== "string") stringLiterals(part, out);
    }
  }
  return out;
}

export type FileReads = {
  files: Set<string>;
  dirs: Set<string>;
  partials: Set<string>;
  bases: Set<string>;
  literals: Iterable<string>;
};

export function pathReads(
  evaluator: PathEvaluator,
  root: string,
  file: string,
  text: string,
): FileReads {
  const scope = evaluator.scopeOf(file, text);
  const kindOf = evaluator.kindOf;
  const reads: FileReads = {
    files: new Set(),
    dirs: new Set(),
    partials: new Set(),
    bases: new Set(),
    literals: [],
  };
  const consider = (value: PathValue | null, scans = false) => {
    if (!value || !isAbsolute(value.text)) return;
    if (value.partial) {
      const dir = resolve(
        value.text.endsWith("/") ? value.text : dirname(value.text),
      );
      if (!inside(root, dir) && dir !== root) return;
      const prefix = existingDirPrefix(kindOf, root, dir);
      if (scans) reads.dirs.add(prefix);
      else reads.partials.add(prefix);
      return;
    }
    const path = resolve(value.text);
    if (!inside(root, path) && path !== root) return;
    const kind = kindOf(path);
    if (kind === "file" || (kind === null && path !== root))
      reads.files.add(path);
    else if (kind === "dir") {
      reads.dirs.add(path);
      reads.bases.add(path);
    }
  };
  for (const site of callSites(scope.tokens)) {
    if (site.builder) {
      consider(evaluator.evaluate(scope, site.start, site.close + 1));
      continue;
    }
    const scans = DIRECTORY_SINK.test(site.names.at(-1)!);
    for (const [start, end] of splitTopLevel(
      scope.tokens,
      site.open + 1,
      site.close,
    ))
      consider(evaluator.evaluate(scope, start, end), scans);
  }
  for (const [open, close] of arrayLiterals(scope.tokens)) {
    for (const [start, end] of splitTopLevel(scope.tokens, open, close))
      consider(evaluator.evaluate(scope, start, end));
  }
  for (const [start, end] of propertyValues(scope.tokens))
    consider(evaluator.evaluate(scope, start, end));
  for (const partial of reads.partials) reads.bases.add(partial);
  reads.literals = stringLiterals(scope.tokens).filter(
    (literal) =>
      PATH_LIKE.test(literal) && !literal.startsWith("@") && literal.length > 1,
  );
  return reads;
}

export function resolveLiterals(
  kindOf: PathKind,
  root: string,
  reads: Pick<FileReads, "files" | "dirs" | "partials" | "bases" | "literals">,
  bases: Iterable<string>,
): TextReads {
  const files = new Set(reads.files);
  const dirs = new Set(reads.dirs);
  const matched = new Set<string>();
  for (const base of new Set(bases)) {
    for (const literal of reads.literals) {
      const path = join(base, literal);
      if (!inside(root, path)) continue;
      const kind = kindOf(path);
      if (kind === null && FILE_NAME.test(literal) && reads.bases.has(base)) {
        files.add(path);
        matched.add(base);
        continue;
      }
      if (kind === "file" && /[./]/.test(literal)) files.add(path);
      else if (
        kind === "dir" &&
        !literal.startsWith(".") &&
        (literal.includes("/") || reads.partials.has(base))
      )
        dirs.add(path);
      else continue;
      matched.add(base);
    }
  }
  for (const partial of reads.partials)
    if (!matched.has(partial)) dirs.add(partial);
  return { files: [...files].sort(), dirs: [...dirs].sort() };
}
