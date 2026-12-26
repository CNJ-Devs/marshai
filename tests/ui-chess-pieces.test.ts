import { describe, expect, it } from "vitest";
import { resolveMemberPiece } from "../ui/src/chess-pieces.js";

describe("resolveMemberPiece", () => {
  it("maps swarm members deterministically to all 6 chess / xiangqi ranks", () => {
    expect(resolveMemberPiece({ name: "coordinator", role: "coordinator" })).toMatchObject({
      kind: "king",
      zhChar: "帅",
    });
    expect(resolveMemberPiece({ name: "architect", adapter: "claude" })).toMatchObject({
      kind: "queen",
      zhChar: "后",
    });
    expect(resolveMemberPiece({ name: "coder-1", adapter: "codex" })).toMatchObject({
      kind: "rook",
      zhChar: "车",
    });
    expect(resolveMemberPiece({ name: "ui-board", adapter: "antigravity" })).toMatchObject({
      kind: "knight",
      zhChar: "马",
    });
    expect(resolveMemberPiece({ name: "reviewer", role: "monitor", executor: "codex-readonly" })).toMatchObject({
      kind: "bishop",
      zhChar: "象",
    });
    expect(resolveMemberPiece({ name: "helper-1", adapter: "custom" })).toMatchObject({
      kind: "pawn",
      zhChar: "兵",
    });
  });
});
