import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { ToolNotDispatched, toolServices } from "../packages/core/dist/index.js";
import { skillCatalogPlugin, skillSources } from "../packages/skills/dist/index.js";
import { pptxPlugin } from "../packages/pptx/dist/index.js";

test("the optional PPTX plugin emits an approval-gated, editable presentation artifact", async () => {
  const rendered = [];
  const contributions = new Map();
  await pptxPlugin({ renderer: { async check(bytes, slides, signal) {
    signal.throwIfAborted();
    rendered.push({ bytes, slides });
  } } }).activate({
    require(service) {
      if (service.id === "agent-runtime") return { async loadSkill(name, markdown) {
        assert.equal(name, "make-presentation");
        assert.match(markdown, /# Make an editable presentation/);
        return { content: markdown };
      } };
      return { tools: { enabled: () => new Set(["generate_pptx"]) } };
    },
    contribute(service, value) { contributions.set(service, value); },
  });
  const provider = contributions.get(toolServices.registered);
  skillCatalogPlugin([contributions.get(skillSources)]).activate({
    require: () => ({ loadSkill: async (_, content) => ({ content }) }),
    contribute(service, value) { contributions.set(service, value); },
  });
  const scope = { botId: "bot", userId: "user", appId: null, groupId: null, conversationId: "conversation" };
  const skill = contributions.get(toolServices.scoped);
  const [offer] = skill.definitions(scope);
  assert.equal(offer.definition.name, "read_skill");
  assert.match((await skill.execute(offer, { name: "make-presentation" }, { ...scope, signal: AbortSignal.timeout(1_000) })).content, /Move supporting detail to speaker notes/);
  const [tool] = provider.definitions();
  assert.equal(tool.name, "generate_pptx");
  assert.equal(tool.effect, "write");
  assert.equal(provider.available(tool.name, { conversationId: null, groupId: null }), false);
  assert.equal(provider.available(tool.name, { conversationId: "private-conversation", groupId: null }), true);
  const input = {
    filename: "AgentDescent.pptx",
    title: "AgentDescent",
    subtitle: "异步并行的 Agent 改进",
    slides: [{
      title: "异步合并",
      layout: "steps",
      points: [{ heading: "提议改动", text: "Worker 生成差异" }, { heading: "验证提交", text: "聚合器验证结果" }],
      notes: "来源 https://github.com/Birfy/agentdescent",
    }, {
      title: "合并结果",
      layout: "metrics",
      metrics: { max: 48, items: [{ label: "keyed union", value: 0 }, { label: "reflective merge", value: 42 }] },
      points: [{ heading: "适用边界", text: "仅适用于本实验设置" }],
      notes: "来源 https://github.com/Birfy/agentdescent",
    }],
  };
  const context = { signal: new AbortController().signal };
  await assert.rejects(provider.execute(tool.name, { ...input, filename: "../AgentDescent.pptx" }, context), ToolNotDispatched);
  const metricSlide = input.slides[1];
  await assert.rejects(provider.execute(tool.name, {
    ...input, slides: [{ ...metricSlide, metrics: { ...metricSlide.metrics, max: 10 } }],
  }, context), ToolNotDispatched);
  await assert.rejects(provider.execute(tool.name, {
    ...input, slides: [{
      title: "Too much text", layout: "steps", lead: "Keep the process readable.",
      points: Array.from({ length: 4 }, () => ({ heading: "连续流程", text: "内".repeat(95) })),
    }],
  }, context), /Estimated text overflow on slide\(s\) 2/);
  assert.equal(rendered.length, 0);
  const { artifact, content } = await provider.execute(tool.name, input, context);
  assert.match(content, /All slides rendered successfully/);
  assert.equal(rendered.length, 1);
  assert.deepEqual(rendered[0], { bytes: artifact.bytes, slides: 3 });
  assert.equal(artifact.name, input.filename);
  assert.match(artifact.mediaType, /^application\//);
  const check = spawnSync(process.env.HYPERBOT_TEST_PYTHON || "python3", ["-c", `
from io import BytesIO
from zipfile import ZipFile
from xml.etree import ElementTree
import sys

with ZipFile(BytesIO(sys.stdin.buffer.read())) as pptx:
    assert pptx.testzip() is None
    slides = [name for name in pptx.namelist() if name.startswith("ppt/slides/slide") and name.endswith(".xml")]
    assert sorted(slides) == ["ppt/slides/slide1.xml", "ppt/slides/slide2.xml", "ppt/slides/slide3.xml"]
    slide = ElementTree.fromstring(pptx.read("ppt/slides/slide2.xml"))
    text = [node.text for node in slide.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}t")]
    assert "Worker 生成差异" in text
    chart = ElementTree.fromstring(pptx.read("ppt/slides/slide3.xml"))
    assert "42 / 48" in [node.text for node in chart.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}t")]
    notes = pptx.read("ppt/notesSlides/notesSlide2.xml").decode()
    assert "https://github.com/Birfy/agentdescent" in notes
`], { input: artifact.bytes, encoding: "utf8" });
  assert.ifError(check.error);
  assert.equal(check.status, 0, check.stderr);
});
