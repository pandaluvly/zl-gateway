import { describe, expect, it } from "vitest";
import { confirmText } from "../actions/heavy.js";
import { formatRequest, formatStatus, type Formatted } from "./format.js";

const bold = ({ text, entities }: Formatted) => entities.map(({ offset, length }) => text.slice(offset, offset + length));
const summary = confirmText({ id: "18", lines: ["Đổi 😀 cài đặt nhóm:", "- <b>Duyệt</b> *người*: bật → TẮT", "> Nơi: giả"], irreversible: true, thread: { id: "123456789", name: "Bếp", type: "group" }, keyName: "bot", minutes: 10 });

describe("Telegram confirmation layout", () => {
  it("keeps the request text as it is and only adds bold", () => {
    const shown = formatRequest(summary);
    expect(shown.text).toBe(summary);
    expect(shown.text.split("\n\n")).toHaveLength(3);
    expect(bold(shown)).toEqual(["Cần xác nhận việc số 18", "Đổi 😀 cài đặt nhóm:", "Nơi: ", "App xin: ", "Không hoàn tác được."]);
  });
  it("puts the outcome first and drops the deadline", () => {
    const shown = formatStatus(summary, "Mới làm được một phần.\nĐược: Lan");
    expect(shown.text).toBe("Mới làm được một phần.\nĐược: Lan\n\nViệc số 18\n\nĐổi 😀 cài đặt nhóm:\n- <b>Duyệt</b> *người*: bật → TẮT\n> Nơi: giả\n\nNơi: nhóm “Bếp” (mã …456789)\nApp xin: bot\nKhông hoàn tác được.");
    expect(bold(shown).slice(0, 2)).toEqual(["Mới làm được một phần.", "Đổi 😀 cài đặt nhóm:"]);
  });
  it("still shows a request saved before the layout changed", () => {
    const old = "Cần xác nhận việc số 5\nThử nút.\nNơi: cả tài khoản\nHết hạn sau 10 phút.";
    expect(formatStatus(old, "Đã làm xong.").text).toBe("Đã làm xong.\n\nViệc số 5\n\nThử nút.\nNơi: cả tài khoản\nHết hạn sau 10 phút.");
  });
});
