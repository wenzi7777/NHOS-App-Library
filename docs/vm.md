# NHVM/1 — the NHOS app virtual machine

Status: phase 1 shipped in firmware v2.0.0 (every app runs on the VM, the
flow graph is gone). Phase 2 and 3 (v2.1.0, branch `feat/app-vm-p2`): apps
are written in TypeScript ([authoring.md](authoring.md)) and reach storage,
other apps, device settings and the I2C/UART pins through system calls (§8).

## 1. Goals and non-goals

Goals:

- **General apps**: loops, variables, fixed-size arrays, functions, event
  handlers; later phases add hardware I/O, device control and messaging
  through system calls (§8).
- **Third-party safe**: a package cannot read or write outside its own memory,
  cannot call what it did not declare, cannot run longer than its slice, and
  cannot make the scan miss a deadline.
- **RAM neutral, heap free**: the whole runtime fits in the static RAM the
  four `FlowApp` slots use today (10,800 B, `flowApps` in the map file). The
  VM never calls `malloc`. Devices report a minimum free heap of ~50 KB of
  unknown contiguity; this design does not touch it.
- **Existing apps keep working**: every 2.0.0 library app, rewritten in
  TypeScript as 3.0.0, produces the same outputs frame for frame
  (`sdk/test/equivalence.test.mjs` keeps the 2.0.0 packages as fixtures).

Non-goals: dynamic allocation, strings as values, recursion, floating-point
determinism across architectures beyond IEEE-754 single precision, running
native code, loading code at run time.

## 2. Execution model

The VM runs inside the main loop's `apps` task (core 1), like `FlowApp` does
today. There is no second thread, so the firmware's invariant -- every module
is touched by exactly one thread, no locks anywhere -- is kept.

What replaces the flow graph's static cost bound is **resumable execution**:

- Every instruction costs fuel (§5.3). The interpreter checks the clock every
  64 fuel units; once the app's current allocation (from `AppGovernor`, as
  today) is spent, it **suspends** the handler: `pc`, `sp` and the frame
  pointer are kept, and the next `apps` tick resumes exactly there.
- An app therefore never holds the CPU for more than its slice plus one
  64-unit check interval, whatever its code does. An infinite loop is not a
  fault by itself; it is an app that never finishes a handler (§6).
- Containment is unchanged: overruns of the slice (a single native op or
  system call that takes too long) count toward `Killed`; scan pressure
  produces `Suspended`; budget events still reach the app.

## 3. Memory

### 3.1 The pool

Firmware v2.1.0: one static pool of 8 KB (`AppPool`, `kPoolBytes` = 8192)
holds every running app; there are no slots and no fixed number of apps. The
pool itself is the limit. (v2.0.0 had four `AppVm` objects and a 4 KB pool for
their images.)

Activating an app carves one block out of the pool, first-fit:

```
block = control block | image
control block = AppVm (pc, sp, handler state, inbox, counters, load) -- 572 B
image = code | constants | arena
arena = globals | arrays | native state | rings | call frames | operand stack
```

Storage buffers (the value table and the 256 B row buffer) are taken from the
pool only for apps that declare `storage`.

All sizes are fixed by the package: the SDK reports the whole block as
`memoryBytes` (`memory_bytes` in the catalog and in `app_list_packages`), and
the device takes it in full when the app starts, so a running app never runs
out of memory. If the block does not fit in any free run, activation is
refused with `app_pool_exhausted`; nothing is evicted. Deactivating frees the
block; the pool is compacted (blocks moved down, base pointers updated) only
while every app is between handlers, which is the only time no `pc` is live.

### 3.2 Values

One value type: **IEEE-754 float32**, 4 bytes. Booleans are 0.0 / 1.0 (any
non-zero is true). Integers are exact up to 2^24. Bit operations (§4.2)
convert through `uint32` and back. This keeps the stack, arena and verifier
untyped and every slot the same width.

### 3.3 Addressing

Every memory reference is an **arena offset in slots** (4 B units), checked:

- Static operands (`LOADG 12`) are checked once by the verifier.
- Dynamic ones (array index) are checked at run time against the array's
  declared length, encoded in the instruction. Out of range is a fault
  (`array_bounds`), never a clamp.

There are no pointers a program can form, so there is nothing else to check.

## 4. Instruction set

Encoding: 1 opcode byte, then operands little-endian. `u8`, `u16`, `i16`
(relative jump, from the next instruction). Stack effect is `pops → pushes`.

### 4.1 Data

| Op | Operands | Stack | Meaning |
|---|---|---|---|
| `PUSHK` | u16 k | → 1 | constant k |
| `PUSH0` / `PUSH1` | | → 1 | 0.0 / 1.0 |
| `POP` / `DUP` / `SWAP` | | | |
| `LOADG` / `STOREG` | u16 slot | → 1 / 1 → | global |
| `LOADL` / `STOREL` | u8 slot | → 1 / 1 → | local, relative to fp |
| `ALOAD` | u16 base, u16 len | 1 → 1 | `arena[base + i]`, `0 ≤ i < len` |
| `ASTORE` | u16 base, u16 len | 2 → | `i, v` |

### 4.2 Arithmetic and logic

`ADD SUB MUL DIV MOD NEG ABS MIN MAX FLOOR SQRT ATAN2 CLAMP` (CLAMP is 3 → 1).
`DIV` and `MOD` by zero give 0, as the flow graph's do; `MOD` is `fmodf`.
`SQRT` of a negative is 0. `ATAN2` is in degrees.
`LT LE GT GE EQ NE NOT AND OR` produce 0/1 (`AND`/`OR` are not
short-circuit; the compiler emits jumps for `&&`/`||`).
`BAND BOR BXOR SHL SHR` truncate both sides to `uint32` (negative → 0,
NaN → 0), shift counts mod 32.

### 4.3 Control

| Op | Operands | Meaning |
|---|---|---|
| `JMP` | i16 | jump |
| `JZ` / `JNZ` | i16 | pop, jump if zero / non-zero |
| `CALL` | u16 fn | push return frame; fn's locals are cleared to 0 |
| `RET` | u8 n | return n values (0 or 1) |
| `END` | | handler finished |

Functions are numbered in the package's function table (§7). The call graph
must be acyclic and at most 8 deep; the verifier proves both, so each
function's locals get a fixed place in the frame region and no call can
overflow it.

### 4.4 Native operators

`NAT u8 op, u16 state` runs one of the existing flow operators with its
state record at arena offset `state`. **`op` is the `FlowOp` number** from
`opset.mjs`/`AppContract.h` -- the same append-only numbering, which the
device already persists with counter values, so persisted counts carry over.

Each op's inputs come from the stack (its `inputs` count), its scalar
parameters (`value`, `hysteresis`, `ms`, `lo`/`hi`, region bounds, `field`,
`rel`, colour, row, digits, label, event name) come from a **parameter
record** in the constant area, referenced from the state record header, and
its result is pushed (one value; boolean ops push 0/1). State sizes are
listed per op in `opset.mjs` (`stateSlots`); windowed ops add their ring
(`window` slots), which replaces the per-slot `windowPool`.

Every operator keeps its exact semantics, including `threshold` latching,
`debounce`/`for`, `button()` one-frame presses, `counter`/`persist`,
`on fall`, percent regions and the output ops (`oled_text`, `oled_bar`,
`ext_pixel`, `ext_meter`, `led`). The flow graph's `gate` becomes a `JZ`
around the gated code; a skipped native op keeps its state, exactly as a
skipped node does today.

### 4.5 System calls

`SYS u16 id` calls entry `id` of the system-call table (§8). Each entry
declares its capability, argument and result counts and its fuel cost class.

## 5. Handlers, events and fuel

### 5.1 Entry points

A package lists entry points by event (`VM_EVENTS`): `start` 0, `frame` 1,
`tick` 2, `button` 3, `message` 4, `budget` 5, `stop` 6, `idle_tick` 7.
Missing ones are ignored.

- `start` runs once, before the first other handler.
- `tick` runs on every 10 Hz tick; `idle_tick` only while no frame has
  arrived for 250 ms (what `on("idle")` compiles to).
- `button` runs for each short press. Without it, a press is seen by
  `button()` (the `button` native) in the next frame or tick run.
- `message` runs once per queued message. There is one `message` entry; it
  compares the topic with `msg_is` and calls the handler for it.
- `stop` runs when the app is stopped or removed, unless it faulted or is
  suspended; then the device undoes what the app changed (device settings,
  the stream, the UART) whatever the handler did.

### 5.2 Delivery

- One handler runs at a time per app. While it is suspended, a new **frame**
  replaces any pending one and increments `frames_skipped`; a non-zero
  `frames_skipped` at the end of a handler is emitted as a `frames_skipped`
  event (same reasoning as `degraded`: a silent change in data fidelity must
  be recorded).
- Other events go to a 4-entry queue; a full queue increments `events_dropped`.
  Messages from other apps have their own 4-entry queue per app and run before
  the next event, each as its own run.
- Matrix reads always see the **latest** frame. A handler that suspends and
  resumes may see a newer frame after the resume; `frame_seq()` (§8) lets an
  author detect it. Loop-free handlers -- every legacy app -- never suspend
  within their budget.
- Output buffers (OLED rows, strip, status LED request) are cleared when a
  `frame` handler starts, so only what this frame drew is shown, as today.

### 5.3 Fuel

| Class | Fuel |
|---|---|
| data, arithmetic, control | 1 |
| scalar native op | 4 |
| sweep native op | 1 per cell (225 on 15×15) |
| `features` | 2 per cell |
| system call | per table entry |

Fuel is a scheduling unit, not time: the interpreter reads
`esp_timer_get_time()` every 64 units and suspends when the slice is spent.
For a loop-free handler the SDK still reports a static worst case, in µs, from
the same per-op costs `opset.mjs` uses today.

## 6. Faults

A fault stops the app (`Faulted`, with a reason in `app_list` and an event):
`array_bounds`, `stack_overflow`, `stack_underflow` (both unreachable after
verification; checked anyway in debug builds), `bad_syscall_arg`,
`capability_denied` (unreachable after verification), `native_fault`.

An app whose `frame` handler has not finished for **5 s** while frames keep
arriving is stopped as `starved` (it can never keep up). Background apps that
legitimately loop over ticks are exempt only for the `tick` handler.

## 7. Package format (`.nha`)

Canonical JSON (sorted keys, no whitespace), at most 8192 bytes, so the
install path, digest and `app_install` are those of every other package:

```json
{
  "nhapp": 1,
  "kind": "flow",
  "name": "taps",
  "manifest": {
    "id": "taps", "name": "Tap Counter", "version": "3.0.0", "author": "...",
    "summary": "...", "capabilities": ["button", "display", "read_matrix"],
    "min_os": "v2.1.0"
  },
  "vm": "<base64 image>",
  "symbols": [{ "name": "press", "kind": "Debounce", "type": "boolean" }]
}
```

- `vm` is the image: header, function table, entries, init records, node
  table, strings, constants, code (`encodeImage` in `vm.mjs`). Strings hold
  labels, event names, keys and topics (<= 23 characters, printable ASCII).
- The **node table** lists each stateful object and then each top-level
  `let`, with its op, flags (bit 0 persist, bit 1 boolean) and arena slot.
  The device keys persisted counters and `app_list outputs` by it; the
  Desktop's live view reads values through it. `symbols` gives each entry its
  source name, in the same order; the device ignores it.
- A package with `nodes` is a 2.0.0 flow graph package; v2.1.0 tools refuse it
  (`nodes_not_supported:rebuild_with_sdk_3`). The 2.0.0 firmware ran its `vm`
  and ignored `nodes`, so a 3.0.0 package needs only `min_os: v2.1.0` to be
  refused cleanly by an older device.

## 8. System calls

The table is `VM_SYSCALLS` in `vmset.mjs`, generated into `AppContract.h`.
Append-only numbering. Strings are string-table indices.

| id | Name | Cap | Args → Res | Meaning |
|---|---|---|---|---|
| 0 | `now_ms` | — | 0 → 1 | uptime ms (mod 2^24) |
| 1 | `frame_seq` | — | 0 → 1 | sequence of the latest frame (mod 2^24) |
| 2 / 3 | `rows` / `cols` | `read_matrix` | 0 → 1 | matrix shape |
| 4 | `cell` | `read_matrix` | 2 → 1 | one cell (`r`, `c`; out of range → fault) |
| 5 | `emit_value` | `emit_event` | 2 → 0 | string, value |
| 6 | `log` | — | 2 → 0 | string, value; rate-limited |
| 7 | `store_get` | `storage`★ | 1 → 1 | key → value (0 if unset); ≤ 16 keys |
| 8 | `store_set` | `storage`★ | 2 → 0 | key, value |
| 9 | `store_append` | `storage`★ | 5 → 1 | file, a, b, c, d → 1 written / 0 quota full |
| 10 | `store_clear` | `storage`★ | 1 → 0 | file |
| 11 | `app_publish` | `app_ipc` | 2 → 0 | topic, value |
| 12 | `msg_value` | `app_ipc` | 0 → 1 | the current message's value |
| 13 | `msg_is` | `app_ipc` | 1 → 1 | whether the current message's topic is this string |
| 14 | `device_config_get` | `device_config`★ | 1 → 1 | whitelisted key → value |
| 15 | `device_config_set` | `device_config`★ | 2 → 1 | key, value → 1 applied / 0 refused |
| 16 | `device_stream` | `device_stream`★ | 1 → 0 | 0 pause / 1 resume streaming |
| 17 | `i2c_read8` | `io_i2c`★ | 2 → 1 | addr, reg → byte or -1 |
| 18 | `i2c_read16` | `io_i2c`★ | 2 → 1 | addr, reg → big-endian word or -1 |
| 19 | `i2c_write8` | `io_i2c`★ | 3 → 1 | addr, reg, byte → 0 or -1 |
| 20 | `i2c_read` | `io_i2c`★ | 4 → 1 | addr, reg, base, n → n or -1 |
| 21 | `i2c_write` | `io_i2c`★ | 3 → 1 | addr, base, n → n or -1 |
| 22 | `uart_open` | `io_uart`★ | 1 → 1 | baud → 1 / 0 |
| 23 | `uart_close` | `io_uart`★ | 0 → 0 | |
| 24 | `uart_write` | `io_uart`★ | 1 → 1 | byte → bytes queued |
| 25 | `uart_write_buf` | `io_uart`★ | 2 → 1 | base, n → bytes queued |
| 26 | `uart_available` | `io_uart`★ | 0 → 1 | bytes waiting |
| 27 | `uart_read` | `io_uart`★ | 0 → 1 | a byte or -1 |

★ dangerous: the install must grant it (`app_install` `grant`). `base, n`
name arena slots `[base, base + n)`, one byte per slot, `n` ≤ 32; a range
outside the arena or a string index outside the table is `bad_syscall_arg`.
An I2C address outside 0x08–0x77 or one of the board's own chips
(`I2C_DENIED`), a value that is not a byte, a NACK or a timeout returns -1
instead: hardware that is not there is not the app's bug. `io_i2c`/`io_uart` exist only on boards
with `NHOS_BOARD_HAS_APP_I2C`/`_UART` (v1.5.F, v2.0.F); elsewhere the install
is refused as `capability_unsupported`.

## 9. Verifier (on the device, at install and bind)

Runs once, linear in code size, before anything executes. Refuses the
package unless:

1. Every opcode is known and every instruction lies fully inside `code`.
2. Every jump target is an instruction boundary inside the same function.
3. Abstract interpretation of stack depth: each instruction has one depth on
   every path, it never goes below 0, never above `image.stack`, and is 0 at
   `END` and `RET`'s required count.
4. Every `LOADG/STOREG/ALOAD/ASTORE/NAT` arena reference, plus its length or
   state size, is inside `arena`; every `LOADL/STOREL` is inside its
   function's `locals`; every `PUSHK` inside `consts`; every string index
   inside `strings`.
5. Every `NAT` op exists in this firmware and every `NAT`/`SYS` capability is
   declared.
6. The call graph is acyclic and at most 8 deep.
7. The computed image size equals `image` and fits the pool.

The SDK runs the same verifier (JS) before upload; `firmware-contract` tests
pin the two together on shared fixtures.

## 10. Conformance

- `sdk/test/vm-native.test.mjs` builds `VmCore.cpp` for the host under the
  address and undefined-behaviour sanitizers and runs it side by side with
  `vm.mjs` on every library app, on 300 random programs from the compiler
  (`randomProgram` in `helpers.mjs`: loops, functions, short-circuits, every
  object and output) and on 3000 corrupted images. Verdicts, host calls and
  every arena slot must match bit for bit.
- `sdk/test/equivalence.test.mjs` runs each 3.0.0 library app against its
  2.0.0 package (kept in `sdk/test/fixtures/apps-2.0.0/`) through random
  traces of frames, ticks, presses and sensor samples; every event, LED,
  OLED row, strip pixel and persisted counter must match after every step.
- `sdk/test/firmware-contract.test.mjs` checks that `AppContract.h` is the
  one `gen-contract` writes and that the firmware's constants match.
