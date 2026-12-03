"use strict";

// What the Publisher built: each service keeps its own keys, and the portfolio
// holds both services' alike-named channel and operation, each under its service.
// `npm test` builds first, so this reads what that build wrote.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const path = require("node:path");
const YAML = require("yaml");

const DIST = path.join(__dirname, "..", "build", "api-only", "dist");
const built = (target) => YAML.parse(fs.readFileSync(path.join(DIST, target, "asyncapi.yaml"), "utf8"));

test("each service's own document keeps the keys its author chose", () => {
    for (const service of ["orders", "shipping"]) {
        const document = built(service);
        assert.deepStrictEqual(Object.keys(document.channels), ["statusChangedV1"], service);
        assert.deepStrictEqual(Object.keys(document.operations), ["publishStatusChanged"], service);
    }
});

test("the portfolio holds both services' channels, each under its service", () => {
    const { channels } = built("portfolio");
    assert.deepStrictEqual(Object.keys(channels).sort(), ["orders.statusChangedV1", "shipping.statusChangedV1"]);
    assert.strictEqual(channels["orders.statusChangedV1"].address, "orders.status-changed.v1");
    assert.strictEqual(channels["shipping.statusChangedV1"].address, "shipping.status-changed.v1");
});

test("the portfolio holds both services' operations, each pointing at its own service's channel", () => {
    const { operations } = built("portfolio");
    assert.deepStrictEqual(Object.keys(operations).sort(), ["orders.publishStatusChanged", "shipping.publishStatusChanged"]);
    for (const service of ["orders", "shipping"]) {
        const operation = operations[`${service}.publishStatusChanged`];
        assert.deepStrictEqual(operation.channel, { $ref: `#/channels/${service}.statusChangedV1` });
        assert.deepStrictEqual(operation.messages.map((message) => message.$ref).filter(Boolean),
            [`#/channels/${service}.statusChangedV1/messages/statusChanged`]);
    }
});
