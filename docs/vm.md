# NHVM/1 — the NHOS app virtual machine

Status: **draft** (branch `feat/app-vm`). Replaces the flow graph
(`FlowApp`) as the one and only kind of NHOS app. Nothing here ships until the
performance gate in the plan passes; if it fails, the branch is dropped and
the flow graph stays.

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
- **Existing apps keep working**: every `.nhs` app recompiles unchanged and
  produces the same outputs, frame for frame.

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

One static pool, `uint8_t gAppPool[10240]`, replaces `FlowApp flowApps[4]`.
Each slot additionally keeps a fixed control block (≤ 128 B: pc, sp, fp,
fuel, handler state, event queue, counters), so the total stays under the
10,800 B it replaces.

When a package is bound to a slot, its **image** is carved out of the pool
first-fit:

```
image = code | constants | arena
arena = globals | arrays | native state | rings | call frames | operand stack
```

All sizes are fixed by the package and checked at install time. If the image
does not fit in any free run of the pool, binding is refused with
`app_pool_exhausted`; nothing is evicted. Unbinding frees the run; the pool
is compacted (images moved down, base pointers updated) only while every slot
is between handlers, which is the only time no `pc` is live.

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

A package lists entry points by event: `start`, `frame`, `tick`, `button`,
`message`, `budget`, `stop`. Missing ones are ignored. The legacy
declarations (`signal`, `event`, `emit`, `show`, ...) compile into the
`frame` handler (and `tick` for `background yes`), in the order the flow
graph evaluates them today.

### 5.2 Delivery

- One handler runs at a time per app. While it is suspended, a new **frame**
  replaces any pending one and increments `frames_skipped`; a non-zero
  `frames_skipped` at the end of a handler is emitted as a `frames_skipped`
  event (same reasoning as `degraded`: a silent change in data fidelity must
  be recorded).
- Other events go to a 4-entry queue; a full queue increments `events_dropped`.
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

## 7. Package format (`.nha`, `format: "nhvm/1"`)

Still canonical JSON, still ≤ 8192 B, so the install path, digest and
`app_install` do not change:

```json
{
  "format": "nhvm/1",
  "id": "gait", "name": "...", "version": "2.0.0", "summary": "...",
  "capabilities": ["read_matrix", "emit_event"],
  "min_os": "v2.0.0",
  "image": { "code": 412, "consts": 96, "arena": 188, "stack": 16 },
  "entries": { "frame": 0, "tick": 0 },
  "functions": [ { "pc": 0, "locals": 0 } ],
  "strings": ["heel_strike", "Heel"],
  "consts": "<base64 float32[]>",
  "code": "<base64 bytecode>"
}
```

- `strings` holds labels and event names (≤ 23 chars, printable ASCII);
  parameter records refer to them by index.
- `image` sizes are in bytes; the device recomputes them from the content and
  refuses a mismatch.
- A package without `format` is a flow graph: the new firmware does not run
  it and reports it as `needs_update` in `app_list`.

## 8. System calls

The table lives in `opset.mjs` next to the ops and is generated into
`AppContract.h`. Append-only numbering. Phase 1 needs only:

| id | Name | Cap | Args → Res | Meaning |
|---|---|---|---|---|
| 0 | `now_ms` | — | 0 → 1 | uptime ms (mod 2^24) |
| 1 | `frame_seq` | — | 0 → 1 | sequence of the latest frame (mod 2^24) |
| 2 | `rows` / 3 `cols` | `read_matrix` | 0 → 1 | matrix shape |
| 4 | `cell` | `read_matrix` | 2 → 1 | one cell (`r`, `c`; out of range → fault) |
| 5 | `emit_value` | `emit_event` | 2 → 0 | string index, value |
| 6 | `log` | — | 2 → 0 | string index, value; rate-limited |

Reserved for later phases (numbers assigned when implemented, each with its
own capability and, where it applies, the board allow-list and fail-safe
rules of the plan): `store.*`, `app.publish/subscribe`, `device.config_get/set`,
`device.stream`, `io.gpio_*`, `io.pwm_*`, `io.i2c_*`, `io.uart_*`,
`net.send`.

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

`sdk/test/fixtures/vm/` holds, for every op and syscall and for each library
app: a package, an input trace (frames, button presses, ticks) and the
expected outputs (events, OLED rows, strip, LED). The JS VM (simulator) and
the C VM (native test harness, built for the host) must both reproduce them
byte for byte, and each migrated app must reproduce the outputs of its flow
graph version on the same trace.
