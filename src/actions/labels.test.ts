import { describe, expect, it } from "vitest";
import { parseLabels, planLabels, sameLabels } from "./labels.js";

const set = (...chats: string[][]) => parseLabels({ version: 3, labelData: chats.map((conversations, index) => ({ id: index + 1, text: `N${index + 1}`, conversations, odd: index })) })!;
const chats = (plan: ReturnType<typeof planLabels>) => plan?.after?.labelData.map((label) => label.conversations);

describe("labels", () => {
  it("refuses a set it does not fully understand", () => {
    for (const value of [null, {}, { labelData: {}, version: 1 }, { labelData: [], version: "1" }, { labelData: [null], version: 1 }, { labelData: [{ id: 1 }], version: 1 },
      { labelData: [{ id: 1, conversations: [2] }], version: 1 }, { labelData: [{ id: 1, conversations: [] }, { id: 1, conversations: [] }], version: 1 }]) {
      expect(parseLabels(value), JSON.stringify(value)).toBeNull();
    }
  });

  it("changes one chat only", () => {
    expect(planLabels(set(["ga"], []), "label.add", "b", 9)).toBeNull();
    expect(chats(planLabels(set(["ga"], []), "label.add", "b", 2))).toEqual([["ga"], ["gb"]]);
    expect(planLabels(set(["ga"], ["gb"]), "label.add", "b", 2)?.after).toBeNull();
    expect(planLabels(set(["ga"], ["gb"]), "label.remove", "a", 2)?.after).toBeNull();
    const moved = planLabels(set(["ga", "gb"], []), "label.add", "b", 2);
    expect([moved?.otherLabel, chats(moved)]).toEqual([true, [["ga"], ["gb"]]]);
    // Gỡ khỏi một nhãn không đụng nhãn khác đang có cùng cuộc chat.
    expect(chats(planLabels(set(["gb"], ["gb", "gc"]), "label.remove", "b", 2))).toEqual([["gb"], ["gc"]]);
    expect(moved?.before).toEqual(set(["ga", "gb"], []));
  });

  it("compares what was sent, ignoring order, version and fields Zalo adds", () => {
    const sent = set(["ga", "gb"], []);
    const back = (change: (labels: Record<string, unknown>[]) => unknown) => {
      const labels = structuredClone(sent.labelData) as Record<string, unknown>[];
      return parseLabels({ version: 4, labelData: change(labels) ?? labels })!;
    };
    expect(sameLabels(sent, back((labels) => { labels[0]!.conversations = ["gb", "ga"]; labels[1]!.updated = 5; labels.reverse(); }))).toBe(true);
    expect(sameLabels(sent, back((labels) => { labels[0]!.conversations = ["ga"]; }))).toBe(false);
    expect(sameLabels(sent, back((labels) => { delete labels[0]!.odd; }))).toBe(false);
    expect(sameLabels(sent, back((labels) => labels.slice(1)))).toBe(false);
    expect(sameLabels(sent, back((labels) => [...labels, { id: 7, conversations: [] }]))).toBe(false);
  });
});
