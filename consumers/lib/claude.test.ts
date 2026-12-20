import { EventEmitter } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CLAUDE_ARGS, CLAUDE_ATTACHMENT_ARGS, parseStreamResult, runClaude, runClaudeWithAttachments, type Attachment, type ChildLike, type SpawnFn } from "./claude.js";

type Behaviour = { stdout?: string; code?: number; hang?: boolean };
type Seen = { command: string; args: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; cwdEntries: string[]; homeExists: boolean; stdin: string; killed: string[] };

function fakeSpawn(behaviour: Behaviour, seen: Partial<Seen>): SpawnFn {
  return (command, args, options) => {
    const emitter = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    seen.command = command;
    seen.args = args;
    seen.cwd = options.cwd;
    seen.env = options.env;
    seen.cwdEntries = readdirSync(options.cwd);
    seen.homeExists = existsSync(options.env.HOME ?? "");
    seen.killed = [];
    let input = "";
    stdin.on("data", (chunk: Buffer) => { input += chunk.toString("utf8"); });
    stdin.on("end", () => {
      seen.stdin = input;
      if (behaviour.hang) return;
      setImmediate(() => {
        stderr.end("prompt echo should never be logged");
        stdout.end(behaviour.stdout ?? "");
        setImmediate(() => emitter.emit("close", behaviour.code ?? 0, null));
      });
    });
    const child: ChildLike = {
      stdin,
      stdout,
      stderr,
      kill: (signal) => { seen.killed?.push(String(signal)); setImmediate(() => emitter.emit("close", null, signal ?? "SIGTERM")); return true; },
      on: (event: string, listener: (...args: never[]) => void) => emitter.on(event, listener as (...args: unknown[]) => void),
    } as ChildLike;
    return child;
  };
}

let root: string;
let logs: string[];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-test-"));
  logs = [];
  vi.spyOn(console, "log").mockImplementation((line: string) => { logs.push(line); });
  vi.spyOn(console, "error").mockImplementation((line: string) => { logs.push(line); });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await rm(root, { recursive: true, force: true });
});

const ok = JSON.stringify({ type: "result", is_error: false, result: "  Tóm tắt ngắn.  " });

describe("runClaude", () => {
  it("spawns claude with the exact flags, an empty temp cwd and a minimal env, then cleans up", async () => {
    const seen: Partial<Seen> = {};
    const result = await runClaude("PROMPT bí mật", { oauthToken: "sk-ant-oat-test", spawn: fakeSpawn({ stdout: ok }, seen), tmpRoot: root, path: "/usr/bin:/bin" });
    expect(result).toBe("Tóm tắt ngắn.");
    expect(seen.command).toBe("claude");
    expect(seen.args).toEqual(["-p", "--model", "sonnet", "--output-format", "json", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--setting-sources", ""]);
    expect(seen.args).toEqual(CLAUDE_ARGS);
    expect(seen.cwd?.startsWith(root)).toBe(true);
    expect(seen.cwdEntries).toEqual([]);
    expect(Object.keys(seen.env ?? {}).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
    expect(seen.env?.PATH).toBe("/usr/bin:/bin");
    expect(seen.env?.CLAUDE_CODE_OAUTH_TOKEN).toBe("sk-ant-oat-test");
    expect(seen.env?.HOME?.startsWith(root)).toBe(true);
    expect(seen.homeExists).toBe(true);
    expect(seen.stdin).toBe("PROMPT bí mật");
    expect(await readdir(root)).toEqual([]);
    expect(logs.join("\n")).not.toContain("bí mật");
    expect(logs.join("\n")).not.toContain("Tóm tắt");
  });

  it("returns null and kills the process on timeout", async () => {
    const seen: Partial<Seen> = {};
    const result = await runClaude("p", { oauthToken: "t", spawn: fakeSpawn({ hang: true }, seen), tmpRoot: root, timeoutMs: 30 });
    expect(result).toBeNull();
    expect(seen.killed).toEqual(["SIGKILL"]);
    expect(await readdir(root)).toEqual([]);
  });

  it("returns null when is_error is true", async () => {
    const stdout = JSON.stringify({ is_error: true, result: "Credit balance too low" });
    expect(await runClaude("p", { oauthToken: "t", spawn: fakeSpawn({ stdout }, {}), tmpRoot: root })).toBeNull();
    expect(logs.join("\n")).not.toContain("Credit");
  });

  it("returns null on non-zero exit, bad JSON, or empty result", async () => {
    expect(await runClaude("p", { oauthToken: "t", spawn: fakeSpawn({ stdout: ok, code: 1 }, {}), tmpRoot: root })).toBeNull();
    expect(await runClaude("p", { oauthToken: "t", spawn: fakeSpawn({ stdout: "not json" }, {}), tmpRoot: root })).toBeNull();
    expect(await runClaude("p", { oauthToken: "t", spawn: fakeSpawn({ stdout: JSON.stringify({ is_error: false, result: " " }) }, {}), tmpRoot: root })).toBeNull();
  });

  it("returns null when the binary cannot be spawned", async () => {
    const spawn: SpawnFn = () => { throw new Error("ENOENT"); };
    expect(await runClaude("p", { oauthToken: "t", spawn, tmpRoot: root })).toBeNull();
    expect(await readdir(root)).toEqual([]);
  });
});

describe("runClaudeWithAttachments", () => {
  const files: Attachment[] = [
    { kind: "pdf", mediaType: "application/pdf", bytes: Buffer.from("%PDF-1.7 NOI-DUNG-PDF") },
    { kind: "image", mediaType: "image/png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) },
  ];
  const stream = (...lines: unknown[]) => lines.map((line) => (typeof line === "string" ? line : JSON.stringify(line))).join("\n") + "\n";
  const okStream = stream(
    { type: "system", subtype: "init", tools: [] },
    { type: "assistant", message: { content: [{ type: "text", text: "nháp" }] } },
    { type: "rate_limit_event" },
    { type: "result", subtype: "success", is_error: false, result: "  Kết quả có tệp.  " },
  );

  it("spawns with stream-json flags (safety flags kept), sends exactly one JSON line with image/document/text blocks, parses the result line", async () => {
    const seen: Partial<Seen> = {};
    const result = await runClaudeWithAttachments("PROMPT bí mật", files, { oauthToken: "sk-ant-oat-test", spawn: fakeSpawn({ stdout: okStream }, seen), tmpRoot: root, path: "/usr/bin" });
    expect(result).toBe("Kết quả có tệp.");
    expect(seen.args).toEqual(CLAUDE_ATTACHMENT_ARGS);
    expect(seen.args).toEqual(["-p", "--model", "sonnet", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--tools", "", "--strict-mcp-config", "--no-session-persistence", "--setting-sources", ""]);
    expect(Object.keys(seen.env ?? {}).sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "HOME", "PATH"]);
    expect(seen.cwdEntries).toEqual([]);
    const lines = (seen.stdin ?? "").split("\n").filter((line) => line !== "");
    expect(lines).toHaveLength(1);
    expect(seen.stdin?.endsWith("\n")).toBe(true);
    expect(JSON.parse(lines[0]!)).toEqual({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "document", source: { type: "base64", media_type: "application/pdf", data: Buffer.from("%PDF-1.7 NOI-DUNG-PDF").toString("base64") } },
          { type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString("base64") } },
          { type: "text", text: "PROMPT bí mật" },
        ],
      },
    });
    expect(await readdir(root)).toEqual([]);
    const joined = logs.join("\n");
    expect(joined).not.toContain("bí mật");
    expect(joined).not.toContain("Kết quả");
    expect(joined).not.toContain(files[0]!.bytes.toString("base64"));
  });

  it("returns null on is_error, missing result line, broken JSON, non-zero exit, or timeout", async () => {
    const run = (behaviour: Behaviour, timeoutMs?: number) =>
      runClaudeWithAttachments("p", files, { oauthToken: "t", spawn: fakeSpawn(behaviour, {}), tmpRoot: root, ...(timeoutMs ? { timeoutMs } : {}) });
    expect(await run({ stdout: stream({ type: "system" }, { type: "result", is_error: true, result: "Prompt is too long" }) })).toBeNull();
    expect(await run({ stdout: stream({ type: "system" }, { type: "assistant" }) })).toBeNull();
    expect(await run({ stdout: "{not json\n" })).toBeNull();
    expect(await run({ stdout: okStream, code: 1 })).toBeNull();
    expect(await run({ hang: true }, 30)).toBeNull();
    expect(logs.join("\n")).not.toContain("too long");
    expect(await readdir(root)).toEqual([]);
  });

  it("keeps runClaude on the old single-JSON flags", async () => {
    const seen: Partial<Seen> = {};
    await runClaude("p", { oauthToken: "t", spawn: fakeSpawn({ stdout: ok }, seen), tmpRoot: root });
    expect(seen.args).toEqual(CLAUDE_ARGS);
    expect(seen.stdin).toBe("p");
  });
});

describe("parseStreamResult", () => {
  it("takes the LAST result line, skipping other and broken lines", () => {
    const out = [
      JSON.stringify({ type: "result", is_error: false, result: "cũ" }),
      "rác không phải json",
      JSON.stringify({ type: "assistant", result: "không phải result" }),
      JSON.stringify({ type: "result", is_error: false, result: "mới" }),
      "",
    ].join("\n");
    expect(parseStreamResult(out)).toBe("mới");
    expect(parseStreamResult("")).toBeNull();
    expect(parseStreamResult(JSON.stringify({ type: "result", is_error: false, result: "  " }))).toBeNull();
    expect(parseStreamResult(JSON.stringify({ type: "result", result: "thiếu is_error" }))).toBeNull();
  });
});
