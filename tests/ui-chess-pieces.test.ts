import { describe, expect, it } from "vitest";
import { resolveMemberPiece } from "../ui/src/chess-pieces.js";

describe("resolveMemberPiece", () => {
  it("reserves King exclusively for the coordinator", () => {
    expect(resolveMemberPiece({ name: "coordinator", role: "coordinator" })).toMatchObject({
      kind: "king",
      isKing: true,
    });
    expect(resolveMemberPiece({ name: "architect", role: "worker" }).isKing).toBe(false);
    expect(resolveMemberPiece({ name: "lead-1", role: "worker" }).isKing).toBe(false);
  });

  it("assigns worker pieces strictly by responsibility rather than CLI vendor", () => {
    // Queen: architecture / planning / narrator
    expect(resolveMemberPiece({ name: "architect", executor: "codex" }).kind).toBe("queen");
    expect(resolveMemberPiece({ name: "summary", role: "narrator" }).kind).toBe("queen");

    // Rook: implementation / backend / build
    expect(resolveMemberPiece({ name: "coder-1", executor: "claude" }).kind).toBe("rook");
    expect(resolveMemberPiece({ name: "api-engine", executor: "custom" }).kind).toBe("rook");

    // Knight: UI / visual / exploration / research
    expect(resolveMemberPiece({ name: "ui-console", executor: "codex" }).kind).toBe("knight");
    expect(resolveMemberPiece({ name: "research-1" }).kind).toBe("knight");

    // Bishop: independent review / audit / monitor / read-only
    expect(
      resolveMemberPiece({ name: "reviewer", role: "monitor", executor: "codex-readonly" }).kind
    ).toBe("bishop");
    expect(
      resolveMemberPiece({ name: "helper-a", sandbox: "read-only" }).kind
    ).toBe("bishop");

    // Pawn: general frontline worker without specialized role hints
    expect(
      resolveMemberPiece({
        name: "aider-worker",
        executor: "aider-custom",
        brief: "Run routine hygiene pass across markdown notes.",
      }).kind
    ).toBe("pawn");
  });

  it("falls back to brief intent when worker name is generic", () => {
    expect(
      resolveMemberPiece({
        name: "worker-1",
        brief: "Audit authentication guards and verify security boundaries.",
      }).kind
    ).toBe("bishop");
    expect(
      resolveMemberPiece({
        name: "slice-2",
        brief: "Design the storage architecture and write the migration spec.",
      }).kind
    ).toBe("queen");
  });
});
