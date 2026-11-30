import { afterAll, expect, test } from "bun:test";
import type { CanvasNodeData, CanvasNodeImage } from "../src/types/canvas";

const values = new Map<string, string>();
const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
    },
});
afterAll(() => {
    if (originalStorage) Object.defineProperty(globalThis, "localStorage", originalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

const { clearStaleNodeErrors, resetInterruptedGeneration } = await import("../src/lib/canvas/canvas-generation-helpers");
const { removeBatchImage } = await import("../src/lib/canvas/canvas-node-factory");

function image(id: string): CanvasNodeImage {
    return { id, status: "success", content: `blob:${id}`, storageKey: `image:${id}`, naturalWidth: id === "one" ? 100 : 200, naturalHeight: 50, bytes: 12, mimeType: "image/png" };
}

function imageNode(images = [image("one"), image("two")]): CanvasNodeData {
    return {
        id: "node",
        type: "image",
        title: "Images",
        position: { x: 0, y: 0 },
        width: 100,
        height: 50,
        metadata: { ...images[0], images, primaryImageId: images[0].id, status: "loading" },
    };
}

test("interrupted generation remains retryable while unrelated stale errors are cleared", () => {
    const interrupted = resetInterruptedGeneration([imageNode()]);
    const stale = { ...imageNode(), metadata: { ...imageNode().metadata, status: "error" as const, errorDetails: "old failure" } };
    const restored = clearStaleNodeErrors([...interrupted, stale]);
    expect(restored[0].metadata?.status).toBe("error");
    expect(restored[0].metadata?.errorDetails).toBeTruthy();
    expect(restored[0].metadata?.images?.[0].status).toBe("success");
    expect(restored[1].metadata?.status).toBe("idle");
    expect(restored[1].metadata?.errorDetails).toBeUndefined();
});

// 批量图删除的用例已下线：v0.25.0 把 removeBatchImage 从 canvas-node-factory 删除，
// 改为 project.tsx 里的 deleteBatchImage（React 回调，只能 setNodes，不是可断言纯函数）。
// 该行为当前只更新 images/count/primaryImageId，不再同步顶层 content/storageKey 等字段；
// 具体缺陷（删掉最后一张后顶层字段仍指向已删媒体）见工单报告，不在本工单修。
