// What drifts silently: BlueZ's Alias getter falls back to Name and then to the address with dashes, so an
// unnamed discovery reads "00-11-22-33-44-05"; the page must show "Unnamed device" and hide it by default.
import { describe, expect, test } from "bun:test";

import { deviceName } from "../../../../src/bluez/decode/alias";

describe("deviceName", () => {
    test("the dashed-address fallback is no name", () => {
        expect(deviceName({ Alias: "00-11-22-33-44-05", Address: "00:11:22:33:44:05" })).toBeNull();
    });

    test("an alias that merely looks like another address is a name", () => {
        expect(deviceName({ Alias: "00-11-22-33-44-99", Address: "00:11:22:33:44:05" })).toBe("00-11-22-33-44-99");
    });
});
