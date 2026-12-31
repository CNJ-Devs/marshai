// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarkdownView } from "../ui/src/markdown";

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function renderMarkdown(source: string) {
  act(() => {
    root.render(createElement(MarkdownView, { source }));
  });
}

describe("MarkdownView fence & paragraph progress safety (#109)", () => {
  it("renders fenced code blocks with CommonMark info strings containing spaces without hanging", () => {
    renderMarkdown("```ts src/app.ts\nconst answer = 42;\n```");
    expect(container.querySelector(".md-code-lang")?.textContent).toBe("ts");
    expect(container.querySelector(".md-code-block code")?.textContent).toBe("const answer = 42;");
  });

  it("matches closing fences of at least the opening backtick length for nested fences", () => {
    renderMarkdown('````markdown title="nested"\n```ts\nconst x = 1;\n```\n````');
    expect(container.querySelector(".md-code-lang")?.textContent).toBe("markdown");
    expect(container.querySelector(".md-code-block code")?.textContent).toBe("```ts\nconst x = 1;\n```");
  });

  it("renders lines starting with inline triple-backtick spans as paragraphs without looping", () => {
    renderMarkdown("```inline```\nfollow up");
    expect(container.querySelector(".md-code-block")).toBeNull();
    const text = container.querySelector(".md-root")?.textContent ?? "";
    expect(text).toContain("inline");
    expect(text).toContain("follow up");
  });

  it("terminates cleanly on unclosed fences with info strings at EOF", () => {
    renderMarkdown("```py main.py\nprint(1)");
    expect(container.querySelector(".md-code-lang")?.textContent).toBe("py");
    expect(container.querySelector(".md-code-block code")?.textContent).toBe("print(1)");
  });
});
