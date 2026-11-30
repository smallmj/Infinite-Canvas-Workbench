import assert from "node:assert/strict";
import test from "node:test";

import { isOverseasHost, selectDownloadSources } from "../src/resource-sources.js";

// PLAN §6.2：`sources` 保持数组顺序重试；国外 URL 默认不参与，开关打开时才并入。
// 判定放在代码里，索引数据不改结构——索引是发布物，改它等于改协议。
test("known domestic mirrors are not overseas", () => {
    for (const host of [
        "www.modelscope.cn",
        "modelscope.cn",
        "hf-mirror.com",
        "mirrors.aliyun.com",
        "aifasthub.com",
        "gh-proxy.com",
        "ghfast.top",
    ]) {
        assert.equal(isOverseasHost(host), false, `${host} should be treated as domestic`);
    }
});

test("github, raw.githubusercontent and huggingface are overseas", () => {
    for (const host of ["github.com", "objects.githubusercontent.com", "raw.githubusercontent.com", "huggingface.co", "civitai.com"]) {
        assert.equal(isOverseasHost(host), true, `${host} should be treated as overseas`);
    }
});

test("a domestic mirror listed after an overseas URL is moved ahead of it", () => {
    const resource = {
        sources: [
            { url: "https://huggingface.co/a/model.safetensors", label: "上游" },
            { url: "https://www.modelscope.cn/datasets/x/resolve/master/model.safetensors", label: "魔搭" },
        ],
    };
    const picked = selectDownloadSources(resource, { allowOverseas: false });
    assert.deepEqual(picked.map((source) => source.label), ["魔搭"]);
    // 开关打开只是把国外源**追加**回候选，国内源仍然先试：§6.2 是「国内源优先」，
    // 不是「国内源与国外源平等轮询」。
    const all = selectDownloadSources(resource, { allowOverseas: true });
    assert.deepEqual(all.map((source) => source.label), ["魔搭", "上游"]);
});

test("a resource that only has overseas sources yields nothing when the switch is off", () => {
    const resource = { sources: [{ url: "https://github.com/foo/bar/archive/main.zip", label: "GitHub" }] };
    assert.deepEqual(selectDownloadSources(resource, { allowOverseas: false }), []);
    assert.equal(selectDownloadSources(resource, { allowOverseas: true }).length, 1);
});

test("bundled sources are local and always stay, even with overseas filtering on", () => {
    const resource = {
        bundleDir: "resources/nodes/unpacked/ComfyUI-Idol",
        sources: [
            { kind: "bundled", path: "resources/nodes/unpacked/ComfyUI-Idol", label: "随包" },
            { url: "https://github.com/x/y/archive/abc.zip", label: "GitHub 兜底" },
        ],
    };
    const picked = selectDownloadSources(resource, { allowOverseas: false });
    assert.deepEqual(picked.map((source) => source.label), ["随包"]);
});

test("the DOMESTIC list is ordered by the resource's own array, not by host preference", () => {
    const resource = {
        sources: [
            { url: "https://ghfast.top/https://raw.githubusercontent.com/a/b/main/node.zip", label: "国内加速 2" },
            { url: "https://gh-proxy.com/https://raw.githubusercontent.com/a/b/main/node.zip", label: "国内加速 1" },
            { url: "https://www.modelscope.cn/nodes/node.zip", label: "魔搭" },
        ],
    };
    const picked = selectDownloadSources(resource, { allowOverseas: false });
    assert.deepEqual(picked.map((source) => source.label), ["国内加速 2", "国内加速 1", "魔搭"]);
});

test("an unknown host is treated as overseas: the default candidate set stays domestic-only", () => {
    // §6.2 是硬要求：默认只走国内源。没列到的域名按境外处理——
    // 宁可少一个候选，也不要替用户偷偷出境下载。
    const resource = {
        sources: [
            { url: "https://mirror.example.com/model.bin", label: "未知域名" },
            { url: "https://www.modelscope.cn/x.bin", label: "魔搭" },
        ],
    };
    assert.deepEqual(selectDownloadSources(resource, { allowOverseas: false }).map((s) => s.label), ["魔搭"]);
    assert.deepEqual(selectDownloadSources(resource, { allowOverseas: true }).map((s) => s.label), ["魔搭", "未知域名"]);
});

test("sourcesOverseas is a separate list that joins only when allowed", () => {
    const resource = {
        sources: [{ url: "https://www.modelscope.cn/x.bin", label: "魔搭" }],
        sourcesOverseas: [{ url: "https://huggingface.co/x.bin", label: "上游" }],
    };
    assert.deepEqual(selectDownloadSources(resource, { allowOverseas: false }).map((s) => s.label), ["魔搭"]);
    assert.deepEqual(selectDownloadSources(resource, { allowOverseas: true }).map((s) => s.label), ["魔搭", "上游"]);
});

test("unparseable urls are dropped rather than crashing the install", () => {
    const resource = { sources: [{ url: "not a url" }, { url: "https://www.modelscope.cn/ok.bin", label: "魔搭" }] };
    assert.deepEqual(selectDownloadSources(resource, { allowOverseas: true }).map((s) => s.label), ["魔搭"]);
});

test("no-scheme hostnames are treated as domestic-safe only when they look local", () => {
    // 回环地址不是「国外源」，自测和自托管都靠它。
    assert.equal(isOverseasHost("127.0.0.1"), false);
    assert.equal(isOverseasHost("localhost"), false);
});
