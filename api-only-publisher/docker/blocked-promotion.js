#!/usr/bin/env node
"use strict";

// What a blocked promotion to Docker Hub says about itself. README.adoc#docker-scanning.
//
// The image workflow's scan gate blocks the promotion on a CRITICAL finding that has
// a fix. By then the npm package is released, so the release looks done while its
// image never reaches Docker Hub; the reason has to be seen, not dug out of a log.
// This turns the gate's Trivy reports into what the run says about it: the summary,
// an error annotation per finding, and the title and body of the issue it opens.
//
//   blocked-promotion.js report --version <v> --run-url <url>
//                               --title-out <file> --body-out <file> <gate report.json>...
//
// It prints the annotations; it writes the title and the body only when something
// blocks, and says so when nothing does.

const fs = require("node:fs");

class BlockedPromotionError extends Error {}

/** Where the image keeps the toolchain, whose lockfile toolchain-update.sh changes. */
const TOOLCHAIN = /(^|\/)opt\/api-only-publisher\/toolchain\//;
const TOOLCHAIN_REMEDY = "api-only-publisher/scripts/toolchain-update.sh --audit-fix";

/**
 * Every finding that blocks the promotion: CRITICAL, with a fix, as the gate decides.
 * Each once, however many platforms report it.
 */
function findings(reports) {
    const seen = new Map();
    for (const report of reports) {
        for (const result of report.Results || []) {
            for (const vulnerability of result.Vulnerabilities || []) {
                if (vulnerability.Severity !== "CRITICAL" || !vulnerability.FixedVersion) continue;
                const key = [vulnerability.VulnerabilityID, vulnerability.PkgName, vulnerability.InstalledVersion, result.Target].join("|");
                if (seen.has(key)) continue;
                seen.set(key, {
                    id: vulnerability.VulnerabilityID, pkg: vulnerability.PkgName,
                    installed: vulnerability.InstalledVersion, fixed: vulnerability.FixedVersion,
                    title: vulnerability.Title, url: vulnerability.PrimaryURL,
                    target: result.Target, toolchain: TOOLCHAIN.test(result.Target),
                });
            }
        }
    }
    return [...seen.values()];
}

function remedy(finding) {
    return finding.toolchain
        ? `run ${TOOLCHAIN_REMEDY}`
        : "update what brings it in, or the base image";
}

/** The issue's title and body, and the run's annotations, for these blocking findings. */
function report({ version, runUrl, findings: blocked }) {
    if (blocked.length === 0) throw new BlockedPromotionError("nothing blocks the promotion");
    const inToolchain = blocked.every((finding) => finding.toolchain);
    const title = `Publisher ${version} image not promoted: fixable CRITICAL in the ${inToolchain ? "toolchain" : "image"}`;
    const rows = blocked.map((finding) =>
        `| ${finding.pkg} | ${finding.installed} | [${finding.id}](${finding.url}) | ${finding.fixed} | \`${finding.target}\` |`);
    const remedies = [];
    if (blocked.some((finding) => finding.toolchain)) {
        remedies.push(`- In the image's toolchain: run \`${TOOLCHAIN_REMEDY}\` from a clean checkout of \`main\`; `
            + "it updates the toolchain's lockfile, tests, builds and smoke-tests the image, and opens a pull request whose release promotes a new image.");
    }
    if (blocked.some((finding) => !finding.toolchain)) {
        remedies.push("- Elsewhere in the image: update the package that brings it in, or the base image in `api-only-publisher/Dockerfile`; "
            + "or, when the finding does not apply, accept it in `api-only-publisher/.trivyignore.yaml` with its reason and expiry.");
    }
    const body = [
        `The npm package ${version} is released, but its image was not promoted to Docker Hub: the scan gate found a CRITICAL vulnerability that has a fix.`,
        "",
        "| Package | Installed | Advisory | Fixed in | Where |",
        "|---|---|---|---|---|",
        ...rows,
        "",
        "## Remedy",
        "",
        ...remedies,
        "",
        `The run: ${runUrl}`,
        "",
        "This issue is closed once a later image is promoted to Docker Hub.",
    ].join("\n");
    const annotations = blocked.map((finding) =>
        `::error title=Docker Hub promotion blocked::${finding.pkg} ${finding.installed} (${finding.id}, CRITICAL) is fixed in ${finding.fixed}; ${remedy(finding)}`);
    return { title, body, annotations };
}

function option(args, name) {
    const index = args.indexOf(name);
    if (index === -1 || index + 1 >= args.length) throw new BlockedPromotionError(`${name} is required`);
    return args.splice(index, 2)[1];
}

function main(argv) {
    const [command, ...args] = argv;
    if (command !== "report") throw new BlockedPromotionError(`unknown command '${command}'; use: report`);
    const version = option(args, "--version");
    const runUrl = option(args, "--run-url");
    const titleOut = option(args, "--title-out");
    const bodyOut = option(args, "--body-out");
    const blocked = findings(args.map((file) => JSON.parse(fs.readFileSync(file, "utf8"))));
    if (blocked.length === 0) {
        console.log("The gate's reports hold no blocking finding.");
        return;
    }
    const { title, body, annotations } = report({ version, runUrl, findings: blocked });
    fs.writeFileSync(titleOut, title);
    fs.writeFileSync(bodyOut, body);
    console.log(annotations.join("\n"));
}

if (require.main === module) {
    try {
        main(process.argv.slice(2));
    } catch (error) {
        console.error(`blocked-promotion: ${error.message}`);
        process.exit(1);
    }
}

module.exports = { findings, report, BlockedPromotionError };
