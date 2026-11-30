import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createPromptOptimizer } from "../src/prompt-optimizer.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("H3 skill documents the local cfg=1 prompt rules", () => {
  const skill = fs.readFileSync(path.join(root, "prompts", "skills", "h3-prompt-writing", "SKILL.md"), "utf8");
  assert.match(skill, /## Local H3 Compatibility Rules \(VDN \/ cfg=1\)/);
  for (const needle of [
    "Describe positively",
    "<Picture 1>",
    "one continuous locked-off shot from a tripod",
    "do not ban `cinematic` outright",
    "do not run a blanket find-and-replace",
    "I2VA, FL2VA, L2VA, and Ref2VA must reference their real keyframe or reference inputs",
  ]) {
    assert.ok(skill.includes(needle), `SKILL.md missing: ${needle}`);
  }
  assert.equal(/keyframe-only prompts must contain no/i.test(skill), false, "keyframe modes must use Picture labels");
});

test("local H3 rewrite rules reach the submitted workflow by name, not by a pinned template", () => {
  // v0.25.0 把本地 H3 优化改到 llama.cpp 节点族（llama_cpp_instruct_adv），
  // 规则由 prompt-optimizer 每次运行写进 system_prompt；模板文件本身不再钉住规则，
  // 而且 9B 用的是精简版规则（完整 skill 太长会超时）。所以断言点在「提交出去的工作流」。
  const workflow = JSON.parse(fs.readFileSync(path.join(root, "prompts", "h3-prompt-enhance.json"), "utf8"));
  assert.equal(workflow["3"]?.inputs?.system_prompt, "", "template must not pin rules that the optimizer overwrites");
  let submitted = null;
  const optimizer = createPromptOptimizer({
    config: { rootDir: root },
    comfy: {
      submit: async (next) => {
        submitted = next;
        return { promptId: "h3-rules" };
      },
      history: async () => ({
        status: { completed: true },
        outputs: { "4": { text: ["integrated_multimodal_description: [Shot 1] 一位古装人物站定，镜头不动。\noverall_soundscape: 风声。\nnon_diegetic_music: N/A"] } },
      }),
    },
    logger: null,
  });
  return optimizer
    .optimize({ prompt: "人物看向镜头", mode: "文生视频(T2VA)", duration: 5, engine: "local" })
    .then(() => {
      assert.ok(submitted, "local optimize must submit a workflow");
      const systemPrompt = submitted["3"]?.inputs?.system_prompt;
      assert.equal(typeof systemPrompt, "string");
      for (const needle of ["cfg=1", "正向事实", "<Picture 1>", "locked-off shot", "cinematic", "non_diegetic_music", "No subtitles, no captions, no on-screen text, no watermarks; no background music.", "角色唯一性"]) {
        assert.ok(systemPrompt.includes(needle), `local system prompt missing: ${needle}`);
      }
      // 精简版只保留 9B 跑得动的规则；完整 skill 的逐条细则仍由 SKILL.md 对云端负责。
      assert.equal(systemPrompt.includes("不做全局替换"), false, "the 9B prompt must stay short");
    });
});
