import { lstatSync, realpathSync } from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";
import type { ApprovalAspect } from "@codecast/policy/approval-decision";
import { projectRootOf } from "./approval-project-root";
import {
  claudeToolRequest,
  codexApprovalRequest,
  type PermissionRuleRequest,
} from "@codecast/policy/permissionRules";

const inertTools = new Set([
  "taskcreate",
  "taskupdate",
  "tasklist",
  "taskget",
  "todowrite",
  "enterplanmode",
]);
const protectedPaths = new Set([
  ".git",
  ".claude",
  ".codex",
  ".codecast",
  ".husky",
  ".mcp.json",
  ".envrc",
]);

export type ApprovalWorkspace = {
  cwd: string;
  gitRoot?: string;
  additional?: readonly string[];
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function canonicalPath(path: string): string | undefined {
  const missing: string[] = [];
  let ancestor = path;
  for (;;) {
    try {
      return join(realpathSync.native(ancestor), ...missing.reverse());
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") return;
      try {
        if (lstatSync(ancestor).isSymbolicLink()) return;
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code !== "ENOENT") return;
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) return;
      missing.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

function within(path: string, root: string) {
  const tail = relative(root, path);
  return (
    tail === "" ||
    (tail !== ".." && !tail.startsWith(`..${sep}`) && !isAbsolute(tail))
  );
}

function shielded(path: string) {
  return path.split(sep).some((part) => protectedPaths.has(part.toLowerCase()));
}

export function classifyFiles(
  key: "edit" | "read",
  files: readonly string[],
  workspace: ApprovalWorkspace,
): ApprovalAspect {
  const paths = files.map((file) => resolve(workspace.cwd, file));
  const canonical = paths.map(canonicalPath);
  const roots = [
    workspace.cwd,
    workspace.gitRoot ?? projectRootOf(workspace.cwd),
    ...(workspace.additional ?? []),
  ].flatMap((root) =>
    root ? (canonicalPath(resolve(workspace.cwd, root)) ?? []) : [],
  );
  const patterns = [
    ...new Set(
      paths.flatMap((path, index) => [path, canonical[index] ?? path]),
    ),
  ];
  if (!paths.length)
    return {
      permission: key,
      class: "opaque",
      patterns,
      always: [],
      opaque: true,
    };
  if (canonical.some((path) => path === undefined))
    return {
      permission: key,
      class: "protected",
      patterns,
      always: [],
      opaque: true,
    };
  const editedProtected = key === "edit" && patterns.some(shielded);
  const inside = canonical.every((path) =>
    roots.some((root) => within(path!, root)),
  );
  return {
    permission: key,
    class: inside && !editedProtected ? "plain" : "protected",
    patterns,
    always:
      inside && !editedProtected
        ? canonical.map((path) => path!).filter((path) => !/[*?]/.test(path))
        : [],
  };
}

function aspect(request: PermissionRuleRequest): ApprovalAspect {
  return { ...request, class: request.opaque ? "opaque" : "plain" };
}

function unknownApproval(): ApprovalAspect {
  return { permission: "*", patterns: [], always: [], class: "unclassified" };
}

function ordered(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(ordered).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${ordered((value as Record<string, unknown>)[key])}`,
      )
      .join(",")}}`;
  return JSON.stringify(value) ?? "null";
}

function mcpAspect(
  server: string,
  tool: string,
  args: unknown,
): ApprovalAspect {
  const pattern = `${tool} ${ordered(record(args))}`;
  const opaque = pattern.length > 4_000;
  return {
    permission: `mcp__${server}__${tool}`.toLowerCase(),
    class: opaque ? "opaque" : "plain",
    patterns: [pattern],
    always: opaque ? [] : [pattern],
    opaque,
  };
}

function direct(permission: string, value: unknown): ApprovalAspect {
  if (typeof value !== "string" || !value.trim()) {
    return {
      permission,
      patterns: [],
      always: [],
      class: "opaque",
      opaque: true,
    };
  }
  return { permission, patterns: [value], always: [value], class: "plain" };
}

export function classifyClaudeTool(
  tool: string,
  input: Record<string, unknown>,
  workspace: ApprovalWorkspace,
): ApprovalAspect {
  const lower = tool.toLowerCase();
  if (inertTools.has(lower))
    return { permission: lower, patterns: ["*"], always: [], class: "inert" };
  if (lower === "askuserquestion" || lower === "exitplanmode")
    return {
      permission: lower === "exitplanmode" ? "plan" : "question",
      patterns: [],
      always: [],
      class: "question",
    };
  if (tool.startsWith("mcp__")) {
    const tail = tool.slice("mcp__".length);
    const at = tail.indexOf("__");
    return at > 0 && at < tail.length - 2
      ? mcpAspect(tail.slice(0, at), tail.slice(at + 2), input)
      : unknownApproval();
  }
  if (
    tool === "Unclassified" ||
    (tool === "Bash" && typeof input.command !== "string")
  )
    return unknownApproval();
  if (tool === "Glob" && typeof input.pattern === "string") {
    const base = typeof input.path === "string" ? input.path : workspace.cwd;
    const prefix = input.pattern.split(/[?*{\[]/, 1)[0]!;
    const concrete = prefix.endsWith(sep)
      ? prefix
      : prefix === input.pattern
        ? prefix
        : dirname(prefix);
    const location = classifyFiles(
      "read",
      [resolve(workspace.cwd, base, concrete)],
      workspace,
    );
    if (location.class === "protected") return location;
  }
  if (tool === "WebSearch") return direct("websearch", input.query);
  if (tool === "Task" || tool === "Agent")
    return direct("agent", input.subagent_type);
  const request = claudeToolRequest(tool, input, {
    cwd: workspace.cwd,
    root: workspace.gitRoot ?? workspace.cwd,
  });
  if (
    !request.opaque &&
    (request.permission === "edit" || request.permission === "read")
  )
    return classifyFiles(request.permission, request.patterns, workspace);
  if (
    request.permission === "bash" ||
    request.permission === "edit" ||
    request.permission === "read" ||
    request.permission === "webfetch"
  )
    return aspect(request);
  return { ...request, class: "opaque", always: [], opaque: true };
}

export function classifyCodexApproval(
  method: string,
  params: Record<string, unknown>,
  workspace: ApprovalWorkspace,
  fileChangePaths: readonly string[] = [],
): ApprovalAspect[] {
  if (method === "item/commandExecution/requestApproval") {
    const shell = codexApprovalRequest(method, params, {
      cwd: workspace.cwd,
      root: workspace.gitRoot ?? workspace.cwd,
    });
    if (!shell && params.kind !== "writeStdin") return [unknownApproval()];
    const command =
      params.kind === "writeStdin"
        ? {
            permission: "bash",
            patterns:
              typeof params.command === "string" ? [params.command] : [],
            class: "opaque" as const,
            opaque: true,
            always: [],
          }
        : aspect(shell!);
    const host = record(params.networkApprovalContext).host;
    return params.networkApprovalContext
      ? [
          command,
          direct(
            "network",
            typeof host === "string" ? host.toLowerCase() : host,
          ),
        ]
      : [command];
  }
  if (method === "item/fileChange/requestApproval") {
    const edit = classifyFiles("edit", fileChangePaths, workspace);
    return typeof params.grantRoot === "string"
      ? [
          edit,
          {
            ...direct("sandbox", resolve(workspace.cwd, params.grantRoot)),
            class: "protected",
            always: [],
          },
        ]
      : [edit];
  }
  if (method === "item/permissions/requestApproval")
    return [
      {
        permission: "sandbox",
        patterns: [ordered(record(params.permissions))],
        class: "protected",
        always: [],
      },
    ];
  if (method === "mcpServer/elicitation/request") {
    const meta = record(params._meta);
    if (meta.codex_approval_kind === "mcp_tool_call") {
      return typeof params.serverName === "string" &&
        typeof meta.tool_name === "string"
        ? [mcpAspect(params.serverName, meta.tool_name, meta.tool_params)]
        : [unknownApproval()];
    }
    if (
      !meta.codex_approval_kind &&
      (params.mode === "url" ||
        params.mode === "form" ||
        params.mode === "openaiForm" ||
        params.mode === "openai/form")
    )
      return [
        { permission: "question", patterns: [], always: [], class: "question" },
      ];
  }
  if (method === "item/tool/requestUserInput")
    return [
      { permission: "question", patterns: [], always: [], class: "question" },
    ];
  return [unknownApproval()];
}

export function codexSafeCommand(
  params: Record<string, unknown>,
  workspace: ApprovalWorkspace,
) {
  const actions = params.commandActions;
  return (
    !params.networkApprovalContext &&
    Array.isArray(actions) &&
    actions.length > 0 &&
    actions.every((value: unknown) => {
      const { type, path } = record(value);
      return (
        (type === "read" || type === "listFiles" || type === "search") &&
        typeof path === "string" &&
        !shielded(path) &&
        classifyFiles("read", [path], workspace).class === "plain" &&
        !shielded(canonicalPath(resolve(workspace.cwd, path)) ?? path)
      );
    })
  );
}
