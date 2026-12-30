import { describe, expect, it } from "vitest";

import {
  BROWSER_TOOLS,
  buildBrowserApprovalPolicy,
  decideGate,
  effectiveTier,
  grantKey,
  isDevtoolsWhitelisted,
  requiresPerCallApproval,
  toolDef,
  type SaveTargetLike,
} from "./policy";
import { NO_OVERLAY_TOOL_NAMES, OVERLAY_TOOL_NAMES } from "./actionOverlay";
import { isDialogBlockedTool } from "./inputTools";
import { CORE_BROWSER_TOOL_NAMES, filterBrowserToolsByProfile, TESTING_BROWSER_TOOL_NAMES } from "./schemaProfiles";
import { SessionGate } from "./sessionGate";
import {
  BROWSER_TOOL_SPECS,
  isDevtoolsHiddenWhenOff,
  isWriteLikeToolSpec,
  SAVE_PATH_TOOL_NAMES,
  toolSpec,
} from "./toolSpec";

const WS_FRESH: SaveTargetLike = {
  canonicalRealPath: "/ws/out.bin",
  isolated: false,
  exists: false,
};

const ISO_FRESH: SaveTargetLike = {
  canonicalRealPath: "/userdata/browser-payloads/s1/out.bin",
  isolated: true,
  exists: false,
};

const ISO_EXISTING: SaveTargetLike = {
  canonicalRealPath: "/userdata/browser-payloads/s1/out.bin",
  isolated: true,
  exists: true,
};

describe("ToolSpec SSOT consistency", () => {
  it("keeps 52 tools aligned across ToolSpec, BROWSER_TOOLS, actionOverlay, and schemaProfiles", () => {
    expect(BROWSER_TOOLS).toHaveLength(52);
    expect(BROWSER_TOOL_SPECS.size).toBe(52);

    for (const def of BROWSER_TOOLS) {
      const spec = toolSpec(def.name);
      expect(spec, `missing ToolSpec for ${def.name}`).toBeDefined();
      expect(spec!.def).toBe(def);
      expect(toolDef(def.name)).toBe(def);

      const inOverlay = OVERLAY_TOOL_NAMES.has(def.name);
      const inNoOverlay = NO_OVERLAY_TOOL_NAMES.has(def.name);
      expect(inOverlay !== inNoOverlay, `${def.name} overlay partition`).toBe(true);
      expect(inOverlay).toBe(spec!.overlayEligible);
      expect(isDialogBlockedTool(def.name)).toBe(!spec!.dialogSafe);
    }

    for (const name of CORE_BROWSER_TOOL_NAMES) {
      expect(BROWSER_TOOL_SPECS.has(name), `CORE_BROWSER_TOOL_NAMES unknown: ${name}`).toBe(true);
    }
    for (const name of TESTING_BROWSER_TOOL_NAMES) {
      expect(BROWSER_TOOL_SPECS.has(name), `TESTING_BROWSER_TOOL_NAMES unknown: ${name}`).toBe(true);
    }
    expect(filterBrowserToolsByProfile(BROWSER_TOOLS, "full")).toHaveLength(52);
    expect(isDevtoolsHiddenWhenOff(toolDef("clear_console")!)).toBe(true);
    expect(isDevtoolsHiddenWhenOff(toolDef("get_network")!)).toBe(true);
    expect(isDevtoolsHiddenWhenOff(toolDef("snapshot")!)).toBe(false);
  });

  it("enforces effectiveTier across dynamic tier upgrades and write-like detection", () => {
    expect(effectiveTier(toolDef("downloads")!, { action: "list" })).toBe("read");
    expect(effectiveTier(toolDef("downloads")!, { action: "read", id: "d1" })).toBe("inspect");
    expect(effectiveTier(toolDef("take_screenshot")!, {})).toBe("read");
    expect(effectiveTier(toolDef("take_screenshot")!, { dismissOverlays: true })).toBe("write");
    expect(isWriteLikeToolSpec(toolDef("take_screenshot")!, { dismissOverlays: true })).toBe(true);
    expect(isWriteLikeToolSpec(toolDef("take_screenshot")!, { filePath: "/ws/a.png" })).toBe(true);
    expect(isWriteLikeToolSpec(toolDef("get_network")!, { responseFilePath: "/ws/a.json" })).toBe(true);
  });
});

describe("Zero-bypass save-path & per-call authorization invariants", () => {
  it("GLOBAL INVARIANT: requiresPerCallApproval(def, args, 'yolo', false, saveTarget) === true => grantKey === undefined", () => {
    const cases: Array<{
      tool: string;
      args: Record<string, unknown>;
      host?: string;
      saveTarget?: SaveTargetLike;
      expectPerCall: boolean;
    }> = [
      // Certificate fingerprint
      { tool: "navigate_page", args: { url: "https://a.example", certificateFingerprint: "AA:BB" }, expectPerCall: true },
      { tool: "new_page", args: { url: "https://a.example", certificateFingerprint: "AA:BB" }, expectPerCall: true },
      // Mock route high-risk & continueHeaders
      { tool: "mock_route", args: { urlPattern: "/api", fetchReal: true }, expectPerCall: true },
      { tool: "mock_route", args: { urlPattern: "/api", headers: { "Set-Cookie": "a=1" } }, expectPerCall: true },
      { tool: "mock_route", args: { urlPattern: "/api", continueHeaders: { "x-a": "1" } }, expectPerCall: true },
      // Click repeat > 1
      { tool: "click", args: { selector: "#b", repeat: 3 }, expectPerCall: true },
      // Downloads read
      { tool: "downloads", args: { action: "read", id: "d1" }, host: "a.example", expectPerCall: true },
      // Storage values=true
      { tool: "get_storage", args: { values: true, keys: ["token"] }, host: "a.example", expectPerCall: true },
      // Heap snapshot even in isolated dir
      { tool: "memory_snapshot", args: { mode: "heap", filePath: ISO_FRESH.canonicalRealPath }, host: "a.example", saveTarget: ISO_FRESH, expectPerCall: true },
      { tool: "memory_snapshot", args: { mode: "heap" }, host: "a.example", expectPerCall: true },
      // All 6 SAVE_PATH_TOOL_NAMES under omitted / workspace / overwrite / fresh-isolated
      ...[...SAVE_PATH_TOOL_NAMES].filter((t) => t !== "memory_snapshot").flatMap((tool) => [
        { tool, args: { filePath: "/ws/out.png", baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: undefined, expectPerCall: true },
        { tool, args: { filePath: WS_FRESH.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: WS_FRESH, expectPerCall: true },
        { tool, args: { filePath: ISO_EXISTING.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: ISO_EXISTING, expectPerCall: true },
        { tool, args: { filePath: ISO_FRESH.canonicalRealPath, baselinePath: "/ws/base.png" }, host: "a.example", saveTarget: ISO_FRESH, expectPerCall: false },
      ]),
      // get_network responseFilePath under omitted / workspace / overwrite / fresh-isolated
      { tool: "get_network", args: { requestId: "r1", responseFilePath: "/ws/b.json" }, host: "a.example", saveTarget: undefined, expectPerCall: true },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, host: "a.example", saveTarget: WS_FRESH, expectPerCall: true },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: ISO_EXISTING.canonicalRealPath }, host: "a.example", saveTarget: ISO_EXISTING, expectPerCall: true },
      { tool: "get_network", args: { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, host: "a.example", saveTarget: ISO_FRESH, expectPerCall: false },
      // evaluate_script saveToFile
      { tool: "evaluate_script", args: { script: "1", saveToFile: WS_FRESH.canonicalRealPath }, saveTarget: WS_FRESH, expectPerCall: true },
      { tool: "evaluate_script", args: { script: "1", saveToFile: ISO_FRESH.canonicalRealPath }, saveTarget: ISO_FRESH, expectPerCall: false },
    ];

    for (const c of cases) {
      const def = toolDef(c.tool)!;
      const perCall = requiresPerCallApproval(def, c.args, "yolo", false, c.saveTarget);
      expect(perCall, `perCall mismatch for ${c.tool} ${JSON.stringify(c.args)}`).toBe(c.expectPerCall);
      const key = grantKey("s1", def, c.args, c.host, c.saveTarget);
      if (perCall) {
        expect(key, `FORCED per_call MUST have undefined grantKey: ${c.tool}`).toBeUndefined();
        const gate = decideGate(def, c.args, ["a.example"], "yolo", false, c.saveTarget);
        expect(gate.decision, `FORCED per_call MUST require approval even in yolo: ${c.tool}`).toBe("approve");
      }
    }
  });

  it("enforces distinct isolated grantKeys and domain-binding for get_network(responseFilePath)", () => {
    const shotDef = toolDef("take_screenshot")!;
    expect(grantKey("s1", shotDef, { filePath: ISO_FRESH.canonicalRealPath }, undefined, ISO_FRESH)).toBe(
      "s1|save:take_screenshot:isolated",
    );
    expect(decideGate(shotDef, { filePath: ISO_FRESH.canonicalRealPath }, [], "yolo", false, ISO_FRESH)).toEqual({
      decision: "allow",
    });
    expect(decideGate(shotDef, { filePath: ISO_FRESH.canonicalRealPath }, [], "default", false, ISO_FRESH).decision).toBe(
      "approve",
    );

    // visual_compare with workspace filePath must NOT bypass via visual_compare autoMode early return
    const vcDef = toolDef("visual_compare")!;
    expect(decideGate(vcDef, { baselinePath: "/ws/b.png", filePath: WS_FRESH.canonicalRealPath }, [], "yolo", false, WS_FRESH).decision).toBe(
      "approve",
    );
    expect(decideGate(vcDef, { baselinePath: "/ws/b.png" }, [], "yolo", false)).toEqual({ decision: "allow" });

    // get_network(responseFilePath) in isolated dir still binds contextHost and does NOT bypass domain gate in yolo
    const netDef = toolDef("get_network")!;
    expect(grantKey("s1", netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, "Api.Example.COM", ISO_FRESH)).toBe(
      "s1|inspect:get_network_body:api.example.com:isolated",
    );
    expect(grantKey("s1", netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, "", ISO_FRESH)).toBeUndefined();
    expect(decideGate(netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, [], "yolo", false, ISO_FRESH).decision).toBe(
      "approve",
    );

    // downloads(read) gets its own reason, not the get_network body message
    const dlGate = decideGate(toolDef("downloads")!, { action: "read", id: "d1" }, [], "yolo", false);
    expect(dlGate.decision).toBe("approve");
    if (dlGate.decision === "approve") {
      expect(dlGate.reason).toContain("downloads read");
    }
  });

  it("enforces dual-lock hideSessionOption, isolated labels, and grantOnAllow=false for save calls", () => {
    const shotDef = toolDef("take_screenshot")!;
    const isoKey = grantKey("s1", shotDef, { filePath: ISO_FRESH.canonicalRealPath }, undefined, ISO_FRESH);
    const isoPol = buildBrowserApprovalPolicy(shotDef, { filePath: ISO_FRESH.canonicalRealPath }, isoKey, "session", ISO_FRESH);
    expect(isoPol.hideSessionOption).toBe(false);
    expect(isoPol.options.map((o) => o.optionId)).toEqual(["allow", "allow_session", "reject"]);
    expect(isoPol.grantOnAllow).toBe(false);

    // Workspace save: forcedApproval=true AND memKey=undefined -> dual-lock hides allow_session
    const wsPol = buildBrowserApprovalPolicy(shotDef, { filePath: WS_FRESH.canonicalRealPath }, undefined, "session", WS_FRESH);
    expect(wsPol.hideSessionOption).toBe(true);
    expect(wsPol.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    // Even if a caller erroneously passed a non-empty memKey, forcedApproval still locks out allow_session!
    const forgedPol = buildBrowserApprovalPolicy(shotDef, { filePath: WS_FRESH.canonicalRealPath }, "s1|forged", "session", WS_FRESH);
    expect(forgedPol.hideSessionOption).toBe(true);
    expect(forgedPol.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    // Sensitive fill passes memKey=undefined -> hides allow_session even though fill itself is not forcedApproval
    const fillDef = toolDef("fill")!;
    const sensPol = buildBrowserApprovalPolicy(fillDef, { selector: "#pwd", value: "x" }, undefined, "session");
    expect(sensPol.hideSessionOption).toBe(true);
    expect(sensPol.options.map((o) => o.optionId)).toEqual(["allow", "reject"]);

    // Isolated get_network(responseFilePath): allow_session shown with isolated body copy, grantOnAllow stays false
    const netDef = toolDef("get_network")!;
    const netIsoKey = grantKey("s1", netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, "a.example", ISO_FRESH);
    const netIsoPol = buildBrowserApprovalPolicy(netDef, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, netIsoKey, "session", ISO_FRESH);
    expect(netIsoPol.hideSessionOption).toBe(false);
    expect(netIsoPol.grantOnAllow).toBe(false);
  });

  it("fail-closes isDevtoolsWhitelisted for get_storage(values=true) and non-isolated/overwrite responseFilePath", () => {
    const netDef = toolDef("get_network")!;
    const stoDef = toolDef("get_storage")!;
    const wl = ["example.com"];

    // 3-arg backwards compat still works
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl)).toBe(true);
    expect(isDevtoolsWhitelisted(stoDef, "example.com", wl)).toBe(true);

    // 4/5-arg hardened checks
    expect(isDevtoolsWhitelisted(stoDef, "example.com", wl, { keys: ["a"] })).toBe(true);
    expect(isDevtoolsWhitelisted(stoDef, "example.com", wl, { values: true, keys: ["token"] })).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { includeBody: true })).toBe(true);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: "/ws/a.json" })).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: WS_FRESH.canonicalRealPath }, WS_FRESH)).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: ISO_EXISTING.canonicalRealPath }, ISO_EXISTING)).toBe(false);
    expect(isDevtoolsWhitelisted(netDef, "example.com", wl, { requestId: "r1", responseFilePath: ISO_FRESH.canonicalRealPath }, ISO_FRESH)).toBe(true);
  });

  it("preserves backwards-compatible assertWriteAllowed signatures while blocking downloads(read)", () => {
    const gate = new SessionGate();
    const fakePage = {} as never;
    const barrier = gate.beginBarrier("s1", fakePage);
    barrier.abort();

    // Old 1-arg / 2-arg calls remain valid
    expect(() => gate.assertWriteAllowed("s1")).toThrow();
    expect(() => gate.assertWriteAllowed("s1", "click")).toThrow();
    expect(() => gate.assertWriteAllowed("s1", "list_pages")).not.toThrow();
    expect(() => gate.assertWriteAllowed("s1", "handle_dialog")).not.toThrow();
    expect(() => gate.assertWriteAllowed("s1", "downloads", { action: "list" })).not.toThrow();
    expect(() => gate.assertWriteAllowed("s1", "downloads", { action: "read", id: "d1" })).toThrow();
    barrier.settle();
  });
});
