import { describe, expect, it } from "vitest";
import { runSerialized } from "../src/engines/ort";

/**
 * Bug #5: "Separation failed: Session already started" — ONNX Runtime Web
 * rejects overlapping session.run() calls (shared WebGPU provider). Every
 * inference must go through the serial queue, even across engines.
 */
describe("ORT inference queue (bug #5)", () => {
  it("never runs two inference tasks at once and preserves order", async () => {
    let active = 0;
    let maxActive = 0;
    const order: number[] = [];
    const task = (n: number, ms: number) => async () => {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, ms));
      active--;
      order.push(n);
      return n;
    };
    const results = await Promise.all([
      runSerialized(task(1, 30)),
      runSerialized(task(2, 5)),
      runSerialized(task(3, 10)),
    ]);
    expect(results).toEqual([1, 2, 3]);
    expect(order).toEqual([1, 2, 3]);
    expect(maxActive).toBe(1);
  });

  it("a rejected run does not poison the queue", async () => {
    await expect(runSerialized(async () => { throw new Error("boom"); })).rejects.toThrow("boom");
    await expect(runSerialized(async () => 42)).resolves.toBe(42);
  });
});
