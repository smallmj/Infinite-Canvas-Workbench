import { expect, test } from "bun:test";
import type { CanvasNodeImage, CanvasNodeMetadata } from "../src/types/canvas";

const { removeBatchImage } = await import("../src/lib/canvas/batch-image-removal");

// Mirrors a node as the UI actually holds it: the cover fields on the metadata are a
// copy of the primary record, which is what canvas-node.tsx reads to decide
// "this node has an image" and which media to show.
function image(id: string): CanvasNodeImage {
    return { id, status: "success", content: `https://media/${id}.png`, storageKey: `image:${id}`, naturalWidth: id === "one" ? 1000 : 200, naturalHeight: id === "one" ? 500 : 50, bytes: id === "one" ? 900 : 300, mimeType: "image/png" };
}

function batchMetadata(images: CanvasNodeImage[], primaryImageId: string | undefined = images[0]?.id): CanvasNodeMetadata {
    const primary = images.find((item) => item.id === primaryImageId) || images[0];
    return {
        content: primary?.content,
        storageKey: primary?.storageKey,
        naturalWidth: primary?.naturalWidth,
        naturalHeight: primary?.naturalHeight,
        bytes: primary?.bytes,
        mimeType: primary?.mimeType,
        images,
        primaryImageId: primary?.id,
        count: images.length,
        prompt: "a cat",
        status: "success",
    };
}

test("deleting a non-primary image leaves the top-level media fields untouched", () => {
    const metadata = batchMetadata([image("one"), image("two"), image("three")]);
    const result = removeBatchImage(metadata, "two");

    expect(result.images?.map((item) => item.id)).toEqual(["one", "three"]);
    expect(result.count).toBe(2);
    expect(result.primaryImageId).toBe("one");
    expect(result.content).toBe("https://media/one.png");
    expect(result.storageKey).toBe("image:one");
    expect(result.naturalWidth).toBe(1000);
    expect(result.naturalHeight).toBe(500);
    expect(result.bytes).toBe(900);
    expect(result.mimeType).toBe("image/png");
    expect(result.prompt).toBe("a cat");
});

test("deleting the primary image moves every top-level media field to the first survivor", () => {
    const metadata = batchMetadata([image("one"), image("two")], "one");
    const result = removeBatchImage(metadata, "one");

    expect(result.images?.map((item) => item.id)).toEqual(["two"]);
    expect(result.count).toBe(1);
    expect(result.primaryImageId).toBe("two");
    // Taken from the surviving record — never carried over from the deleted one, never hardcoded.
    expect(result.content).toBe("https://media/two.png");
    expect(result.storageKey).toBe("image:two");
    expect(result.naturalWidth).toBe(200);
    expect(result.naturalHeight).toBe(50);
    expect(result.bytes).toBe(300);
    expect(result.mimeType).toBe("image/png");
});

test("deleting the last image clears every top-level media field so the node is no longer treated as having an image", () => {
    const metadata = batchMetadata([image("one")]);
    const result = removeBatchImage(metadata, "one");

    expect(result.images).toEqual([]);
    expect(result.count).toBe(0);
    expect(result.primaryImageId).toBeUndefined();
    expect(result.content).toBeUndefined();
    expect(result.storageKey).toBeUndefined();
    expect(result.naturalWidth).toBeUndefined();
    expect(result.naturalHeight).toBeUndefined();
    expect(result.bytes).toBeUndefined();
    expect(result.mimeType).toBeUndefined();
});

test("a stale cover whose primary record is already gone is re-derived from a survivor", () => {
    // A deleted image can leave primaryImageId naming a record that is no longer in the list
    // (v0.25.0 did exactly that), with the cover still pointing at that deleted media.
    const stale: CanvasNodeMetadata = {
        ...batchMetadata([image("two")]),
        content: "https://media/one.png",
        storageKey: "image:one",
        naturalWidth: 1000,
        naturalHeight: 500,
        bytes: 900,
        primaryImageId: "one",
        count: 1,
        images: [image("two"), image("three")],
    };
    const result = removeBatchImage(stale, "three");

    expect(result.images?.map((item) => item.id)).toEqual(["two"]);
    expect(result.primaryImageId).toBe("two");
    expect(result.content).toBe("https://media/two.png");
    expect(result.storageKey).toBe("image:two");
    expect(result.naturalWidth).toBe(200);
    expect(result.bytes).toBe(300);
});

test("deleting an id that is not in the list changes nothing", () => {
    const metadata = batchMetadata([image("one"), image("two")]);
    const result = removeBatchImage(metadata, "missing");

    expect(result.images?.map((item) => item.id)).toEqual(["one", "two"]);
    expect(result.count).toBe(2);
    expect(result.primaryImageId).toBe("one");
    expect(result.content).toBe("https://media/one.png");
});
