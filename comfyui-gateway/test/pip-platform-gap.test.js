import assert from "node:assert/strict";
import test from "node:test";

import { pipPlatformGap, selectPipWheelForRuntime } from "../src/resources.js";

// PLAN §6.3：`wheelMatrix` 的匹配逻辑（python / torch / cuda 先到先匹配）保留，
// 但 `win_amd64` 与 CUDA 专属轮在 mac 上直接判**平台缺口**——不进安装清单，
// 也不报「缺资源」（那不是用户装得上的东西）。`py3-none-any` 照常可用。
//
// 这条判断必须发生在**选轮之前**：一轮坏轮被选中再失败，用户看到的是
// 「安装失败」，而事实是「这台机器装不了」，两者的处置完全不同。

const WINDOWS_CUDA_MATRIX = {
    id: "sage_h3",
    type: "pip",
    module: "sageattention",
    wheelMatrix: [
        { python: ">=3.10", torch: ">=2.10.0", cuda: "13.0", url: "https://example.test/sage-cu130-cp310-abi3-win_amd64.whl" },
        { python: ">=3.10", torch: ">=2.10.0", cuda: "12.8", url: "https://example.test/sage-cu128-cp310-abi3-win_amd64.whl" },
    ],
};

const UNIVERSAL_MATRIX = {
    id: "seedvr2_dep_diffusers",
    type: "pip",
    module: "diffusers",
    wheelMatrix: [{ url: "https://example.test/diffusers-0.33.1-py3-none-any.whl" }],
};

const WINDOWS_ONLY_ANY = {
    id: "seedvr2_dep_opencv",
    type: "pip",
    module: "cv2",
    wheelMatrix: [{ url: "https://example.test/opencv_python-4.10.0.84-cp37-abi3-win_amd64.whl" }],
};

const WHEELS_DICT_WINDOWS = {
    id: "prompt_llama_python",
    type: "pip",
    module: "llama_cpp",
    wheels: {
        "3.12": "https://example.test/llama_cpp_python-0.3.46%2Bcu128-cp312-cp312-win_amd64.whl",
        "3.13": "https://example.test/llama_cpp_python-0.3.46%2Bcu128-cp313-cp313-win_amd64.whl",
    },
};

test("a CUDA-only win_amd64 matrix is a platform gap on mac, not a missing resource", () => {
    const gap = pipPlatformGap(WINDOWS_CUDA_MATRIX, { platform: "darwin", arch: "arm64" });
    assert.ok(gap, "expected a platform gap");
    assert.equal(gap.kind, "platform");
    assert.match(gap.reason, /win_amd64|Windows/);
    // 平台缺口不能报成「缺资源」：那条会把用户引去重试。
    assert.notEqual(gap.kind, "resource");
});

test("a pure-python py3-none-any wheel is installable on mac", () => {
    assert.equal(pipPlatformGap(UNIVERSAL_MATRIX, { platform: "darwin", arch: "arm64" }), null);
});

test("a wheelMatrix that only has win_amd64 tags is a platform gap even without cuda", () => {
    const gap = pipPlatformGap(WINDOWS_ONLY_ANY, { platform: "darwin", arch: "arm64" });
    assert.ok(gap);
    assert.match(gap.reason, /win_amd64/);
});

test("the legacy wheels dict is filtered by the same rule", () => {
    const gap = pipPlatformGap(WHEELS_DICT_WINDOWS, { platform: "darwin", arch: "arm64" });
    assert.ok(gap, "a wheels dict full of win_amd64 wheels is still a platform gap");
    assert.equal(pipPlatformGap(WHEELS_DICT_WINDOWS, { platform: "win32", arch: "x64" }), null);
});

test("on Windows nothing is reclassified: the existing behaviour has to stay intact", () => {
    assert.equal(pipPlatformGap(WINDOWS_CUDA_MATRIX, { platform: "win32", arch: "x64" }), null);
    assert.equal(pipPlatformGap(WINDOWS_ONLY_ANY, { platform: "win32", arch: "x64" }), null);
    // 选轮逻辑本身不变：Windows 上仍按 python / torch / cuda 匹配。
    const picked = selectPipWheelForRuntime(WINDOWS_CUDA_MATRIX, { python: "3.12", torch: "2.11.0", cuda: "13.0" }, { platform: "win32" });
    assert.match(picked.url, /cu130/);
});

test("a matrix with at least one universally-installable entry is not a platform gap", () => {
    // 混合矩阵：CUDA 轮在 mac 上不可用，但纯 Python 那条能用，所以整体不是缺口；
    // 具体选哪一条由 selectPipWheelForRuntime 决定（它只挑能用的）。
    const mixed = {
        id: "mixed",
        type: "pip",
        module: "thing",
        wheelMatrix: [
            { cuda: "12.8", url: "https://example.test/thing-cu128-win_amd64.whl" },
            { url: "https://example.test/thing-py3-none-any.whl" },
        ],
    };
    assert.equal(pipPlatformGap(mixed, { platform: "darwin", arch: "arm64" }), null);
});

test("on mac, an all-CUDA matrix yields no wheel at all rather than a wrong one", () => {
    // 判平台缺口的目的是不让它进安装清单；真走到选轮这一步也不能挑出 win_amd64。
    assert.equal(selectPipWheelForRuntime(WINDOWS_CUDA_MATRIX, { python: "3.13", torch: "2.12.1", cuda: "" }), null);
    assert.equal(selectPipWheelForRuntime(WINDOWS_CUDA_MATRIX, { python: "3.13", torch: "2.12.1", cuda: "13.0" }, { platform: "darwin" }), null);
});

test("the reason names the concrete gap so the UI can explain it", () => {
    const cudaGap = pipPlatformGap(WINDOWS_CUDA_MATRIX, { platform: "darwin", arch: "arm64" });
    // 只含 CUDA 轮却带 win_amd64 标签时，「Windows 装不了」是更硬的那条事实，
    // 所以两种措辞都接受：用户需要的是能对上号的平台段。
    assert.match(cudaGap.reason, /CUDA|win_amd64/);
    assert.ok(cudaGap.details.includes("win_amd64"), JSON.stringify(cudaGap.details));
});
