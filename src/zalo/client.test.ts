import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeListener extends EventEmitter {
  start = vi.fn();
  stop = vi.fn();
  sendWs = vi.fn();
}
const listeners: FakeListener[] = [];
const sendMessage = vi.fn(async (): Promise<unknown> => ({ message: { msgId: 11 }, attachment: [] }));
const actions = { deleteMessage: vi.fn(async () => ({})), setMute: vi.fn(async () => ({})), addPollOptions: vi.fn(async () => ({})), removeReminder: vi.fn(async () => ({})),
  sendFriendRequest: vi.fn(async () => ""), blockViewFeed: vi.fn(async () => ""), changeFriendAlias: vi.fn(async () => ""),
  deleteChat: vi.fn(async () => ({ status: 0 })), updateProfile: vi.fn(async () => ""), updateSettings: vi.fn(async () => ""),
  updateProfileBio: vi.fn(async () => ""), updateAutoDeleteChat: vi.fn(async () => ""),
  sendVoice: vi.fn(async () => ({ msgId: 31 })), sendVideo: vi.fn(async () => ({ msgId: 32 })) };
const uploadAttachment = vi.fn(async (): Promise<unknown> => []);
const getSentFriendRequest = vi.fn(async (): Promise<unknown> => ({}));
const login = vi.fn(async () => {
  const listener = new FakeListener();
  listeners.push(listener);
  return { listener, getOwnId: () => "me", sendMessage, uploadAttachment, getSentFriendRequest, ...actions };
});

vi.mock("zca-js", () => ({ Zalo: class { login = login; loginQR = login; } }));

import { RealZaloClient } from "./client.js";
import { isLoginRejected } from "./loginError.js";
import { LoginThrottle } from "./loginThrottle.js";

const session = { getCredentials: async () => ({}) };

beforeEach(() => {
  listeners.length = 0;
  login.mockClear();
  sendMessage.mockClear();
  uploadAttachment.mockClear();
  for (const action of Object.values(actions)) action.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("RealZaloClient", () => {
  it("deletes for everyone only through its own call, and only in a group", async () => {
    vi.stubEnv("SEND_MODE", "approve");
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    const data = { msgId: "m1", cliMsgId: "c1", uidFrom: "11" };
    await client.act({ name: "deleteMessageForMe", threadId: "11", kind: "user", ...data });
    await client.act({ name: "deleteMessageForAll", threadId: "500", ...data });
    expect(actions.deleteMessage.mock.calls).toEqual([[{ data, threadId: "11", type: 0 }, true], [{ data, threadId: "500", type: 1 }, false]]);
  });

  it("deletes up to one message, writes the whole profile, and touches only the online setting", async () => {
    vi.stubEnv("SEND_MODE", "approve");
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    await client.act({ name: "deleteChat", threadId: "500", kind: "group", msgId: "m1", cliMsgId: "c1", ownerId: "11" });
    await client.act({ name: "updateProfile", profileName: "Tên", birthday: "1990-03-09", gender: 1 });
    await client.act({ name: "updateShowOnline", show: false });
    await client.act({ name: "updateProfileBio", text: "Bận" });
    await client.act({ name: "updateAutoDeleteChat", threadId: "500", kind: "group", ttlMs: 86_400_000 });
    expect(actions.deleteChat).toHaveBeenCalledWith({ ownerId: "11", cliMsgId: "c1", globalMsgId: "m1" }, "500", 1);
    expect(actions.updateProfile).toHaveBeenCalledWith({ profile: { name: "Tên", dob: "1990-03-09", gender: 1 } });
    expect(actions.updateSettings).toHaveBeenCalledWith("show_online_status", 0);
    expect(actions.updateProfileBio).toHaveBeenCalledWith("Bận");
    expect(actions.updateAutoDeleteChat).toHaveBeenCalledWith(86_400_000, "500", 1);
  });

  it("reads no sent friend request as an empty list, and any other error as an error", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    getSentFriendRequest.mockRejectedValueOnce(Object.assign(new Error("none"), { code: 112 }));
    expect(await client.read({ name: "getSentFriendRequest" })).toEqual({});
    getSentFriendRequest.mockRejectedValueOnce(Object.assign(new Error("other"), { code: 1 }));
    await expect(client.read({ name: "getSentFriendRequest" })).rejects.toMatchObject({ code: 1 });
  });

  it("passes the text first and the person second to zca-js for friends", async () => {
    vi.stubEnv("SEND_MODE", "approve");
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    await client.act({ name: "sendFriendRequest", uid: "11", text: "Chào" });
    await client.act({ name: "blockViewFeed", uid: "11", hide: true });
    await client.act({ name: "changeFriendAlias", uid: "11", alias: "Lan" });
    expect(actions.sendFriendRequest).toHaveBeenCalledWith("Chào", "11");
    expect(actions.blockViewFeed).toHaveBeenCalledWith(true, "11");
    expect(actions.changeFriendAlias).toHaveBeenCalledWith("Lan", "11");
  });

  it("asks for messages after a known one, never from the start of Zalo's queue", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    client.requestOldMessages("user", "11");
    client.requestOldMessages("group", "12");
    const frame = (cmd: number, lastId: string) => [{ version: 1, cmd, subCmd: 1, data: { first: false, lastId, preIds: [] } }];
    expect(listeners[0]?.sendWs.mock.calls).toEqual([frame(510, "11"), frame(511, "12")]);
  });

  it("rebinds listener handlers after login creates a new API instance", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    const handler = vi.fn();
    client.on("message", handler);

    await client.login();
    await client.login();

    expect(listeners).toHaveLength(2);
    expect(listeners[0]?.listeners("message")).toEqual([handler]);
    expect(listeners[1]?.listeners("message")).toEqual([handler]);
  });

  it("detaches handlers on stop so the old listener cannot report a close or crash on error", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    const closed = vi.fn();
    client.on("closed", closed);
    await client.login();
    client.start();

    client.stop();
    expect(listeners[0]?.stop).toHaveBeenCalledOnce();
    listeners[0]?.emit("closed", 1000);
    expect(() => listeners[0]?.emit("error", new Error("closed before open"))).not.toThrow();
    expect(closed).not.toHaveBeenCalled();

    client.start();
    listeners[0]?.emit("closed", 1006);
    expect(closed).toHaveBeenCalledOnce();
  });

  it("never logs in to Zalo more than once every sixty seconds", async () => {
    vi.useFakeTimers();
    const client = new RealZaloClient(session, new LoginThrottle());
    await client.login();
    const second = client.login();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(login).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await second;
    expect(login).toHaveBeenCalledTimes(2);
  });

  it("reports an unreadable session as rejected without keeping its content", async () => {
    const client = new RealZaloClient({ getCredentials: async () => { throw new SyntaxError("cookie=abc"); } }, new LoginThrottle(0));
    const error = await client.login().then(() => undefined, (reason: unknown) => reason);
    expect(isLoginRejected(error)).toBe(true);
    expect(String(error)).not.toContain("abc");
    expect(login).not.toHaveBeenCalled();
  });

  it("runs normal actions with the exact zca-js arguments, only with SEND_MODE=approve", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    const hide = { name: "deleteMessageForMe", threadId: "g1", kind: "group", msgId: "1", cliMsgId: "2", uidFrom: "u" } as const;
    await expect(client.act(hide)).rejects.toThrow("send disabled");
    expect(actions.deleteMessage).not.toHaveBeenCalled();
    vi.stubEnv("SEND_MODE", "approve");
    await client.act(hide);
    // Tham số thứ hai là onlyMe: phải true, không thì xoá ở phía mọi người.
    expect(actions.deleteMessage).toHaveBeenCalledWith({ data: { msgId: "1", cliMsgId: "2", uidFrom: "u" }, threadId: "g1", type: 1 }, true);
    await client.act({ name: "setMute", threadId: "u1", kind: "user", mute: true, duration: 3600 });
    expect(actions.setMute).toHaveBeenLastCalledWith({ action: 1, duration: 3600 }, "u1", 0);
    await client.act({ name: "setMute", threadId: "u1", kind: "user", mute: false, duration: -1 });
    expect(actions.setMute).toHaveBeenLastCalledWith({ action: 3 }, "u1", 0);
    await client.act({ name: "addPollOptions", pollId: 7, options: ["A"], votedOptionIds: [3] });
    expect(actions.addPollOptions).toHaveBeenCalledWith({ pollId: 7, options: [{ voted: false, content: "A" }], votedOptionIds: [3] });
    await client.act({ name: "removeReminder", threadId: "g1", kind: "group", reminderId: "r" });
    expect(actions.removeReminder).toHaveBeenCalledWith("r", "g1", 1);
  });

  it("sends text alone as a plain string, and refuses without SEND_MODE=approve", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    await expect(client.sendMessage("Chào", "u1", "user")).rejects.toThrow("send disabled");
    expect(sendMessage).not.toHaveBeenCalled();
    vi.stubEnv("SEND_MODE", "approve");
    await expect(client.sendMessage("Chào", "u1", "user")).resolves.toEqual({ msgId: "11", msgIds: ["11"] });
    expect(sendMessage).toHaveBeenCalledWith("Chào", "u1", 0);
  });

  it("sends text and files in ONE zca-js call, as { msg, attachments } with the metadata zca-js 2.4.0 reads", async () => {
    vi.stubEnv("SEND_MODE", "approve");
    sendMessage.mockResolvedValueOnce({ message: null, attachment: [{ msgId: 21 }, { msgId: 22 }] });
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    const image = Buffer.from("img");
    const file = Buffer.from("%PDF");
    const result = await client.sendMessage("", "g1", "group", [
      { data: image, filename: "anh.jpg", totalSize: 3, width: 10, height: 20 },
      { data: file, filename: "bao-gia.pdf", totalSize: 4 },
    ]);
    expect(result).toEqual({ msgId: "21", msgIds: ["21", "22"] });
    expect(sendMessage).toHaveBeenCalledOnce();
    expect(sendMessage).toHaveBeenCalledWith({
      msg: "",
      attachments: [
        { data: image, filename: "anh.jpg", metadata: { totalSize: 3, width: 10, height: 20 } },
        { data: file, filename: "bao-gia.pdf", metadata: { totalSize: 4 } },
      ],
    }, "g1", 1);
  });

  it("uploads media without sending, and returns one link per file in order", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    const files = [{ data: Buffer.from("v"), filename: "a.mp4", totalSize: 1 }, { data: Buffer.from("anh"), filename: "a.jpg", totalSize: 3, width: 10, height: 20 }];
    await expect(client.uploadMedia(files, "g1", "group")).rejects.toThrow("send disabled");
    expect(uploadAttachment).not.toHaveBeenCalled();
    vi.stubEnv("SEND_MODE", "approve");
    uploadAttachment.mockResolvedValueOnce([{ fileType: "video", fileUrl: "https://v" }, { fileType: "image", hdUrl: "", normalUrl: "https://n" }]);
    expect(await client.uploadMedia(files, "g1", "group")).toEqual(["https://v", "https://n"]);
    expect(uploadAttachment).toHaveBeenCalledWith([
      { data: files[0]!.data, filename: "a.mp4", metadata: { totalSize: 1 } },
      { data: files[1]!.data, filename: "a.jpg", metadata: { totalSize: 3, width: 10, height: 20 } },
    ], "g1", 1);
    // Zalo trả thiếu chỗ (mảng thủng) hay không có link.
    uploadAttachment.mockResolvedValueOnce([undefined, { fileType: "image" }]);
    expect(await client.uploadMedia(files, "u1", "user")).toEqual([null, null]);
    expect(sendMessage).not.toHaveBeenCalled();
    expect(actions.sendVideo).not.toHaveBeenCalled();
  });

  it("sends voice and video only with SEND_MODE=approve and only with https links on Zalo hosts", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.login();
    const voice = { name: "sendVoice", voiceUrl: "https://f-gia.dlfl.vn/a" } as const;
    const video = { name: "sendVideo", videoUrl: "https://v-gia.dlmd.me/a", thumbnailUrl: "https://p-gia.zdn.vn/a", msg: "Chữ", width: 720, height: 1280, durationMs: 5000 } as const;
    await expect(client.sendSpecial(voice, "u1", "user")).rejects.toThrow("send disabled");
    vi.stubEnv("SEND_MODE", "approve");
    for (const bad of [{ ...voice, voiceUrl: "https://example.com/a" }, { ...video, videoUrl: "http://v-gia.dlmd.me/a" }, { ...video, thumbnailUrl: "https://example.com/a" }]) {
      await expect(client.sendSpecial(bad, "u1", "user")).rejects.toThrow("media url not allowed");
    }
    expect(actions.sendVoice).not.toHaveBeenCalled();
    expect(actions.sendVideo).not.toHaveBeenCalled();
    expect(await client.sendSpecial(voice, "u1", "user")).toEqual({ msgId: "31", msgIds: ["31"] });
    expect(actions.sendVoice).toHaveBeenCalledWith({ voiceUrl: voice.voiceUrl }, "u1", 0);
    expect(await client.sendSpecial(video, "g1", "group")).toEqual({ msgId: "32", msgIds: ["32"] });
    expect(actions.sendVideo).toHaveBeenCalledWith({ videoUrl: video.videoUrl, thumbnailUrl: video.thumbnailUrl, msg: "Chữ", width: 720, height: 1280, duration: 5000 }, "g1", 1);
  });

  it("is ready to listen after a QR login, without a second login", async () => {
    const client = new RealZaloClient(session, new LoginThrottle(0));
    await client.loginQR(() => undefined);
    const handler = vi.fn();
    client.on("message", handler);
    client.start();

    expect(login).toHaveBeenCalledOnce();
    expect(client.getOwnId()).toBe("me");
    expect(listeners[0]?.listeners("message")).toEqual([handler]);
    expect(listeners[0]?.start).toHaveBeenCalledOnce();
  });
});
