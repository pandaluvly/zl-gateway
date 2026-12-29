import { describe, expect, it } from "vitest";
import { outcomeText, UNKNOWN_TEXT } from "./outcome.js";

describe("outcomeText", () => {
  // Đã gọi Zalo mà đọc lại không thấy hay không khớp: không được nói là làm được một phần.
  it.each(["group", "friend", "conversation", "profile", "bank"])("says the result is unknown when a %s change could not be checked", (kind) => {
    for (const error of [`${kind}_unverified`, `${kind}_mismatch`]) expect(outcomeText({ status: "failed", error, result: { changed: true } }), error).toBe(UNKNOWN_TEXT);
  });
});
