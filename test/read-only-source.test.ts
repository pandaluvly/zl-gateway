import { readFile, readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, it } from "vitest";

// Danh sách cho phép: gateway chỉ đọc. Thêm tên vào đây là mở thêm quyền trên tài khoản Zalo thật.
const ALLOWED_API_MEMBERS = new Set(["login", "loginQR", "listener", "getOwnId", "getAllGroups", "getGroupInfo", "getUserInfo", "getContext",
  // Đọc thêm (spec 2026-12-22 Phần B, B1): chỉ đọc, qua RealZaloClient.read.
  "getPollDetail", "getListReminder", "getReminderResponses", "getListBoard", "getPendingGroupMembers", "getGroupBlockedMember",
  "getGroupLinkDetail", "getAllFriends", "getAliasList", "getSentFriendRequest", "getLabels", "getPinConversations", "getMute",
  "getArchivedChatList", "getHiddenConversations", "searchSticker", "getStickersDetail", "getAutoReplyList",
  // Đọc bạn bè (spec 2026-12-24 B4 §5).
  "getFriendRecommendations", "getFriendRequestStatus", "getAutoDeleteChat", "fetchAccountInfo", "getSettings",
  // Ngân hàng (spec 2026-12-29 đổi ảnh, thẻ ngân hàng).
  "getListBankAccount"]);
const CLIENT = "src/zalo/client.ts";
const TYPES = "src/zalo/zcaTypes.ts";
// Gửi tin (ADR-001 mục 6): client.ts gọi `this.api.sendMessage` ở đúng method RealZaloClient.sendMessage;
// ngoài client, chỉ OUTBOX được gọi `.sendMessage(`; chỉ OUTBOX_API được dùng module outbox.
const OUTBOX = "src/outbox/index.ts";
const OUTBOX_API = "src/api/outbox.ts";
const SEND_CALL = /\.sendMessage\s*\(/g;
// Gửi dạng khác (spec 2026-12-22 B2): các lệnh này chỉ được gọi trong RealZaloClient.sendSpecial; `.sendSpecial(` chỉ ở OUTBOX.
const SPECIAL_SEND_MEMBERS = new Set(["sendSticker", "sendCard", "sendLink", "forwardMessage",
  // Tin thoại, video (spec 2026-12-29).
  "sendVoice", "sendVideo"]);
// Tải file lên Zalo trước khi gửi tin thoại, video: chỉ trong RealZaloClient.uploadMedia; `.uploadMedia(` chỉ ở OUTBOX.
const UPLOAD_MEMBER = "uploadAttachment";
const UPLOAD_CALL = /\.uploadMedia\s*\(/g;
const SPECIAL_CALL = /\.sendSpecial\s*\(/g;
// Thao tác thường (spec 2026-12-22 B3): các lệnh này chỉ được gọi trong RealZaloClient.act; `.act(` chỉ ở ACTIONS;
// module actions chỉ được nạp ở ACTIONS_API.
const ACTION_MEMBERS = new Set(["createPoll", "votePoll", "lockPoll", "addPollOptions", "sharePoll", "createReminder", "editReminder", "removeReminder",
  "createNote", "editNote", "addReaction", "undo", "deleteMessage", "setPinnedConversations", "setMute", "updateArchivedChatList", "addUnreadMark",
  "removeUnreadMark", "addQuickMessage", "updateQuickMessage", "removeQuickMessage", "updateLabels",
  "createAutoReply", "updateAutoReply", "deleteAutoReply",
  // Việc nặng với nhóm (spec 2026-12-24 B4 §3, §4).
  "createGroup", "changeGroupName", "updateGroupSettings", "addUserToGroup", "removeUserFromGroup", "inviteUserToGroups", "reviewPendingMemberRequest",
  "addGroupDeputy", "removeGroupDeputy", "addGroupBlockedMember", "removeGroupBlockedMember", "enableGroupLink", "disableGroupLink",
  "changeGroupOwner", "leaveGroup", "disperseGroup", "upgradeGroupToCommunity",
  // Bạn bè (spec 2026-12-24 B4 §5).
  "sendFriendRequest", "undoFriendRequest", "acceptFriendRequest", "rejectFriendRequest", "removeFriend", "blockUser", "unblockUser", "blockViewFeed", "changeFriendAlias", "removeFriendAlias",
  // Hội thoại và hồ sơ (spec 2026-12-24 B4 §6).
  "deleteChat", "updateAutoDeleteChat", "updateProfile", "updateProfileBio", "updateSettings",
  // Ảnh, ngân hàng (spec 2026-12-29 đổi ảnh, thẻ ngân hàng).
  "changeAccountAvatar", "changeGroupAvatar", "sendBankCard", "createBankAccount", "updateBankAccount", "deleteBankAccount"]);
const ACTIONS = "src/actions/index.ts";
const ACTIONS_API = "src/api/actions.ts";
const ACT_CALL = /\.act\s*\(/g;

/** `this.api.<member>` nằm thẳng trong method `method` của class RealZaloClient. */
const isInsideClientMethod = (path: string, node: ts.Node, method: string): boolean => {
  if (path !== CLIENT) return false;
  let current: ts.Node | undefined = node.parent;
  while (current && !ts.isMethodDeclaration(current) && !ts.isFunctionLike(current)) current = current.parent;
  if (!current || !ts.isMethodDeclaration(current) || current.name.getText() !== method) return false;
  const owner = current.parent;
  return ts.isClassDeclaration(owner) && owner.name?.text === "RealZaloClient";
};
const isAllowedSend = (path: string, node: ts.Node): boolean => isInsideClientMethod(path, node, "sendMessage");

const isApiReference = (node: ts.Node): boolean => {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === "api";
  if (ts.isElementAccessExpression(node)) return ts.isStringLiteralLike(node.argumentExpression) && node.argumentExpression.text === "api";
  if (!ts.isIdentifier(node) || node.text !== "api") return false;
  const parent = node.parent;
  // Bỏ qua tên khai báo và tên thuộc tính; chỉ xét chỗ dùng giá trị.
  return !(ts.isParameter(parent) || ts.isVariableDeclaration(parent) || ts.isPropertyDeclaration(parent)
    || ts.isPropertyAssignment(parent) || ts.isPropertyAccessExpression(parent) && parent.name === node);
};

/** Bỏ qua ngoặc, `as`, `!`, `await` bọc quanh một biểu thức. */
const unwrap = (node: ts.Node): ts.Node => {
  let current = node;
  while (ts.isParenthesizedExpression(current.parent) || ts.isAsExpression(current.parent)
    || ts.isNonNullExpression(current.parent) || ts.isAwaitExpression(current.parent)) current = current.parent;
  return current;
};

const memberOf = (node: ts.Node): string | null | undefined => {
  const parent = node.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return parent.name.text;
  if (ts.isElementAccessExpression(parent) && parent.expression === node) {
    return ts.isStringLiteralLike(parent.argumentExpression) ? parent.argumentExpression.text : null;
  }
  return undefined;
};

const isTruthinessCheck = (node: ts.Node): boolean => {
  const parent = node.parent;
  return ts.isIfStatement(parent) && parent.expression === node
    || ts.isPrefixUnaryExpression(parent) && parent.operator === ts.SyntaxKind.ExclamationToken;
};

const isAssignmentTarget = (node: ts.Node): boolean =>
  ts.isBinaryExpression(node.parent) && node.parent.left === node && node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;

/** `this.api = await new Zalo(...).login(...)` là cách duy nhất được tạo đối tượng API. */
const isStoredLogin = (created: ts.NewExpression): boolean => {
  const access = created.parent;
  if (!ts.isPropertyAccessExpression(access) || !["login", "loginQR"].includes(access.name.text)) return false;
  if (!ts.isCallExpression(access.parent)) return false;
  const value = unwrap(access.parent);
  return ts.isBinaryExpression(value.parent) && value.parent.right === value && value.parent.left.getText() === "this.api";
};

export function violations(path: string, text: string): string[] {
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const report = (node: ts.Node, reason: string) => {
    found.push(`${path}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1} ${reason}: ${node.parent.getText().slice(0, 80)}`);
  };

  const visit = (node: ts.Node): void => {
    // zca-js chỉ được import ở client.ts và file gom type.
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier
      && ts.isStringLiteral(node.moduleSpecifier) && node.moduleSpecifier.text.includes("zca-js")
      && path !== CLIENT && path !== TYPES) report(node.moduleSpecifier, "zca-js import outside the client");
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword
      && node.arguments[0]?.getText().includes("zca-js")) report(node, "dynamic zca-js import");

    if (path === CLIENT && ts.isIdentifier(node) && node.text === "zca" && !ts.isNamespaceImport(node.parent)
      && memberOf(unwrap(node)) !== "Zalo") report(node, "zca namespace used for something other than Zalo");
    if (path === CLIENT && ts.isNewExpression(node) && node.expression.getText() === "Zalo" && !isStoredLogin(node)) {
      report(node, "Zalo instance not stored straight into this.api");
    }

    if (isApiReference(node)) {
      const value = unwrap(node);
      const member = memberOf(value);
      if (member !== undefined) {
        if (member === "sendMessage" && isAllowedSend(path, value)) { /* chỗ gửi duy nhất */ }
        else if (member !== null && SPECIAL_SEND_MEMBERS.has(member) && isInsideClientMethod(path, value, "sendSpecial")) { /* gửi dạng khác */ }
        else if (member === UPLOAD_MEMBER && isInsideClientMethod(path, value, "uploadMedia")) { /* tải file lên */ }
        else if (member !== null && ACTION_MEMBERS.has(member) && isInsideClientMethod(path, value, "act")) { /* thao tác thường */ }
        else if (member === null || !ALLOWED_API_MEMBERS.has(member)) report(value, "member not in the allow list");
      } else if (!isAssignmentTarget(value) && !isTruthinessCheck(value)) {
        report(value, "API object escapes (alias, argument, return, …)");
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

async function files(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => entry.isDirectory() ? files(join(directory, entry.name)) : [join(directory, entry.name)]))).flat();
}

describe("read-only Zalo boundary", () => {
  it("uses only allow-listed members of the zca-js API outside the outbox", async () => {
    const paths = (await files(join(process.cwd(), "src")))
      .map((path) => relative(process.cwd(), path))
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts") && !path.startsWith("src/outbox/"));
    expect(paths).toContain(CLIENT);
    const found = await Promise.all(paths.map(async (path) => violations(path, await readFile(path, "utf8"))));
    expect(found.flat()).toEqual([]);
  });

  // Bật gửi (spec 2026-12-17 §4.2): đường gửi DUY NHẤT là OUTBOX → ZaloClient.sendMessage → this.api.sendMessage trong client.ts.
  it("allows .sendMessage( only in the outbox and in the one client method, and the outbox module only in the outbox API", async () => {
    const paths = (await files(join(process.cwd(), "src")))
      .map((path) => relative(process.cwd(), path))
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"));
    const sources = await Promise.all(paths.map(async (path) => ({ path, text: await readFile(path, "utf8") })));
    const outbox = sources.filter(({ path }) => path.startsWith("src/outbox/"));
    const others = sources.filter(({ path }) => !path.startsWith("src/outbox/"));
    const calls = (text: string) => [...text.matchAll(SEND_CALL)].length;

    // Outbox không đụng zca-js trực tiếp; nó gọi qua ZaloClient.
    expect(outbox.flatMap(({ path, text }) => violations(path, text))).toEqual([]);
    expect(sources.filter(({ path, text }) => path !== OUTBOX && path !== CLIENT && calls(text) > 0).map(({ path }) => path)).toEqual([]);
    expect(calls(sources.find(({ path }) => path === OUTBOX)?.text ?? "")).toBe(1);
    expect(calls(sources.find(({ path }) => path === CLIENT)?.text ?? "")).toBe(1);
    // `.sendSpecial(` (gửi sticker, danh thiếp, link, chuyển tiếp) chỉ được gọi ở OUTBOX, đúng một chỗ.
    const specialCalls = (text: string) => [...text.matchAll(SPECIAL_CALL)].length;
    expect(sources.filter(({ path, text }) => path !== OUTBOX && specialCalls(text) > 0).map(({ path }) => path)).toEqual([]);
    expect(specialCalls(sources.find(({ path }) => path === OUTBOX)?.text ?? "")).toBe(1);
    const uploadCalls = (text: string) => [...text.matchAll(UPLOAD_CALL)].length;
    expect(sources.filter(({ path, text }) => path !== OUTBOX && uploadCalls(text) > 0).map(({ path }) => path)).toEqual([]);
    expect(uploadCalls(sources.find(({ path }) => path === OUTBOX)?.text ?? "")).toBe(1);
    // Module outbox chỉ được nạp ở file route outbox.
    expect(others.filter(({ path, text }) => path !== OUTBOX_API && /["'][./]*\/outbox(\/[^"']*)?["']/.test(text)).map(({ path }) => path)).toEqual([]);
  });

  it("allows .act( only in the action queue, and the action modules only in the action API", async () => {
    const paths = (await files(join(process.cwd(), "src")))
      .map((path) => relative(process.cwd(), path))
      .filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"));
    const sources = await Promise.all(paths.map(async (path) => ({ path, text: await readFile(path, "utf8") })));
    const calls = (text: string) => [...text.matchAll(ACT_CALL)].length;
    expect(sources.filter(({ path, text }) => path !== ACTIONS && calls(text) > 0).map(({ path }) => path)).toEqual([]);
    expect(calls(sources.find(({ path }) => path === ACTIONS)?.text ?? "")).toBe(1);
    expect(sources.filter(({ path, text }) => path !== ACTIONS_API && !path.startsWith("src/actions/") && /["'][./]*\/actions(\/[^"']*)?["']/.test(text)).map(({ path }) => path)).toEqual([]);
    // Hàng chờ thao tác không gửi tin.
    const actions = sources.find(({ path }) => path === ACTIONS)?.text ?? "";
    expect([...actions.matchAll(SEND_CALL)].length + [...actions.matchAll(SPECIAL_CALL)].length + [...actions.matchAll(UPLOAD_CALL)].length).toBe(0);
  });

  // Việc nặng (spec 2026-12-23): câu trả lời của chủ tài khoản chỉ được ghi từ lượt bấm nút và lệnh CLI.
  it("lets only the confirmation flow and the CLI record the owner's answer", async () => {
    const paths = (await files(join(process.cwd(), "src"))).map((path) => relative(process.cwd(), path)).filter((path) => path.endsWith(".ts") && !path.endsWith(".test.ts"));
    const sources = await Promise.all(paths.map(async (path) => ({ path, text: await readFile(path, "utf8") })));
    const using = (pattern: RegExp) => sources.filter(({ text }) => pattern.test(text)).map(({ path }) => path).sort();
    expect(using(/\banswerConfirmation\b/)).toEqual(["src/actions/confirm.ts", "src/confirm/cli.ts", "src/confirm/store.ts"]);
    expect(using(/\bclaimApproved\b/)).toEqual(["src/actions/confirm.ts", "src/confirm/store.ts"]);
    expect(using(/\bparamsHash\b/)).toEqual(["src/actions/confirm.ts", "src/actions/index.ts"]);
  });

  it("allows action members only inside RealZaloClient.act", () => {
    expect(violations(CLIENT, "class RealZaloClient { async act() { return this.api.createPoll(a, b); } }")).toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async read() { return this.api.undo(a, b, c); } }")).not.toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async act() { return this.api.updateActiveStatus(a); } }")).not.toEqual([]);
    expect(violations("src/actions/index.ts", "class RealZaloClient { async act() { return this.api.addReaction(a, b); } }")).not.toEqual([]);
  });

  it("allows special sends only inside RealZaloClient.sendSpecial", () => {
    expect(violations(CLIENT, "class RealZaloClient { async sendSpecial() { return this.api.sendSticker(a, b, c); } }")).toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async sendMessage() { return this.api.sendSticker(a, b, c); } }")).not.toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async read() { return this.api.forwardMessage(a, b, c); } }")).not.toEqual([]);
    expect(violations("src/api/x.ts", "class RealZaloClient { async sendSpecial() { return this.api.sendCard(a, b, c); } }")).not.toEqual([]);
  });

  it("allows uploads only inside RealZaloClient.uploadMedia, and voice and video only as special sends", () => {
    expect(violations(CLIENT, "class RealZaloClient { async uploadMedia() { return this.api.uploadAttachment(a, b, c); } }")).toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async sendSpecial() { return this.api.uploadAttachment(a, b, c); } }")).not.toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async uploadMedia() { return this.api.sendVoice(a, b, c); } }")).not.toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async sendSpecial() { return this.api.sendVideo(a, b, c); } }")).toEqual([]);
    expect(violations("src/outbox/index.ts", "class RealZaloClient { async uploadMedia() { return this.api.uploadAttachment(a, b, c); } }")).not.toEqual([]);
  });

  it("allows this.api.sendMessage only inside RealZaloClient.sendMessage", () => {
    expect(violations(CLIENT, "class RealZaloClient { async sendMessage() { return this.api.sendMessage(a, b, c); } }")).toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async other() { return this.api.sendMessage(a, b, c); } }")).not.toEqual([]);
    expect(violations(CLIENT, "class Other { async sendMessage() { return this.api.sendMessage(a, b, c); } }")).not.toEqual([]);
    expect(violations("src/listener/x.ts", "class RealZaloClient { async sendMessage() { return this.api.sendMessage(a, b, c); } }")).not.toEqual([]);
    expect(violations(CLIENT, "class RealZaloClient { async sendMessage() { const f = () => this.api.sendMessage(a); } }")).not.toEqual([]);
  });

  it.each([
    "this.api.deleteMessage(x);",
    "this.api?.sendMessage(x);",
    "(this.api as any).addReaction(x);",
    "this.api['leaveGroup'](x);",
    "this.api[name](x);",
    "const alias = this.api; alias.deleteMessage(x);",
    "const { deleteMessage } = this.api;",
    "send(this.api);",
    "(client as any).api.undo(x);",
    "const other = await new Zalo().login(c); other.deleteMessage(x);",
    "(zca as any).somethingElse();",
  ])("rejects %s", (statement) => {
    expect(violations(CLIENT, `class C { async f() { ${statement} } }`)).not.toEqual([]);
  });

  it("rejects importing zca-js anywhere else", () => {
    expect(violations("src/listener/x.ts", 'import { Zalo } from "zca-js";')).not.toEqual([]);
  });
});
