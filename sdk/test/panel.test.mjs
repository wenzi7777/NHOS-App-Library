// Panel packages.
//
// A panel is a readout that can also act. What keeps it safe is that it is
// still declarative, and that what it may SEND is fixed by the permissions its
// manifest declares -- each one a short, fixed list of commands. These tests
// pin that table and every way around it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test } from "node:test";

import {
  MAX_PACKAGE_BYTES,
  PackageError,
  analyzePanel,
  canonicalBytes,
  compileView,
  panelset,
  readoutset,
  validatePackage,
} from "../lib/index.mjs";
import { APPS, ROOT, clone, loadPackage, loadReadoutFixture } from "./helpers.mjs";

const SOURCE = readFileSync(join(APPS, "sysmon", "app.nhs"), "utf8");
const GOOD = compileView(SOURCE);

/**
 * A minimal panel to mutate: one table with one action.
 * @returns {Record<string, any>}
 */
function minimal() {
  return {
    nhapp: 1,
    kind: "panel",
    manifest: {
      id: "mini", name: "Mini", version: "1.0.0", author: "test", summary: "fixture",
      min_os: "v1.19.0", permissions: ["task_control"],
    },
    panel: {
      sources: [{ id: "tasks", command: "sysmon", path: "scheduler.tasks" }],
      actions: [{ id: "stop", label: "End", command: "task_stop", args: { name: "$row.name" } }],
      sections: [{ kind: "table", title: "Tasks", source: "tasks", row_actions: ["stop"], columns: [{ label: "Task", field: "name" }] }],
    },
  };
}

/**
 * @param {unknown} doc
 * @param {string} prefix
 */
function assertRejects(doc, prefix) {
  assert.throws(() => validatePackage(doc), (error) => {
    assert.ok(error instanceof PackageError);
    assert.ok(error.code.startsWith(prefix), `expected ${prefix}, got ${error.code}`);
    return true;
  });
}

/** @param {Record<string, any>} action */
function withAction(action) {
  const doc = minimal();
  doc.panel.actions = [action];
  doc.panel.sections[0].row_actions = [action.id];
  return doc;
}

describe("sysmon", () => {
  test("the shipped panel validates", () => {
    const report = validatePackage(clone(GOOD), canonicalBytes(GOOD));
    assert.equal(report.kind, "panel");
    assert.equal(report.nodes, 0);
    assert.deepEqual([...(report.permissions ?? [])].sort(), ["app_control", "service_control", "task_control"]);
    assert.equal(report.minOs, "v1.19.0");
  });

  test("it fits the device package limit", () => {
    // Stored on the device like any other package, so it is bound by the
    // same parse buffer.
    assert.ok(canonicalBytes(GOOD).length <= MAX_PACKAGE_BYTES, `${canonicalBytes(GOOD).length} bytes`);
  });

  test("it polls one command per refresh", () => {
    // Over ESP-NOW a Hub carries one command per device at a time; sysmon
    // exists so that a monitor is one poll, not five.
    assert.deepEqual([...new Set(GOOD.panel.sources.map((/** @type {{command: string}} */ s) => s.command))], ["sysmon"]);
  });

  test("it only reports what the device measures", () => {
    const text = JSON.stringify(GOOD, null, 1).toLowerCase();
    for (const invented of ['"field": "ram"', '"field": "power"', '"field": "energy"', '"field": "watts"', '"field": "current_ma"']) {
      assert.ok(!text.includes(invented), invented);
    }
  });

  test("system threads are read-only", () => {
    // FreeRTOS threads belong to the SDK and the radio stacks; the monitor
    // shows them and nothing can stop one.
    const tabs = GOOD.panel.sections.find((/** @type {{kind: string}} */ s) => s.kind === "tabs").tabs;
    const threads = tabs.find((/** @type {{title: string}} */ t) => t.title === "Threads");
    for (const section of threads.sections) assert.equal(section.row_actions, undefined);
  });

  test("the editor analysis accepts it", () => {
    const analysis = analyzePanel(SOURCE);
    assert.equal(analysis.ok, true, JSON.stringify(analysis.diagnostics));
    assert.equal(analysis.kind, "panel");
  });

  test("the catalog lists it as a panel with its permissions", () => {
    const index = JSON.parse(readFileSync(join(ROOT, "index.json"), "utf8"));
    const entry = index.apps.find((/** @type {{id: string}} */ e) => e.id === "sysmon");
    assert.equal(entry.kind, "panel");
    assert.equal(entry.version, "2.0.0");
    assert.deepEqual([...entry.permissions].sort(), ["app_control", "service_control", "task_control"]);
  });
});

describe("permissions", () => {
  test("the table is exactly the agreed command lists", () => {
    // The Desktop renderer and backend gate mirror this table; changing it is
    // a change to all three.
    assert.deepEqual(panelset.PERMISSIONS, {
      task_control: ["task_stop", "task_start", "task_set_period"],
      service_control: ["service_stop", "service_start", "service_restart"],
      app_control: ["app_stop", "app_start", "app_revive"],
    });
  });

  test("no permission unlocks a forbidden command", () => {
    for (const command of panelset.ACTION_COMMANDS) {
      assert.ok(!panelset.isForbiddenCommand(command), command);
      assert.ok(!readoutset.ALLOWED_SOURCES.has(command), `${command} would be polled`);
    }
  });

  test("a command needs its permission", () => {
    const doc = minimal();
    doc.manifest.permissions = ["service_control"];
    assertRejects(doc, "panel_permission_missing:task_stop");
    const none = minimal();
    delete none.manifest.permissions;
    assertRejects(none, "panel_permission_missing:task_stop");
  });

  test("a forbidden command is refused whatever is declared", () => {
    for (const command of ["reboot", "reboot_to_bootloader", "set_scan_timing", "set_imu", "file_write_begin",
      "file_write_chunk", "file_delete", "app_install", "app_uninstall", "app_enable", "app_disable",
      "config_set", "enter_maintenance", "factory_reset"]) {
      const doc = withAction({ id: "x", label: "X", command });
      doc.manifest.permissions = Object.keys(panelset.PERMISSIONS);
      doc.panel.actions.push({ id: "y", label: "Y", command: "task_stop" }, { id: "z", label: "Z", command: "service_stop" }, { id: "w", label: "W", command: "app_stop" });
      doc.panel.sections[0].row_actions.push("y", "z", "w");
      assertRejects(doc, `panel_command_forbidden:${command}`);
    }
  });

  test("a command outside every permission is refused", () => {
    for (const command of ["status", "task_list", "sysmon", "gpio_write", ""]) {
      assertRejects(withAction({ id: "x", label: "X", command }), "panel_command_unknown");
    }
  });

  test("unknown, duplicate and unused permissions are refused", () => {
    const unknown = minimal();
    unknown.manifest.permissions = ["task_control", "root"];
    assertRejects(unknown, "unknown_permission:root");
    const dup = minimal();
    dup.manifest.permissions = ["task_control", "task_control"];
    assertRejects(dup, "duplicate_permission:task_control");
    const unused = minimal();
    unused.manifest.permissions = ["task_control", "app_control"];
    assertRejects(unused, "unused_permission:app_control");
  });

  test("only a panel declares permissions", () => {
    const flow = loadPackage("taps");
    flow.manifest.permissions = ["task_control"];
    assertRejects(flow, "permissions_only_for_panel");
  });
});

describe("templates", () => {
  test("constants, $row and $input are accepted", () => {
    const doc = withAction({
      id: "rate", label: "Rate", command: "task_set_period",
      args: { name: "$row.name", period_us: "$input.period_us", note: "plain", n: 3, on: true },
      input: { field: "period_us", kind: "number", min: 0, max: 10, default: "$row.period_us" },
    });
    assert.equal(validatePackage(doc).kind, "panel");
  });

  test("anything that looks like code is refused", () => {
    for (const value of ["$row.name + 1", "${name}", "$env.HOME", "$row", "$row.", "$row.a.b", "$input.Name", "$(reboot)", "$"]) {
      assertRejects(withAction({ id: "x", label: "X", command: "task_stop", args: { name: value } }), "invalid_arg_template");
    }
  });

  test("an argument is a scalar", () => {
    for (const value of [{ a: 1 }, [1], null, Number.NaN, "x".repeat(panelset.MAX_ARG_TEXT + 1)]) {
      assertRejects(withAction({ id: "x", label: "X", command: "task_stop", args: { name: value } }), "invalid_arg_value");
    }
  });

  test("$input must name the action's own input", () => {
    assertRejects(withAction({ id: "x", label: "X", command: "task_stop", args: { name: "$input.name" } }), "unknown_input_field:name");
    assertRejects(withAction({
      id: "x", label: "X", command: "task_stop", args: { name: "$input.other" }, input: { field: "name" },
    }), "unknown_input_field:other");
  });

  test("an input default comes from a constant or the row", () => {
    assertRejects(withAction({
      id: "x", label: "X", command: "task_set_period", args: { period_us: "$input.p" }, input: { field: "p", default: "$input.p" },
    }), "invalid_arg_template");
  });

  test("argument names are identifiers", () => {
    assertRejects(withAction({ id: "x", label: "X", command: "task_stop", args: { "na-me": "a" } }), "invalid_arg_name");
  });

  test("conditions compare one field to a constant", () => {
    const good = withAction({ id: "x", label: "X", command: "task_stop", when: [{ field: "state", ne: "stopped" }], hidden_when: { field: "protected", eq: true } });
    assert.equal(validatePackage(good).kind, "panel");
    assertRejects(withAction({ id: "x", label: "X", command: "task_stop", when: { field: "state", eq: "a", ne: "b" } }), "invalid_when");
    assertRejects(withAction({ id: "x", label: "X", command: "task_stop", when: { field: "state", eq: "$row.x" } }), "invalid_when");
    assertRejects(withAction({ id: "x", label: "X", command: "task_stop", hidden_when: { field: "a..b", eq: 1 } }), "invalid_hidden_when");
    assertRejects(withAction({ id: "x", label: "X", command: "task_stop", when: [] }), "invalid_when");
  });
});

describe("shape", () => {
  test("row actions and the Run box must name declared actions", () => {
    const row = minimal();
    row.panel.sections[0].row_actions = ["stop", "nope"];
    assertRejects(row, "unknown_action:nope");
    const run = minimal();
    run.panel.sections.push({ kind: "run", title: "Run", candidates: [{ source: "tasks", field: "name", action: "nope" }] });
    assertRejects(run, "unknown_action:nope");
  });

  test("an action nothing triggers is refused", () => {
    const doc = minimal();
    doc.panel.actions.push({ id: "start", label: "Start", command: "task_start", args: { name: "$row.name" } });
    assertRejects(doc, "unused_action:start");
  });

  test("an action triggered only from Run is used", () => {
    const doc = minimal();
    doc.panel.actions.push({ id: "start", label: "Start", command: "task_start", args: { name: "$row.name" } });
    doc.panel.sections.push({ kind: "run", title: "Run", candidates: [{ source: "tasks", field: "name", action: "start" }] });
    assert.equal(validatePackage(doc).actions, 2);
  });

  test("duplicate action ids are refused", () => {
    const doc = minimal();
    doc.panel.actions.push(clone(doc.panel.actions[0]));
    assertRejects(doc, "duplicate_action_id:stop");
  });

  test("actions and tabs are bounded", () => {
    const many = minimal();
    many.panel.actions = Array.from({ length: panelset.MAX_ACTIONS + 1 }, (_, i) => ({ id: `a${i}`, label: "A", command: "task_stop" }));
    assertRejects(many, "too_many_actions");
    const tabs = minimal();
    const tab = { title: "T", sections: [clone(tabs.panel.sections[0])] };
    tabs.panel.sections = [{ kind: "tabs", title: "Tabs", tabs: Array.from({ length: panelset.MAX_TABS + 1 }, () => clone(tab)) }];
    assertRejects(tabs, "too_many_tabs");
  });

  test("tabs do not nest", () => {
    const doc = minimal();
    const inner = { kind: "tabs", title: "Inner", tabs: [{ title: "A", sections: [clone(doc.panel.sections[0])] }] };
    doc.panel.sections = [{ kind: "tabs", title: "Outer", tabs: [{ title: "B", sections: [inner] }] }];
    assertRejects(doc, "nested_tabs");
  });

  test("a tab needs a title and sections", () => {
    const doc = minimal();
    doc.panel.sections = [{ kind: "tabs", title: "Outer", tabs: [{ title: "", sections: [clone(doc.panel.sections[0])] }] }];
    assertRejects(doc, "missing_tab_title");
    doc.panel.sections[0].tabs[0] = { title: "A", sections: [] };
    assertRejects(doc, "missing_sections");
  });

  test("sources are the readout's read-only list", () => {
    assert.equal(panelset.ALLOWED_SOURCES, readoutset.ALLOWED_SOURCES);
    for (const command of ["sysmon", "thread_list"]) assert.ok(readoutset.ALLOWED_SOURCES.has(command), command);
    const doc = minimal();
    doc.panel.sources[0].command = "task_stop";
    assertRejects(doc, "readout_source_not_allowed:task_stop");
  });

  test("paths and fields are dotted keys, nothing more", () => {
    const path = minimal();
    path.panel.sources[0].path = "scheduler..tasks";
    assertRejects(path, "invalid_source_path");
    const field = minimal();
    field.panel.sections[0].columns[0].field = "name()";
    assertRejects(field, "invalid_field_path");
  });

  test("a panel needs firmware that knows the kind", () => {
    const doc = minimal();
    doc.manifest.min_os = "v1.18.0";
    assertRejects(doc, "min_os_too_low");
    delete doc.manifest.min_os;
    assertRejects(doc, "min_os_too_low");
  });

  test("a panel carries no graph and no readout; a flow carries no panel", () => {
    const nodes = minimal();
    nodes.nodes = [{ op: "total" }];
    assertRejects(nodes, "panel_must_not_declare_nodes");
    const readout = minimal();
    readout.readout = {};
    assertRejects(readout, "panel_must_not_declare_a_readout");
    const flow = loadPackage("taps");
    flow.panel = GOOD.panel;
    assertRejects(flow, "flow_must_not_declare_a_panel");
    const readoutWithPanel = loadReadoutFixture();
    readoutWithPanel.panel = {};
    assertRejects(readoutWithPanel, "readout_must_not_declare_a_panel");
  });

  test("a panel without actions is a readout in panel form", () => {
    const doc = minimal();
    delete doc.manifest.permissions;
    doc.panel.actions = [];
    delete doc.panel.sections[0].row_actions;
    const report = validatePackage(doc);
    assert.equal(report.actions, 0);
    assert.deepEqual(report.permissions, []);
  });

  test("a panel error is pinned to the offending line", () => {
    const source = SOURCE.replace('command: "app_revive"', 'command: "reboot"');
    const analysis = analyzePanel(source);
    assert.equal(analysis.ok, false);
    assert.match(analysis.diagnostics[0].message, /never send/);
    const line = source.split("\n").findIndex((l) => l.includes('"reboot"')) + 1;
    assert.equal(analysis.diagnostics[0].line, line);
  });
});

describe("conditions", () => {
  test("when is AND, hidden_when is OR, a missing field matches nothing", () => {
    for (const [what, when, hiddenWhen, row, enabled, hidden] of panelset.CONDITION_CASES) {
      assert.equal(panelset.actionEnabled(when, row), enabled, `${what}: enabled`);
      assert.equal(panelset.actionHidden(hiddenWhen, row), hidden, `${what}: hidden`);
    }
  });

  test("every condition the validator accepts is one the rule can evaluate", () => {
    const panel = clone(GOOD);
    for (const action of panel.panel.actions) {
      for (const key of ["when", "hidden_when"]) {
        const list = action[key] === undefined ? [] : [action[key]].flat();
        for (const condition of list) {
          assert.equal(["eq", "ne"].filter((op) => op in condition).length, 1, `${action.id}.${key}`);
        }
      }
    }
  });

  test("the validator refuses an operator the rule does not know", () => {
    const panel = clone(GOOD);
    panel.panel.actions[0].when = { field: "state", in: ["running"] };
    assert.throws(() => validatePackage(panel), PackageError);
  });
});
