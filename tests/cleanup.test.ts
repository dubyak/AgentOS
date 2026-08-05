import { describe, expect, it } from "vitest";

import { runCleanups } from "./helpers/cleanup.js";

describe("test cleanup", () => {
  it("attempts every callback before reporting aggregate failures", async () => {
    const attempts: string[] = [];
    const callbacks = [
      () => {
        attempts.push("first");
      },
      () => {
        attempts.push("second");
        throw new Error("second failed");
      },
      async () => {
        attempts.push("third");
        throw new Error("third failed");
      },
    ];

    let failure: unknown;
    try {
      await runCleanups(callbacks);
    } catch (error) {
      failure = error;
    }

    expect(attempts).toEqual(["third", "second", "first"]);
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).errors).toEqual([
      expect.objectContaining({ message: "third failed" }),
      expect.objectContaining({ message: "second failed" }),
    ]);
  });
});
