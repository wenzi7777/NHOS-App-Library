/// <reference path="../types/nhos.d.ts" />
// Echoes whatever arrives on UART0 (FPC1.16 RX, FPC1.17 TX) back, and counts
// the bytes. v1.5.F / v2.0.F only; needs `io_uart`.

export const manifest = {
  id: "ex_uart",
  name: "UART Echo",
  version: "1.0.0",
  author: "wenzi7777",
  summary: "Echoes UART0 at 115200 baud and counts the bytes.",
  category: "example",
} as const;

const line = new Float32Array(32);
let received = 0;
let open = false;

on("start", () => {
  open = uart.open(115200);
});

on("tick", () => {
  if (!open) return;
  let n = 0;
  while (uart.available() > 0 && n < 32) {
    const b = uart.read();
    if (b < 0) break;
    line[n] = b;
    n++;
  }
  if (n > 0) {
    uart.writeBytes(line, n);
    received += n;
    emit("rx_bytes", received);
  }
  oled.text(0, "UART rx", received);
});

on("stop", () => {
  uart.close();
});
