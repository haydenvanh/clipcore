import { describe, it, expect } from "vitest";
import { isBlank, judgeFrames, rankByLooks } from "../worker/lib/visual.js";

const N = 36 * 64;
const flat = (v) => new Uint8Array(N).fill(v);
const busy = (seed = 0) => Uint8Array.from({ length: N }, (_, i) => (i * 37 + seed * 53) % 256);

describe("isBlank", () => {
  it("spots white, black, and flat-colour screens", () => {
    for (const v of [255, 0, 120]) expect(isBlank(flat(v))).toBe(true);
  });
  it("spots a white slide with only a little text", () => {
    const slide = flat(250);
    for (let i = 0; i < N * 0.06; i++) slide[i] = 20;
    expect(isBlank(slide)).toBe(true);
  });
  it("accepts a real picture", () => {
    expect(isBlank(busy())).toBe(false);
  });
});

describe("rejecting moments with nothing to look at", () => {
  const good = judgeFrames(Array.from({ length: 40 }, (_, i) => busy(i)));
  const whiteStart = judgeFrames([...Array(4).fill(flat(255)), ...Array.from({ length: 36 }, (_, i) => busy(i))]);

  it("drops a clip that opens on a white screen", () => {
    const { good: kept, bad } = rankByLooks([{ id: 1, viralScore: 90, looks: whiteStart }, { id: 2, viralScore: 50, looks: good }]);
    expect(kept.map((m) => m.id)).toEqual([2]);
    expect(bad.map((m) => m.id)).toEqual([1]);
  });
  it("ranks a frozen picture below a moving one", () => {
    const frozen = judgeFrames(Array(40).fill(busy()));
    const { good: kept } = rankByLooks([{ id: 1, viralScore: 60, looks: frozen }, { id: 2, viralScore: 55, looks: good }]);
    expect(kept[0].id).toBe(2);
  });
});
