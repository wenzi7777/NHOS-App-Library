/// <reference path="../types/nhos.d.ts" />
// Reads a TMP117 temperature sensor (address 0x48) on the exposed I2C bus,
// twice a second. v1.5.F / v2.0.F only; needs `io_i2c`.

export const manifest = {
  id: "ex_tmp117",
  name: "TMP117 Reader",
  version: "1.0.0",
  author: "wenzi7777",
  summary: "Temperature from a TMP117 on the FPC I2C pins.",
  category: "example",
} as const;

const ADDR = 0x48;
const RESULT = 0x00;
const DEVICE_ID = 0x0f;
let present = false;
let ticks = 0;

on("start", () => {
  // The device id register reads 0x0117 on a TMP117.
  present = (i2c.read16(ADDR, DEVICE_ID) & 0x0fff) === 0x0117;
  log("tmp117", present ? 1 : 0);
});

on("tick", () => {
  ticks++;
  if (!present || ticks % 5 !== 0) return;
  let raw = i2c.read16(ADDR, RESULT);
  if (raw < 0) {
    oled.text(0, "TMP117", -1);
    return;
  }
  if (raw >= 32768) raw -= 65536; // two's complement
  const celsius = raw * 0.0078125;
  emit("temp_c", celsius);
  oled.text(0, "Temp C", celsius, 2);
});
