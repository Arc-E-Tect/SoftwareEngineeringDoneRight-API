"use strict";

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const YAML = require("yaml");

const { load } = require("../src/config");
const { generateAsyncApi, isAggregate, AggregateError } = require("../src/aggregate");

function bundle(title, channelKey, operationKey) {
    return `asyncapi: 3.1.0
info:
  title: ${title}
  version: 1.0.0
servers:
  kafka:
    host: kafka:9092
    protocol: kafka
channels:
  ${channelKey}:
    address: ${channelKey}
operations:
  ${operationKey}:
    action: send
    channel:
      $ref: '#/channels/${channelKey}'
`;
}

function library(extraTargets = "", files = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aop-aggregate-"));
    const config = `schemaVersion: 1
sources:
  root: specs
  asyncapi: asyncapi
defaults:
  asyncapi:
    outputName: asyncapi.yaml
build:
  staging: build/staging
targets:
  alpha:
    asyncapi:
      bundle: alpha.yaml
  beta:
    asyncapi:
      bundle: beta.yaml
  portfolio:
    asyncapi:
      aggregate:
        - alpha
        - beta
${extraTargets}`;
    const all = {
        "apionly.yaml": config,
        "specs/asyncapi/alpha.yaml": bundle("Alpha", "alphaEvents", "publishAlpha"),
        "specs/asyncapi/beta.yaml": bundle("Beta", "betaEvents", "publishBeta"),
        ...files,
    };
    for (const [rel, content] of Object.entries(all)) {
        const file = path.join(dir, rel);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, content);
    }
    const loaded = load(path.join(dir, "apionly.yaml"));
    // Stage, as the pipeline does before generating.
    fs.cpSync(loaded.sourceRoot(), loaded.stagingRoot("asyncapi"), { recursive: true });
    return loaded;
}

test("recognises which targets are aggregates", () => {
    const config = library();
    assert.strictEqual(isAggregate(config, "portfolio", "asyncapi"), true);
    assert.strictEqual(isAggregate(config, "alpha", "asyncapi"), false);
});

test("merges every member's channels and operations into one document", () => {
    const config = library();

    const out = generateAsyncApi(config, "portfolio");
    const merged = YAML.parse(fs.readFileSync(out, "utf8"));

    assert.deepStrictEqual(Object.keys(merged.channels).sort(), ["alpha.alphaEvents", "beta.betaEvents"]);
    assert.deepStrictEqual(Object.keys(merged.operations).sort(), ["alpha.publishAlpha", "beta.publishBeta"]);
});

test("every channel and operation key is namespaced by its member, so the portfolio says where each comes from", () => {
    const config = library();

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    assert.strictEqual(merged.channels["alpha.alphaEvents"].address, "alphaEvents");
    assert.strictEqual(merged.operations["beta.publishBeta"].action, "send");
});

test("a member's references to its own channels and operations follow their namespaced keys", () => {
    const config = library("", {
        "specs/asyncapi/alpha.yaml": `asyncapi: 3.1.0
info:
  title: Alpha
  version: 1.0.0
servers:
  kafka:
    host: kafka:9092
    protocol: kafka
channels:
  auditV1:
    address: alpha.audit.v1
    servers:
      - $ref: '#/servers/kafka'
    messages:
      thingDone:
        $ref: './messages/ThingDone.yaml'
operations:
  publishThingDone:
    action: send
    channel:
      $ref: '#/channels/auditV1'
    messages:
      - $ref: '#/channels/auditV1/messages/thingDone'
`,
    });

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    const operation = merged.operations["alpha.publishThingDone"];
    assert.strictEqual(operation.channel.$ref, "#/channels/alpha.auditV1");
    assert.deepStrictEqual(operation.messages, [{ $ref: "#/channels/alpha.auditV1/messages/thingDone" }]);
    // What is not a member's channel or operation keeps its reference: a shared server, a file.
    assert.deepStrictEqual(merged.channels["alpha.auditV1"].servers, [{ $ref: "#/servers/kafka" }]);
    assert.strictEqual(merged.channels["alpha.auditV1"].messages.thingDone.$ref, "./messages/ThingDone.yaml");
});

test("a key that only starts like another is not rewritten with it", () => {
    const config = library("", {
        "specs/asyncapi/alpha.yaml": `asyncapi: 3.1.0
info:
  title: Alpha
  version: 1.0.0
channels:
  audit:
    address: alpha.audit
  auditV1:
    address: alpha.audit.v1
operations:
  publishAudit:
    action: send
    channel:
      $ref: '#/channels/auditV1'
`,
    });

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    assert.strictEqual(merged.operations["alpha.publishAudit"].channel.$ref, "#/channels/alpha.auditV1");
});

test("the aggregate carries its own identity, not a member's", () => {
    const config = library();

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    assert.notStrictEqual(merged.info.title, "Alpha");
    assert.match(merged.info.title, /portfolio/);
    assert.match(merged.info.description, /alpha, beta/);
});

test("an explicit info block overrides the generated one", () => {
    const config = library();
    config.targets.portfolio.asyncapi.info = { title: "Everything", version: "9.9.9" };

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    assert.strictEqual(merged.info.title, "Everything");
});

test("the generated file says plainly that it is generated", () => {
    // It lands in the staging tree, which is disposable -- but somebody will open
    // it while debugging a bundle, and should not try to edit it.
    const config = library();

    const text = fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8");

    assert.match(text, /GENERATED by api-only-publisher/);
    assert.match(text, /Do not edit/);
});

test("two members with the same channel and operation keys both appear, each under its own namespace", () => {
    // A key is local to its member's document: two services naming their audit
    // channel auditV1, at different addresses, do not conflict.
    const config = library("", { "specs/asyncapi/beta.yaml": bundle("Beta", "alphaEvents", "publishAlpha") });

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    assert.deepStrictEqual(Object.keys(merged.channels).sort(), ["alpha.alphaEvents", "beta.alphaEvents"]);
    assert.strictEqual(merged.operations["beta.publishAlpha"].channel.$ref, "#/channels/beta.alphaEvents");
});

test("members may share a server, because publishing to one broker is normal", () => {
    // Both members declare the same kafka server. Rejecting that would make an
    // aggregate impossible for any landscape with a shared broker, which is most.
    const config = library();

    const merged = YAML.parse(fs.readFileSync(generateAsyncApi(config, "portfolio"), "utf8"));

    assert.deepStrictEqual(Object.keys(merged.servers), ["kafka"]);
});

test("but members disagreeing about a shared server is an error", () => {
    const config = library("", {
        "specs/asyncapi/beta.yaml": bundle("Beta", "betaEvents", "publishBeta")
            .replace("host: kafka:9092", "host: other-kafka:9092"),
    });

    assert.throws(() => generateAsyncApi(config, "portfolio"),
        (error) => error instanceof AggregateError
            && /disagrees about servers\.kafka/.test(error.message)
            && /may share a server, but not define it differently/.test(error.message));
});

test("an aggregate with no members is refused", () => {
    const config = library();
    config.targets.portfolio.asyncapi.aggregate = [];

    assert.throws(() => generateAsyncApi(config, "portfolio"),
        (error) => error instanceof AggregateError && /must list at least one target/.test(error.message));
});

test("a member that publishes no events is refused by name", () => {
    const config = library();
    config.targets.portfolio.asyncapi.aggregate = ["alpha", "ghost"];

    assert.throws(() => generateAsyncApi(config, "portfolio"),
        (error) => error instanceof AggregateError && /'ghost' declares no asyncapi bundle/.test(error.message));
});

test("a member whose bundle has not been staged is refused with its path", () => {
    const config = library();
    fs.rmSync(path.join(config.stagingDir("asyncapi"), "beta.yaml"));

    assert.throws(() => generateAsyncApi(config, "portfolio"),
        (error) => error instanceof AggregateError && /bundle root not found/.test(error.message));
});
