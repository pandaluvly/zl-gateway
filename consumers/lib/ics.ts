// File lịch .ics (RFC 5545) cho một hẹn: điện thoại và máy tính nào cũng mở được, không cần nối tài khoản lịch.
import { calendarEventId } from "./calendar.js";

const stamp = (date: Date): string => date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
const escape = (value: string): string => value.replace(/\s+/g, " ").trim().replace(/[\\;,]/g, (char) => `\\${char}`);

/** Dòng tối đa 75 byte; phần sau xuống dòng và thụt một dấu cách. Không cắt giữa một ký tự. */
function fold(line: string): string {
  const out: string[] = [];
  let current = "";
  let bytes = 0;
  for (const char of line) {
    const size = Buffer.byteLength(char);
    if (bytes + size > 75) {
      out.push(current);
      current = " ";
      bytes = 1;
    }
    current += char;
    bytes += size;
  }
  return [...out, current].join("\r\n");
}

/** UID cố định theo id việc: mở lại file thì app lịch nhận ra là cùng một hẹn. Nhắc trước 30 phút. */
export function buildIcs(event: Readonly<{ taskId: string; title: string; description: string; start: Date; end: Date; now: Date }>): string {
  return [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//zl-gateway//VI", "CALSCALE:GREGORIAN", "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${calendarEventId(event.taskId)}@zl-gateway`,
    `DTSTAMP:${stamp(event.now)}`,
    `DTSTART:${stamp(event.start)}`,
    `DTEND:${stamp(event.end)}`,
    `SUMMARY:${escape(event.title)}`,
    `DESCRIPTION:${escape(event.description)}`,
    "BEGIN:VALARM", "ACTION:DISPLAY", `DESCRIPTION:${escape(event.title)}`, "TRIGGER:-PT30M", "END:VALARM",
    "END:VEVENT", "END:VCALENDAR",
  ].map(fold).join("\r\n") + "\r\n";
}
