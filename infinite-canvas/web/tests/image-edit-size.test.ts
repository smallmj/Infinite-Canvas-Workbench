import { afterAll, expect, test } from "bun:test";

// Config and i18n use browser storage during module initialization.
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

const axios = (await import("axios")).default;
const { defaultConfig } = await import("../src/stores/use-config-store");
const i18n = (await import("../src/i18n")).default;
const { requestEdit } = await import("../src/services/api/image");

// 8MP · 4:3 是 H3-Image「8MP + 4:3」档位写进节点的尺寸：8,306,688 px，
// 超过画布全局上限 8,294,400，却是另一条工作流的合法尺寸。
const STALE_H3_SIZE = "3328x2496";
const PNG = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

function configFor(workflowId: string, imageMode: string, size: string) {
    return {
        ...defaultConfig,
        baseUrl: "https://gateway.test",
        apiKey: "test-key",
        apiFormat: "openai" as const,
        model: `local::${workflowId}`,
        imageModel: `local::${workflowId}`,
        imageMode,
        size,
        params: workflowId === "image-qwen21" ? { resolution: 1024, editCanvasRatio: "auto", editCanvasSize: "" } : {},
        channels: [
            {
                id: "local",
                name: "Local",
                baseUrl: "https://gateway.test",
                apiKey: "test-key",
                apiFormat: "openai" as const,
                models: [{ name: workflowId, capability: "image" as const, workflowId, label: workflowId, imageInputs: 16, variantModes: ["t2i", "edit"], defaultMode: "t2i" }],
            },
        ],
    };
}

type Captured = { mode: FormDataEntryValue | null; size: FormDataEntryValue | null; files: number };

async function sendEdit(workflowId: string, imageMode: string, size: string) {
    let captured: Captured | null = null;
    axios.defaults.adapter = async (request: any) => {
        const form = request.data as FormData;
        captured = { mode: form.get("mode"), size: form.get("size"), files: form.getAll("image").length };
        return {
            data: { created: 1, data: [{ b64_json: PNG.replace(/^data:image\/png;base64,/, "") }] },
            status: 200,
            statusText: "OK",
            headers: {},
            config: request,
        };
    };
    const references = [{ id: "ref-1", name: "ref.png", type: "image/png", dataUrl: PNG }];
    await requestEdit(configFor(workflowId, imageMode, size) as any, "换一套衣服", references as any);
    return captured as Captured;
}

test("Qwen multi-image edit drops an over-cap size inherited from another workflow", async () => {
    const captured = await sendEdit("image-qwen21", "edit", STALE_H3_SIZE);
    expect(captured.mode).toBe("edit");
    expect(captured.size).toBeNull();
    expect(captured.files).toBe(1);
});

test("H3-Image edit still sends the size its width/height bindings consume", async () => {
    const captured = await sendEdit("image-h3image", "edit", STALE_H3_SIZE);
    expect(captured.mode).toBe("edit");
    expect(captured.size).toBe(STALE_H3_SIZE);
});

test("Qwen text-to-image still rejects a size its latent size consumes", async () => {
    await i18n.changeLanguage("zh-CN");
    let message = "";
    try {
        await sendEdit("image-qwen21", "t2i", STALE_H3_SIZE);
    } catch (error) {
        message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toBe(i18n.t("apiErrors.imagePixelLimit"));
});
