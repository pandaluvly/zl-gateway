// Trình bày tin xác nhận trên Telegram. Chữ giữ nguyên, in đậm bằng `entities` chứ không bằng HTML hay Markdown:
// tên nhóm, tên người do người khác đặt không thể tự tạo định dạng.
export type Formatted = Readonly<{ text: string; entities: readonly Readonly<{ type: "bold"; offset: number; length: number }>[] }>;

/** Độ dài tính theo UTF-16, như Telegram và như `length` của JS. */
class Builder {
  text = "";
  readonly entities: { type: "bold"; offset: number; length: number }[] = [];
  add(value: string, bold = false): this {
    if (bold && value.length > 0) this.entities.push({ type: "bold", offset: this.text.length, length: value.length });
    this.text += value;
    return this;
  }
}

const GAP = "\n\n";
/** Tóm tắt gồm tiêu đề, việc sắp làm, nơi và app, cách nhau một dòng trống (confirmText ở src/actions/heavy.ts). */
function parts(summary: string): { title: string; body: string; meta: string } {
  const first = summary.indexOf(GAP), last = summary.lastIndexOf(GAP);
  // Yêu cầu lưu từ bản cũ chưa có dòng trống.
  if (first < 0 || first === last) {
    const [title = "", ...rest] = summary.split("\n");
    return { title, body: rest.join("\n"), meta: "" };
  }
  return { title: summary.slice(0, first), body: summary.slice(first + GAP.length, last), meta: summary.slice(last + GAP.length) };
}

function addDetails(out: Builder, body: string, meta: string): void {
  const [lead = "", ...rest] = body.split("\n");
  out.add(GAP).add(lead, true).add(rest.map((line) => `\n${line}`).join(""));
  meta.split("\n").filter((line) => line !== "").forEach((line, index) => {
    out.add(index === 0 ? GAP : "\n");
    const label = /^(Nơi|App xin): /.exec(line)?.[0];
    if (label) out.add(label, true).add(line.slice(label.length));
    else out.add(line, line === "Không hoàn tác được.");
  });
}

export function formatRequest(summary: string): Formatted {
  const { title, body, meta } = parts(summary);
  const out = new Builder().add(title, true);
  addDetails(out, body, meta);
  return out;
}

/** Tin sau khi đã trả lời: trạng thái lên đầu, bỏ dòng hết hạn vì không còn nghĩa. */
export function formatStatus(summary: string, status: string): Formatted {
  const { title, body, meta } = parts(summary);
  const [lead = "", ...rest] = status.split("\n");
  const out = new Builder().add(lead, true).add(rest.map((line) => `\n${line}`).join("")).add(GAP).add(title.replace("Cần xác nhận việc số", "Việc số"));
  addDetails(out, body, meta.split("\n").filter((line) => !line.startsWith("Hết hạn sau ")).join("\n"));
  return out;
}
