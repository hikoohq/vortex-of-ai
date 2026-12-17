import * as assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { buildMarketOrgChart, computeMarketOrgLayout, computeMarketSpotlightPaths } from "./market-org-chart.js";
import { MarketOrgChartView } from "./market-org-chart-view.js";

describe("market-org-chart 3-tier builder", () => {
  it("Tier 1: uses explicit orgChart when provided and reconciles missing/stale members", () => {
    const built = buildMarketOrgChart({
      name: "纯调度分权协作组",
      leadMemberId: "dispatcher",
      members: [
        { id: "dispatcher", name: "调度负责人", role: "纯调度与进度统筹" },
        { id: "tech-lead", name: "技术主理", role: "方案与终裁" },
        { id: "dev", name: "主力开发", role: "核心实现" },
        { id: "reviewer", name: "独立审查", role: "安全与回归复核" },
      ],
      orgChart: {
        specVersion: "1",
        summary: "1 统筹 + 1 审查旁挂 + 1 交付线",
        top: { leadId: "dispatcher", staffIds: ["reviewer"] },
        roles: [
          { id: "r-lead", label: "统筹", tone: "brand" },
          { id: "r-rev", label: "把关", tone: "waiting" },
        ],
        squads: [{ id: "sq-1", name: "核心交付线", focus: "研发与契约", memberIds: ["tech-lead", "dev"] }],
        nodes: {
          dispatcher: { roleId: "r-lead", duty: "调度与巡检" },
          reviewer: { roleId: "r-rev", duty: "独立把关" },
          "tech-lead": { duty: "架构拆解" },
          dev: { duty: "代码交付" },
          ghost: { duty: "应被过滤" },
        },
        relations: [
          { from: "tech-lead", to: "dev", kind: "flow", label: "契约交接" },
          { from: "reviewer", to: "dispatcher", kind: "review", label: "把关" },
          { from: "ghost", to: "dev", kind: "flow", label: "无效" },
        ],
        source: "ai",
      },
    });

    assert.equal(built.origin, "explicit");
    assert.equal(built.chart.top.leadId, "dispatcher");
    assert.deepEqual(built.chart.top.staffIds, ["reviewer"]);
    assert.equal(built.chart.squads.length, 1);
    assert.equal(built.chart.squads[0].name, "核心交付线");
    assert.equal(built.chart.relations.length, 2);
    assert.equal("ghost" in built.chart.nodes, false);

    const layout = computeMarketOrgLayout(built.chart, { boxSingleSquad: built.hasSemanticSquads });
    const spotlight = computeMarketSpotlightPaths(layout, built.chart.relations, "tech-lead");
    assert.equal(spotlight.length, 1);
    assert.equal(spotlight[0].relation.to, "dev");
  });

  it("Tier 2: derives semantic lanes + side-mounted advisor from idleWatch.lanes", () => {
    const built = buildMarketOrgChart({
      name: "猫猫大肥鱼龙女",
      leadMemberId: "whale-lead",
      idleWatch: {
        mode: "lanes",
        lanes: [{ id: "track-1", name: "方向1·业务闭环", memberIds: ["track-lead", "backend", "bull"] }],
      },
      members: [
        { id: "whale-lead", name: "大肥鱼", role: "全局调度与巡检" },
        { id: "architect", name: "架构猫猫", role: "全局技术骨架与评审" },
        { id: "track-lead", name: "方向猫猫", role: "技术方案与合流" },
        { id: "backend", name: "纯后端龙女", role: "底层逻辑实现" },
        { id: "bull", name: "多头审查员", role: "单轮独立 CR · 专抓遗漏问题" },
      ],
    });

    assert.equal(built.origin, "lanes");
    assert.equal(built.hasSemanticSquads, true);
    assert.equal(built.chart.top.leadId, "whale-lead");
    assert.deepEqual(built.chart.top.staffIds, ["architect"]);
    assert.equal(built.chart.squads.length, 1);
    assert.equal(built.chart.squads[0].name, "方向1·业务闭环");
    assert.equal(built.chart.relations.length, 1);
    assert.equal(built.chart.relations[0].from, "architect");
    assert.equal(built.chart.relations[0].to, "whale-lead");
    assert.equal(built.chart.nodes.bull.duty, "专抓遗漏问题");
    assert.ok(built.chart.nodes.bull.roleId);
  });

  it("Tier 3: keeps flat single tier without fake split squads or awkward truncated sentence tags", () => {
    const built = buildMarketOrgChart({
      name: "纯调度分权协作组",
      leadMemberId: "dispatcher",
      members: [
        { id: "dispatcher", name: "调度负责人", role: "纯调度与进度统筹，不写业务代码。" },
        { id: "tech-lead", name: "技术主理", role: "独立负责业务拆解、接口契约冻结。" },
        { id: "frontend", name: "前端工程师", role: "按契约负责界面实现与验证。" },
        { id: "backend", name: "后端工程师", role: "按契约负责服务端逻辑与自动化测试。" },
        { id: "reviewer", name: "代码审查员", role: "定义边界与可验证的验收标准" },
        { id: "verifier", name: "验收工程师", role: "按真实使用场景验证交付结果。" },
      ],
    });

    assert.equal(built.origin, "flat");
    assert.equal(built.hasSemanticSquads, false);
    // Must NOT invent fake "xxx 1 / xxx 2" squads for 6 members without lanes!
    assert.equal(built.chart.squads.length, 1);
    assert.equal(built.chart.squads[0].memberIds.length, 5);
    // Must NOT truncate a single prose sentence into a fake tag
    assert.equal(built.chart.nodes.reviewer.roleId, undefined);
    assert.equal(built.chart.nodes.reviewer.duty, "定义边界与可验证的验收标准");
    // Normal comma prose sentence must NOT split into pseudo-tag
    assert.equal(built.chart.nodes.dispatcher.roleId, undefined);
  });

  it("renders fallback backup chip and focus-bar chain summary when resolveIdentity supplies chain metadata", () => {
    const html = renderToStaticMarkup(
      createElement(MarketOrgChartView, {
        group: {
          name: "研发组",
          leadMemberId: "lead",
          members: [
            { id: "lead", name: "总控", role: "统筹与验收" },
            { id: "dev", name: "开发", role: "核心实现" },
          ],
        },
        resolveIdentity: (member) =>
          member.id === "lead"
            ? { label: "猫猫", chainLabel: "猫猫 → 圣女 → 大肥鱼", fallbackCount: 2 }
            : { label: "龙女" },
      }),
    );
    assert.ok(html.includes("+2 替补"));
    assert.ok(html.includes("替补链：猫猫 → 圣女 → 大肥鱼"));
  });
});
