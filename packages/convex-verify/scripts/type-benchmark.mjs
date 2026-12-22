/**
 * Measures what `links` costs TypeScript on a big schema, next to Convex alone.
 *
 *   node scripts/type-benchmark.mjs           # print the numbers
 *   node scripts/type-benchmark.mjs --check   # also fail when over budget (CI)
 *
 * The budget is on type instantiations, which are the same on every machine.
 * The times are only there to read.
 */
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const packageDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// Inside the package, so `convex` resolves.
const benchmarkDir = path.join(packageDir, "node_modules/.type-benchmark");
const caseIndex = process.argv.find((arg) => arg.startsWith("--case="))?.slice("--case=".length);
const outDir = path.join(benchmarkDir, caseIndex ?? "");

/** Tables, links, and how many instantiations links may add on top of Convex alone. */
const cases = [
	{ tables: 600, links: 600, budget: 2_200_000 },
	{ tables: 1200, links: 600, budget: 2_200_000 },
];

const options = {
	target: ts.ScriptTarget.ES2020,
	module: ts.ModuleKind.ESNext,
	moduleResolution: ts.ModuleResolutionKind.Bundler,
	strict: true,
	skipLibCheck: true,
	noEmit: true,
	types: [],
};

/** N tables with about 25 columns and 3 indexed id columns each. */
const schemaSource = (tables) => {
	const table = (i) => {
		const columns = [
			...Array.from({ length: 10 }, (_, j) => `s${j}: v.string()`),
			...Array.from({ length: 6 }, (_, j) => `os${j}: v.optional(v.string())`),
			...Array.from({ length: 5 }, (_, j) => `n${j}: v.optional(v.number())`),
			...[0, 1, 2].map((k) => `ref${k}: v.optional(v.id("t${(i + k + 1) % tables}"))`),
		];
		const indexes = [0, 1, 2].map((k) => `.index("by_ref${k}", ["ref${k}"])`).join("");
		return `\tt${i}: defineTable({ ${columns.join(", ")} })${indexes},`;
	};
	return `import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
export default defineSchema({
${Array.from({ length: tables }, (_, i) => table(i)).join("\n")}
});
`;
};

const link = (i, tables) =>
	`{ from: "t${(i + 1) % tables}", to: "t${i}", linkColumn: "ref0", copy: { os0: "os1", s0: "os2" }, onDelete: { set: { os1: "gone", os2: undefined } } }`;

/** What any Convex app does: a db typed by the schema, and a write. */
const convexSource = `import type { DataModelFromSchemaDefinition, GenericMutationCtx } from "convex/server";
import schema from "./schema";
export type Ctx = GenericMutationCtx<DataModelFromSchemaDefinition<typeof schema>>;
const values = { ${Array.from({ length: 10 }, (_, j) => `s${j}: "x"`).join(", ")} };
export const convexWrite = (ctx: Ctx) => ctx.db.insert("t0", values);
`;

const linksSource = (tables, links, extra = "") => `${convexSource}
import { verifyConfig } from "../../../src/index";
export const { wrapDb } = verifyConfig(schema, { links: [
${Array.from({ length: links }, (_, i) => link(i, tables)).join(",\n")}
${extra}] });
export const verifiedWrite = (ctx: Ctx) => wrapDb(ctx).db.insert("t0", values);
`;

const check = (file) => {
	const start = performance.now();
	const program = ts.createProgram([file], options);
	const errors = ts.getPreEmitDiagnostics(program);
	const ms = performance.now() - start;
	for (const error of errors.slice(0, 3)) {
		console.error(ts.flattenDiagnosticMessageText(error.messageText, "\n").slice(0, 500));
	}
	return { ms, instantiations: program.getInstantiationCount(), errors: errors.length };
};

/** How long the editor waits for suggestions at the end of `marker`, the last one in the file. */
const complete = (name, source, marker) => {
	const file = path.join(outDir, name);
	let version = 0;
	let text = "";
	const host = {
		getScriptFileNames: () => [file],
		getScriptVersion: (f) => (f === file ? String(version) : "1"),
		getScriptSnapshot: (f) => {
			if (f === file) return ts.ScriptSnapshot.fromString(text);
			const content = ts.sys.readFile(f);
			return content === undefined ? undefined : ts.ScriptSnapshot.fromString(content);
		},
		getCurrentDirectory: () => packageDir,
		getCompilationSettings: () => options,
		getDefaultLibFileName: ts.getDefaultLibFilePath,
		fileExists: (f) => f === file || ts.sys.fileExists(f),
		readFile: ts.sys.readFile,
		directoryExists: ts.sys.directoryExists,
		getDirectories: ts.sys.getDirectories,
	};
	const service = ts.createLanguageService(host);
	let ms = 0;
	let names = [];
	// The second run is what each keystroke costs once the project is open.
	for (let run = 0; run < 2; run++) {
		text = `// ${run}\n${source}`;
		version++;
		const start = performance.now();
		const position = text.lastIndexOf(marker) + marker.length;
		const result = service.getCompletionsAtPosition(file, position, {});
		ms = performance.now() - start;
		names = (result?.entries ?? []).map((entry) => entry.name).sort();
	}
	return { ms, names };
};

/** Runs one case and prints it. Returns what went over budget. */
const runCase = ({ tables, links, budget }) => {
	fs.mkdirSync(outDir, { recursive: true });
	fs.writeFileSync(path.join(outDir, "schema.ts"), schemaSource(tables));
	fs.writeFileSync(path.join(outDir, "convex.ts"), convexSource);
	fs.writeFileSync(path.join(outDir, "links.ts"), linksSource(tables, links));

	const convex = check(path.join(outDir, "convex.ts"));
	const withLinks = check(path.join(outDir, "links.ts"));
	const convexSuggestions = complete(
		"complete-convex.ts",
		`${convexSource}export const read = (ctx: Ctx) => ctx.db.query("t0").withIndex("");`,
		'withIndex("',
	);
	const suggestions = complete(
		"complete-links.ts",
		linksSource(tables, links, `, { from: "t3", to: "t1", linkColumn: "", onDelete: "cascade" }`),
		'linkColumn: "',
	);
	const added = withLinks.instantiations - convex.instantiations;

	const count = (n) => n.toLocaleString("en");
	const seconds = (ms) => `${(ms / 1000).toFixed(1)}s`;
	console.log(`${tables} tables, ${links} links
  Convex alone: ${seconds(convex.ms)}, ${count(convex.instantiations)} instantiations
  with links:   ${seconds(withLinks.ms)}, ${count(added)} more (budget ${count(budget)})
  suggestions:  ${seconds(suggestions.ms)} in links, ${seconds(convexSuggestions.ms)} in Convex's own withIndex`);

	return [
		convex.errors + withLinks.errors > 0 && "the config doesn't typecheck",
		added > budget && "links are over the budget",
		suggestions.names.join() !== "ref0,ref1,ref2" && "wrong suggestions for linkColumn",
	].filter(Boolean);
};

if (caseIndex !== undefined) {
	const failures = runCase(cases[Number(caseIndex)]);
	for (const failure of failures) console.log(`  FAILED: ${failure}`);
	if (failures.length > 0) process.exitCode = 1;
} else {
	// Each case gets its own process, so they run at once and don't share caches.
	const passed = await Promise.all(
		cases.map(
			(_, i) =>
				new Promise((resolve) => {
					execFile(process.execPath, [fileURLToPath(import.meta.url), `--case=${i}`], (error, stdout, stderr) => {
						console.log(stdout + stderr);
						resolve(!error);
					});
				}),
		),
	);
	fs.rmSync(benchmarkDir, { recursive: true, force: true });
	if (process.argv.includes("--check") && passed.includes(false)) process.exitCode = 1;
}
