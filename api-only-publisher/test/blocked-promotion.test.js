"use strict";

// A promotion to Docker Hub that the scan gate blocks: what the run, its summary and
// an issue say about it, so that it is seen without digging through the Scan job's log.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const { findings, report, BlockedPromotionError } = require("../docker/blocked-promotion");

const TOOLCHAIN = "opt/api-only-publisher/toolchain/node_modules/cross-spawn/package.json";

function vulnerability(overrides = {}) {
    return {
        VulnerabilityID: "CVE-2026-137199", PkgName: "cross-spawn", InstalledVersion: "7.0.6",
        FixedVersion: "7.1.0, 6.0.7", Severity: "CRITICAL", Title: "cross-spawn: Command injection on Windows",
        PrimaryURL: "https://avd.aquasec.com/nvd/cve-2026-137199", ...overrides,
    };
}

function trivy(results) {
    return { SchemaVersion: 2, ArtifactName: "ghcr.io/x/api-only-publisher@sha256:0", Results: results };
}

test("no blocking finding when the gate's report has none", () => {
    assert.deepStrictEqual(findings([trivy([{ Target: "debian 13.7", Class: "os-pkgs", Vulnerabilities: null }])]), []);
    assert.deepStrictEqual(findings([trivy(undefined)]), []);
});

test("a fixable critical finding blocks, once, whichever platforms report it", () => {
    const amd64 = trivy([{ Target: TOOLCHAIN, Class: "lang-pkgs", Type: "node-pkg", Vulnerabilities: [vulnerability()] }]);
    const arm64 = trivy([{ Target: TOOLCHAIN, Class: "lang-pkgs", Type: "node-pkg", Vulnerabilities: [vulnerability()] }]);

    assert.deepStrictEqual(findings([amd64, arm64]), [{
        id: "CVE-2026-137199", pkg: "cross-spawn", installed: "7.0.6", fixed: "7.1.0, 6.0.7",
        title: "cross-spawn: Command injection on Windows", url: "https://avd.aquasec.com/nvd/cve-2026-137199",
        target: TOOLCHAIN, toolchain: true,
    }]);
});

test("only a critical finding with a fix blocks, as the gate decides", () => {
    const report = trivy([{ Target: TOOLCHAIN, Vulnerabilities: [
        vulnerability({ Severity: "HIGH" }),
        vulnerability({ VulnerabilityID: "CVE-2026-0001", FixedVersion: "" }),
        vulnerability({ VulnerabilityID: "CVE-2026-0002" }),
    ] }]);

    assert.deepStrictEqual(findings([report]).map((finding) => finding.id), ["CVE-2026-0002"]);
});

test("a finding outside the toolchain is told apart, since the toolchain's script does not fix it", () => {
    const report = trivy([{ Target: "debian 13.7", Class: "os-pkgs", Vulnerabilities: [vulnerability({ PkgName: "libssl3" })] }]);

    assert.strictEqual(findings([report])[0].toolchain, false);
});

test("the report names the version, every finding and the remedy, for the summary and the issue", () => {
    const blocked = findings([trivy([{ Target: TOOLCHAIN, Vulnerabilities: [vulnerability()] }])]);

    const { title, body, annotations } = report({ version: "0.20.1", runUrl: "https://github.com/o/r/actions/runs/1", findings: blocked });

    assert.strictEqual(title, "Publisher 0.20.1 image not promoted: fixable CRITICAL in the toolchain");
    assert.match(body, /\| cross-spawn \| 7\.0\.6 \| \[CVE-2026-137199\]\(https:\/\/avd\.aquasec\.com\/nvd\/cve-2026-137199\) \| 7\.1\.0, 6\.0\.7 \|/);
    assert.match(body, /scripts\/toolchain-update\.sh --audit-fix/);
    assert.match(body, /https:\/\/github\.com\/o\/r\/actions\/runs\/1/);
    assert.deepStrictEqual(annotations, [
        "::error title=Docker Hub promotion blocked::cross-spawn 7.0.6 (CVE-2026-137199, CRITICAL) is fixed in 7.1.0, 6.0.7; "
        + "run api-only-publisher/scripts/toolchain-update.sh --audit-fix",
    ]);
});

test("a finding outside the toolchain is reported with a remedy of its own", () => {
    const blocked = findings([trivy([{ Target: "debian 13.7", Vulnerabilities: [vulnerability({ PkgName: "libssl3" })] }])]);

    const { title, body, annotations } = report({ version: "0.21.0", runUrl: "u", findings: blocked });

    assert.strictEqual(title, "Publisher 0.21.0 image not promoted: fixable CRITICAL in the image");
    assert.doesNotMatch(body, /toolchain-update/);
    assert.match(body, /base image/);
    assert.match(annotations[0], /update what brings it in, or the base image/);
});

test("a report without a blocking finding is refused: there is nothing to tell", () => {
    assert.throws(() => report({ version: "0.20.1", runUrl: "u", findings: [] }), BlockedPromotionError);
});

test("the command line writes the title and the body, and prints the annotations", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aop-blocked-"));
    const scan = path.join(dir, "gate-linux-amd64.json");
    fs.writeFileSync(scan, JSON.stringify(trivy([{ Target: TOOLCHAIN, Vulnerabilities: [vulnerability()] }])));
    const script = path.join(__dirname, "..", "docker", "blocked-promotion.js");

    const out = execFileSync("node", [script, "report", "--version", "0.20.1", "--run-url", "u",
        "--title-out", path.join(dir, "title"), "--body-out", path.join(dir, "body.md"), scan], { encoding: "utf8" });

    assert.match(out, /^::error title=Docker Hub promotion blocked::cross-spawn 7\.0\.6/);
    assert.strictEqual(fs.readFileSync(path.join(dir, "title"), "utf8"), "Publisher 0.20.1 image not promoted: fixable CRITICAL in the toolchain");
    assert.match(fs.readFileSync(path.join(dir, "body.md"), "utf8"), /cross-spawn/);
});

test("the command line says so, and writes nothing, when the scans hold no blocking finding", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aop-blocked-"));
    const scan = path.join(dir, "gate.json");
    fs.writeFileSync(scan, JSON.stringify(trivy([])));
    const script = path.join(__dirname, "..", "docker", "blocked-promotion.js");

    const out = execFileSync("node", [script, "report", "--version", "0.20.1", "--run-url", "u",
        "--title-out", path.join(dir, "title"), "--body-out", path.join(dir, "body.md"), scan], { encoding: "utf8" });

    assert.match(out, /no blocking finding/);
    assert.strictEqual(fs.existsSync(path.join(dir, "title")), false);
});

test("the command line refuses what it does not know", () => {
    const script = path.join(__dirname, "..", "docker", "blocked-promotion.js");
    assert.throws(() => execFileSync("node", [script, "summarize"], { stdio: "pipe" }));
    assert.throws(() => execFileSync("node", [script, "report", "--version", "0.20.1"], { stdio: "pipe" }));
});
