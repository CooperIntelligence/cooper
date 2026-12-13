import { describe, expect, it } from "vitest";
import { toolDisplayOutput } from "../src/tool-output.js";

describe("toolDisplayOutput", () => {
  it("omits successful content for canonical and legacy read tools", () => {
    expect(toolDisplayOutput("read", "1 | body", "ok")).toBeUndefined();
    expect(toolDisplayOutput("read_file", "1 | body", "ok")).toBeUndefined();
  });

  it("keeps read failures and other tool outcomes visible", () => {
    expect(toolDisplayOutput("read", "Not a file: missing.txt", "error"))
      .toBe("Not a file: missing.txt");
    expect(toolDisplayOutput("write", "Created marker.txt", "ok"))
      .toBe("Created marker.txt");
    expect(toolDisplayOutput("shell", "done", "denied")).toBe("done");
  });

  it("continues to format successful web fetches", () => {
    const output = JSON.stringify({
      status: "ok",
      httpStatus: 200,
      contentType: "text/plain",
      url: "https://example.com",
      message: "Text retrieved.",
      content: "hello",
    });

    expect(toolDisplayOutput("web_fetch", output, "ok")).toBe(
      "HTTP 200 · Text retrieved.\ntext/plain · https://example.com\nhello",
    );
  });
});
