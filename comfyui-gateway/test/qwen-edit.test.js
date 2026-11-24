import assert from "node:assert/strict";
import test from "node:test";

import { normalizeH3ImageEditPrompt, reorderQwenEditFiles, reorderQwenEditPrompt, stripImageLabelPreamble } from "../src/qwen-edit.js";

test("strips the reference-label preamble before sending to non-Qwen workflows", () => {
  const zh = "参考图片编号：图片1。请按这些编号理解提示词中的图片引用。\n\nmario 16-bit pixel art";
  assert.equal(stripImageLabelPreamble(zh), "mario 16-bit pixel art");
  const en = "Reference image labels: Image 1. Use these labels to interpret image references in the prompt.\n\nmario 16-bit pixel art";
  assert.equal(stripImageLabelPreamble(en), "mario 16-bit pixel art");
  assert.equal(stripImageLabelPreamble("mario 16-bit pixel art"), "mario 16-bit pixel art");
  assert.equal(reorderQwenEditPrompt(zh, 1), "mario 16-bit pixel art");
});

test("Qwen multi-image edit keeps the source image first", () => {
  // v0.25.0 起 Qwen 多图编辑的「被编辑图」固定是上传顺序的第 1 张（工作流里对应
  // <Picture 1>），所以不能再把目标图挪到末尾，否则提示词编号和实际输入错位。
  const files = ["target.png", "ref.png", "extra.png"];
  assert.deepEqual(reorderQwenEditFiles(files), ["target.png", "ref.png", "extra.png"]);
  assert.deepEqual(reorderQwenEditFiles(["only.png"]), ["only.png"]);
});

test("Qwen edit prompt keeps the caller's own numbering and only drops the label preamble", () => {
  const prompt = "参考图片编号：图片1、图片2。请按这些编号理解提示词中的图片引用。\n\n保持原图整体构图；将香烟替换为图2中的棒棒糖。";
  const result = reorderQwenEditPrompt(prompt, 2);
  // 不再重排编号：图2 仍然指第 2 张上传的参考图。
  assert.match(result, /图2中的棒棒糖/);
  assert.doesNotMatch(result, /图片1中的棒棒糖/);
  assert.doesNotMatch(result, /参考图片编号/);
  assert.doesNotMatch(result, /图片顺序/);
  const crlf = reorderQwenEditPrompt("参考图片编号：图片1、图片2。\r\n\r\n保持原图；用图2的棒棒糖。", 2);
  assert.doesNotMatch(crlf, /参考图片编号/);
  assert.match(crlf, /图2的棒棒糖/);
});

test("H3-Image edit maps reference numbers to Picture labels", () => {
  // H3-Image 多图编辑是另一个分支（≤16 张）：它用 <Picture N> 标签，并把编号规则写在开头。
  const result = normalizeH3ImageEditPrompt("保持图1主体；图2提供衣服；只编辑图1。", 3);
  assert.match(result, /<Picture 1> is the image to edit/);
  assert.match(result, /Picture references: <Picture 1>, <Picture 2>, <Picture 3>/);
  assert.match(result, /保持<Picture 1>主体/);
  assert.match(result, /<Picture 3>?[^,]*/, "labels stay one-based");
  assert.match(result, /<Picture 2>提供衣服/);
  const alt = normalizeH3ImageEditPrompt("保持第1张；第2张提供衣服；第3张是参考。", 3);
  assert.match(alt, /保持<Picture 1>/);
  assert.match(alt, /<Picture 2>提供衣服/);
  assert.match(alt, /<Picture 3>是参考/);
  // 当前归一规则只认阿拉伯数字；中文数字（图一/图二）原样保留，避免测试假装已覆盖。
  const chinese = normalizeH3ImageEditPrompt("保持图一主体；图二提供衣服。", 3);
  assert.match(chinese, /保持图一主体/);
  assert.equal(normalizeH3ImageEditPrompt("没有图片引用", 0), "没有图片引用");
});
