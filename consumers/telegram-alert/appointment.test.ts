import { describe, expect, it } from "vitest";
import { hasClockTime } from "./appointment.js";

describe("hasClockTime", () => {
  it.each(["3h chiều nay", "15h30 nhé", "mai 9g", "14:30 gặp", "3 giờ rưỡi", "8h30p", "tầm 10H"])("sees a time in %s", (text) => {
    expect(hasClockTime(text)).toBe(true);
    expect(hasClockTime(text.normalize("NFD"))).toBe(true);
  });

  it.each(["ok em", "3 hộp", "150h", "1.500.000đ", "25:00", "gửi 2 gói", "10 giỏ", "5 ghế"])("sees none in %s", (text) => {
    expect(hasClockTime(text)).toBe(false);
  });
});
