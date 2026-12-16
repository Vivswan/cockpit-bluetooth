#!/usr/bin/env node
// @ts-check
/// <reference types="node" />

import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

import { sassPlugin } from "esbuild-sass-plugin";

import { cockpitPoEsbuildPlugin } from "./pkg/lib/cockpit-po-plugin.js";
import { cockpitRsyncEsbuildPlugin } from "./pkg/lib/cockpit-rsync-plugin.js";
import { cleanPlugin } from "./pkg/lib/esbuild-cleanup-plugin.js";
import { cockpitCompressPlugin } from "./pkg/lib/esbuild-compress-plugin.js";

const srcdir = import.meta.dirname;
const production = process.env.NODE_ENV === "production";
// List of directories to use when using import statements
const nodePaths = [`${srcdir}/pkg/lib`];
const packageJson = JSON.parse(fs.readFileSync(`${srcdir}/package.json`, "utf8"));

const { values: args } = parseArgs({
    options: {
        outdir: { type: "string", short: "o", default: "." },
        rsync: { type: "string", short: "r" },
        watch: { type: "boolean", short: "w", default: process.env.ESBUILD_WATCH === "true" },
    },
});
const outdir = path.join(args.outdir, "dist");

if (args.rsync) {
    process.env.RSYNC = args.rsync;
}

/**
 * The esbuild under node_modules, or the distro's: a distro build has no devDependencies and keeps esbuild on
 * NODE_PATH, which only CommonJS resolution searches.
 *
 * @returns {Promise<typeof import("esbuild")>}
 */
async function importEsbuild() {
    try {
        return (await import("esbuild")).default;
    } catch (error) {
        if (!(error instanceof Error) || !("code" in error) || error.code !== "ERR_MODULE_NOT_FOUND") {
            throw error;
        }

        const require = createRequire(import.meta.url);
        return (await import(require.resolve("esbuild"))).default;
    }
}

/** @returns {import("esbuild").Plugin} */
function notifyEndPlugin() {
    return {
        name: "notify-end",
        setup(build) {
            let startTime = new Date();

            build.onStart(() => {
                startTime = new Date();
            });

            build.onEnd((result) => {
                const endTime = new Date();
                const timeStamp = endTime.toTimeString().split(" ")[0];
                const outcome = result.errors.length === 0 ? "finished" : "failed";
                console.log(`${timeStamp}: Build ${outcome} in ${endTime.getTime() - startTime.getTime()} ms`);
            });
        },
    };
}

/**
 * The npm packages the bundle pulled in, with their installed versions, for the package's bundled() provides.
 *
 * @param {import("esbuild").Metafile} metafile
 * @returns {string[]} lines of "name version", sorted by name
 */
function bundledPackages(metafile) {
    const names = new Set();
    for (const inputPath of Object.keys(metafile.inputs)) {
        const rel = path.relative(srcdir, inputPath);
        // Match paths like node_modules/package-name/ or node_modules/@scope/package-name/
        const match = rel.match(/^node_modules\/(@[^/]+\/[^/]+|[^/]+)\//);
        if (match?.[1]) {
            names.add(match[1]);
        }
    }

    return [...names].sort().map((name) => {
        const manifest = JSON.parse(fs.readFileSync(`${srcdir}/node_modules/${name}/package.json`, "utf8"));
        return `${name} ${manifest.version}`;
    });
}

const esbuild = await importEsbuild();
const context = await esbuild.context({
    ...(production ? {} : { sourcemap: "linked" }),
    bundle: true,
    // index.html and manifest.json are read by Cockpit, not the bundle: the copy loader puts them beside it
    entryPoints: [`${srcdir}/src/index.tsx`, `${srcdir}/src/index.html`, `${srcdir}/src/manifest.json`],
    // Allow external font files which live in ../../static/fonts
    external: ["*.woff", "*.woff2", "*.jpg", "*.svg", "../../assets*"],
    // Move all legal comments to a .LEGAL.txt file
    legalComments: "external",
    loader: { ".js": "jsx", ".py": "text", ".html": "copy", ".json": "copy" },
    minify: production,
    nodePaths,
    outdir,
    metafile: true,
    target: ["es2020"],
    plugins: [
        cleanPlugin(),
        sassPlugin({
            loadPaths: [...nodePaths, `${srcdir}/node_modules`],
            filter: /\.scss/,
            quietDeps: true,
        }),

        cockpitPoEsbuildPlugin({ podir: `${srcdir}/po` }),
        ...(production ? [cockpitCompressPlugin()] : []),
        cockpitRsyncEsbuildPlugin({ dest: packageJson.name, source: `${outdir}/` }),
        notifyEndPlugin(),
    ],
});

/** One build; esbuild has already printed the errors of a failed one, so they come back as null. */
async function rebuild() {
    try {
        return await context.rebuild();
    } catch (_error) {
        return null;
    }
}

const result = await rebuild();
if (result === null && !args.watch) {
    process.exit(1);
}

// skip metafile and runtime module calculation in watch mode
if (result !== null && !args.watch) {
    fs.writeFileSync(`${args.outdir}/metafile.json`, JSON.stringify(result.metafile));
    fs.writeFileSync(`${args.outdir}/runtime-npm-modules.txt`, `${bundledPackages(result.metafile).join("\n")}\n`);
}

if (args.watch) {
    // rename covers a created file and an editor's atomic replace; hidden files are editor noise
    fs.watch(`${srcdir}/src`, { recursive: true }, async (_event, fname) => {
        if (fname === null || path.basename(fname).startsWith(".")) {
            return;
        }

        console.log("change detected:", fname);
        await context.cancel();
        await rebuild();
    });

    // wait forever until Control-C
    await new Promise(() => {});
}

context.dispose();
