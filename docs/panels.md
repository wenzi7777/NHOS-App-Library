# Readouts and panels

Not every app is a flow graph. A **readout** reads out what a device
measures: it names read-only device commands to poll and widgets to draw. A
**panel** is a readout that can also **act** — a table row gets a "⋯" menu, a
page gets tabs, and a Run box can start something that is stopped. The System
Monitor (`apps/sysmon`) is a panel.

Both are written in `apps/<id>/app.nhs`, like a flow: the manifest, then one
`export const readout = {...}` or `export const panel = {...}` instead of
code. The body is a constant -- objects, arrays, text, numbers, true/false,
null; comments and trailing commas are fine -- and is what a PR reviews.
`build-index` validates it and writes `app.nha` exactly as it does for a
compiled flow. Neither carries code. Both are installed on the device like any other package, so what a
device has travels with the device, but they occupy only a registry entry —
no slot, no budget, no dispatch; the firmware refuses to activate them
(`not_activatable:readout` / `not_activatable:panel`). The Desktop draws them.

Schemas for the package each builds to:
[readout.schema.json](../schema/readout.schema.json),
[panel.schema.json](../schema/panel.schema.json).

## Readout

```ts
export const manifest = { id: "...", name: "...", version: "1.0.0", author: "...", summary: "..." };

export const readout = {
  refresh_ms: 1000,                                   // 500..60000
  sources: [{ id: "tasks", command: "task_list", path: "tasks" }],
  sections: [
    { kind: "table", title: "Tasks", source: "tasks", columns: [{ label: "Task", field: "name" }] },
  ],
};
```

- **sources** (≤ 8): a device command from the read-only list in
  `sdk/lib/readoutset.mjs` (`task_list`, `service_list`, `app_list`,
  `memory_status`, `scan_health`, `status`, `sensor_sample`, `sysmon`,
  `thread_list`, …). Anything that writes is refused as
  `readout_source_not_allowed`. `path` picks a field of the result: an array
  becomes rows, an object one row.
- **sections** (≤ 8): `stats` (≤ 12 items), `table` (≤ 8 columns, optional
  `sort`, `bar`), `chart` (≤ 4 numeric series over 10–600 polls of history,
  kept in the browser).
- **formats**: `raw`, `int`, `permille`, `micros`, `bytes`, `percent`,
  `bool`, `text`. Presentation only: nothing computes a value the device did
  not report.

`kind: "readout"` stays supported unchanged; there is nothing to migrate.

## Panel

Everything a readout has, plus `manifest.permissions`, `panel.actions`, the
`tabs` and `run` sections and `row_actions` on tables. Needs firmware
**v1.19.0** (`min_os` must say so; older firmware refuses the kind as
`unsupported_kind`).

```ts
export const manifest = { ..., min_os: "v1.19.0", permissions: ["task_control"] };

export const panel = {
  sources: [{ id: "tasks", command: "sysmon", path: "scheduler.tasks" }],
  actions: [
    {
      id: "t_stop", label: "End task", command: "task_stop",
      args: { name: "$row.name" },
      when: { field: "state", ne: "stopped" },
      hidden_when: { field: "protected", eq: true },
      confirm: { message: "End {name} until reboot?", destructive: true },
    },
    {
      id: "t_rate", label: "Set rate", command: "task_set_period",
      args: { name: "$row.name", period_us: "$input.period_us" },
      input: { field: "period_us", kind: "number", min: 0, max: 10000000, default: "$row.period_us" },
    },
  ],
  sections: [
    { kind: "run", title: "Run", candidates: [{ source: "tasks", field: "name", action: "t_start" }] },
    { kind: "tabs", title: "Monitor", tabs: [
      { title: "Tasks", sections: [
        { kind: "table", title: "Tasks", source: "tasks", row_actions: ["t_stop", "t_rate"], columns: [...] },
      ] },
    ] },
  ],
};
```

### Permissions

What a panel may **send** is fixed by the permissions its manifest declares.
Each unlocks a short, fixed list (`sdk/lib/panelset.mjs`, mirrored by the
Desktop's renderer and backend gate):

| permission | commands |
|---|---|
| `task_control` | `task_stop`, `task_start`, `task_set_period` |
| `service_control` | `service_stop`, `service_start`, `service_restart` |
| `app_control` | `app_stop`, `app_start`, `app_revive` |

All of them act on **this boot only**; a reboot undoes them. Protection
(which tasks and services may be stopped) is enforced by the firmware, not by
the panel — the UI only greys protected rows out.

Some commands are refused whatever is declared (`panel_command_forbidden`):
`set_*`, `file_write*`, `file_delete`, `reboot*`, `app_install`,
`app_uninstall`, `app_activate`, `app_enable`, `app_disable`, `config_set`,
`enter_maintenance`, `exit_maintenance`, `factory_reset`, `ota_update`.
Anything else outside the table is `panel_command_unknown`; a listed command
whose permission is not declared is `panel_permission_missing`. Least
privilege is enforced both ways: a declared permission no action uses is
`unused_permission`, and an action no row menu or Run box triggers is
`unused_action`. Arbitrary commands remain the Terminal's job.

The Desktop shows the declared permissions when a panel is installed or
first opened, and every action goes through a confirmation (`destructive`
draws it red).

### Actions (≤ 16)

- `id`, `label`, `command` — as above.
- `args` (≤ 8): each value is a **constant** (string ≤ 64, number, boolean),
  **`$row.<field>`** (that field of the row the action was invoked on), or
  **`$input.<field>`** (what the operator typed into this action's `input`).
  Nothing is computed; `"$row.name + 1"`, `"${x}"`, `"$env.X"` are refused as
  `invalid_arg_template`. Values are sent as data and never become code.
- `input`: one value asked for before sending — `field`, `kind` (`number` |
  `text`), `label`, `min`/`max`/`step` (number), `max_length` (text, ≤ 64),
  `default` (a constant or `$row.<field>`).
- `when` / `hidden_when`: see [Conditions](#conditions).
- `confirm`: `title`, `message` (`{field}` is replaced with the row's value,
  as text), `destructive`. Without a message the Desktop asks generically.

### Conditions

`when` decides whether an action can be used on a row, `hidden_when` whether
it is offered at all. Each is one condition or a list of up to 4.

| | Combines | None declared | Effect |
|---|---|---|---|
| `when` | **AND**: every condition must hold | enabled | greyed out in the ⋯ menu; not offered by Run |
| `hidden_when` | **OR**: any one condition is enough | shown | left out of the menu and Run |

The two are independent and hidden wins: an action can be enabled and hidden
at once (a running task that is protected), and then it is not shown.

A condition is `{"field": f, "eq": constant}` or `{"field": f, "ne":
constant}` — exactly one operator; anything else (`in`, `gt`, a bare field)
is refused at validation as `invalid_when` / `invalid_hidden_when`.

- **Comparison is by value, as text.** `{"eq": 1}` matches `1` and `"1"`;
  `{"eq": true}` matches `true` and `"true"`. The firmware's hand-built JSON
  reports both forms.
- **A missing or null field matches nothing, `ne` included.** Nothing
  reported, nothing matched. So an action gated on a field an older firmware
  does not report is disabled rather than guessed at, and a `hidden_when` on
  such a field hides nothing.
- `field` may be a dotted path into the row (see [Field paths](#field-paths)),
  at most 6 steps; a deeper path counts as missing. Inherited object keys
  (`constructor`, …) are never fields.

```ts
// Enabled only on a running, unprotected task; hidden on protected ones.
when: [{ field: "state", eq: "running" }, { field: "protected", eq: false }],
hidden_when: { field: "always_run", eq: true },
```

This is the one definition: `panelset.actionEnabled`, `panelset.actionHidden`
and `panelset.CONDITION_CASES` in the SDK. The Desktop's renderer is tested
against every case, so a panel behaves the same wherever it is drawn.

These are presentation only. The firmware enforces its own protection
(`task_protected`, `service_protected`) whatever a panel shows.

### Sections

- `table` gains `row_actions` (≤ 8 action ids), drawn as each row's ⋯ menu.
- `tabs`: `tabs` (≤ 8) of `{title, sections}`; a tab holds stats, tables,
  charts and run, but not another `tabs`.
- `run`: a single input box that autocompletes every row of each candidate's
  `source` (by its `field`) for which that candidate's `action` is enabled;
  Enter runs the action on that row. It can only trigger declared actions.
  Candidates ≤ 8.

### Field paths

In a panel, `path` and every `field` may be a dotted path — each step an
object key or an array index (`scheduler.tasks`, `memory.heap_free`,
`threads.cores.0.busy_permille`). Nothing else: no brackets, no expressions.
This lets one `sysmon` poll feed every widget; sources that share a command
are polled once per refresh.

## The `sysmon` snapshot (firmware v1.19.0)

```
{ uptime_ms, loop_busy_permille,
  scheduler: { busy_permille, tasks: [{ name, state (running|idle|stopped), enabled,
               always_run, protected, fixed_period, period_us, default_period_us,
               invocations, last_us, max_us, cpu_permille }] },
  services:  { services: [{ name, state, restartable, stoppable, operator_stopped,
               restarts, health_failures }] },
  apps:      { budget_us, ..., apps: [{ name, state, budget_us, last_us, overruns, ... }],
               governor: {...} },
  memory:    { heap_free, heap_total, heap_used, heap_largest_free_block, heap_min_free },
  scan:      { actual_scan_fps, overrun_frames, last_scan_duration_us, ... },
  threads:   { wall_us, cores: [{ core, busy_permille }], thread_count,
               threads: [{ name, state, priority, base_priority, core, stack_free_min, cpu_permille }] },
  airtime:   {...} }
```

`thread_list` returns the `threads` object on its own.

## Limits

Readouts and panels are bound by the same package size limit as a flow
(`MAX_PACKAGE_BYTES` = 8192 canonical bytes since v1.19.0, 4096 before),
because the device reads the whole file into one buffer at install. A panel
needs v1.19.0 anyway; a readout meant for older firmware should stay under
4096.
