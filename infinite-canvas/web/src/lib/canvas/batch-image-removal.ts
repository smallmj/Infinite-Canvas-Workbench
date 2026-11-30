import type { CanvasNodeImage, CanvasNodeMetadata } from "@/types/canvas";

function coverFields(image: CanvasNodeImage | undefined): Partial<CanvasNodeMetadata> {
    return {
        content: image?.content,
        storageKey: image?.storageKey,
        naturalWidth: image?.naturalWidth,
        naturalHeight: image?.naturalHeight,
        bytes: image?.bytes,
        mimeType: image?.mimeType,
    };
}

/**
 * Metadata after deleting one image from a batch image node.
 *
 * The batch list (images/count/primaryImageId) and the top-level cover fields
 * (content/storageKey/naturalWidth/naturalHeight/bytes/mimeType) must agree: canvas-node.tsx
 * decides "this node has an image" from the cover fields and renders the cover from the primary
 * record. So the cover is re-derived from whichever record survives as primary, and cleared when
 * none does — otherwise the node keeps pointing at media that no longer exists.
 */
export function removeBatchImage(metadata: CanvasNodeMetadata | undefined, imageId: string): CanvasNodeMetadata {
    const previous = metadata?.images || [];
    // A cover id that names no present record is stale; derive the primary the way the node does.
    const currentPrimaryId = previous.some((image) => image.id === metadata?.primaryImageId) ? metadata?.primaryImageId : previous[0]?.id;
    const images = previous.filter((image) => image.id !== imageId);
    const primary = images.find((image) => image.id === currentPrimaryId) || images[0];

    return {
        ...metadata,
        ...coverFields(primary),
        images,
        count: images.length,
        primaryImageId: primary?.id,
    };
}
