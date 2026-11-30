import { expect, test } from "bun:test";

import { hasAgentUrlBootstrap, readAgentUrlBootstrap } from "../src/lib/agent/agent-url-bootstrap";

// v0.25.0 起这个模块只负责 URL 片段（#agentUrl=…&agentToken=…）一种形式：
// local-agent-panel 自己从 searchParams 读查询串形式，并把它留在地址栏里，
// 片断形式则会在读完后从地址栏移除。断言按这个分工写。

test("reads hash links", () => {
    expect(readAgentUrlBootstrap("#agentUrl=http%3A%2F%2F127.0.0.1%3A17371&agentToken=abc&x=1")).toEqual({
        url: "http://127.0.0.1:17371",
        token: "abc",
        remainingHash: "#x=1",
    });
});

test("ignores query links, which the panel consumes from searchParams instead", () => {
    expect(readAgentUrlBootstrap("", "?mode=new&agentUrl=http%3A%2F%2F127.0.0.1%3A17371&agentToken=abc")).toBeNull();
});

test("prefers hash values when both forms are present", () => {
    const result = readAgentUrlBootstrap("#agentUrl=http%3A%2F%2Fhash&agentToken=hash-token", "?agentUrl=http%3A%2F%2Fquery&agentToken=query-token");
    expect(result?.url).toBe("http://hash");
    expect(result?.token).toBe("hash-token");
    expect(result?.remainingHash).toBe("");
});

test("keeps missing token so the caller can show a readable error", () => {
    const result = readAgentUrlBootstrap("#agentUrl=http%3A%2F%2F127.0.0.1%3A17371");
    expect(result).toEqual({ url: "http://127.0.0.1:17371", token: "", remainingHash: "" });
});

test("detects the hash bootstrap form only", () => {
    expect(hasAgentUrlBootstrap("#agentToken=abc")).toBe(true);
    expect(hasAgentUrlBootstrap("#unrelated=1")).toBe(false);
    // 查询串形式由 local-agent-panel 的 searchParams 分支负责，这里不能误报（否则会清掉地址栏）。
    expect(hasAgentUrlBootstrap("", "?agentUrl=http%3A%2F%2F127.0.0.1%3A17371")).toBe(false);
});
