/** Explicitly installed, trusted profile extensions running in Electron main. */
var __rewriteRelativeImportExtension$2 = function(path, preserveJsx) {
	if (typeof path === "string" && /^\.\.?\//.test(path)) return path.replace(/\.(tsx)$|((?:\.d)?)((?:\.[^./]+?)?)\.([cm]?)ts$/i, function(m, tsx, d, ext, cm) {
		return tsx ? preserveJsx ? ".jsx" : ".js" : d && (!ext || !cm) ? m : d + ext + "." + cm.toLowerCase() + "js";
	});
	return path;
};
async function fingerprint(profile, name, entry) {
	const directory = await realpath(join(profile, "node_modules", name));
	const text = await readFile$1(join(directory, "package.json"), "utf8");
	const pkg = JSON.parse(text);
	const hash = createHash("sha256").update(entry).update(text);
	const visit = async (path) => {
		for (const item of (await readdir(path, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
			if (item.name === "node_modules" || item.name === ".git") continue;
			const child = join(path, item.name);
			if (item.isSymbolicLink()) throw new Error("extension package contains a symbolic link");
			if (item.isDirectory()) await visit(child);
			else if (item.isFile()) {
				const content = await readFile$1(child);
				hash.update(JSON.stringify([relative(directory, child), content.length])).update(content);
			}
		}
	};
	await visit(directory);
	return {
		fingerprint: hash.digest("hex"),
		...record$6(pkg) && typeof pkg.version === "string" ? { version: pkg.version } : {}
	};
}
function record$6(value) {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
function inside(root, path) {
	const child = relative(root, path);
	return child !== "" && !isAbsolute(child) && child !== ".." && !child.startsWith("../") && !child.startsWith("..\\");
}
/**
* Discover opt-in entries from direct installed profile dependencies; reject escaping paths, including symlinks.
* Invalid dependencies are reported individually and do not suppress other entries.
* @param profile - desktop profile directory.
* @param report - diagnostic sink receiving the failing package name and error.
* @returns validated main entry paths; an absent profile manifest yields no entries.
*/
async function discoverDesktopMainExtensions(profile, report) {
	let manifest;
	try {
		manifest = JSON.parse(await readFile$1(join(profile, "package.json"), "utf8"));
	} catch (error) {
		if (!record$6(error) || error.code !== "ENOENT") report("profile", error);
		return [];
	}
	if (!record$6(manifest) || !record$6(manifest.dependencies)) return [];
	const entries = [];
	for (const name of Object.keys(manifest.dependencies)) try {
		if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) throw new Error("invalid dependency name");
		const directory = await realpath(join(profile, "node_modules", name));
		const pkg = JSON.parse(await readFile$1(join(directory, "package.json"), "utf8"));
		if (!record$6(pkg) || !record$6(pkg.dsh) || !record$6(pkg.dsh.desktop) || pkg.dsh.desktop.main === void 0) continue;
		const main = pkg.dsh.desktop.main;
		if (typeof main !== "string" || !main.startsWith("./") || !inside(directory, resolve(directory, main))) throw new Error("dsh.desktop.main must be a relative entry inside its package");
		const entry = await realpath(resolve(directory, main));
		if (!inside(directory, entry)) throw new Error("dsh.desktop.main resolves outside its package");
		entries.push({
			name,
			entry
		});
	} catch (error) {
		report(name, error);
	}
	return entries;
}
/**
* Start trusted extensions independently and register synchronous cleanup on will-quit.
* @param profile - desktop profile containing installed dependencies.
* @param api - Electron capabilities and shared Harness home.
* @returns idempotent disposer that also removes the quit listener.
*/
async function startDesktopMainExtensions(profile, api) {
	const report = (name, error) => {
		console.error(`desktop main extension ${name}:`, error);
	};
	const disposers = [];
	const running = /* @__PURE__ */ new Map();
	let stopped = false;
	const dispose = () => {
		stopped = true;
		api.app.off("will-quit", dispose);
		for (const extension of disposers.splice(0).reverse()) try {
			extension.dispose();
		} catch (error) {
			report(extension.name, error);
		}
	};
	api.app.on("will-quit", dispose);
	const entries = await discoverDesktopMainExtensions(profile, report);
	for (const { name, entry } of entries) {
		if (stopped) break;
		let installed;
		try {
			installed = await fingerprint(profile, name, entry);
		} catch (error) {
			report(name, error);
			continue;
		}
		try {
			const extension = await import(__rewriteRelativeImportExtension$2(pathToFileURL(entry).href));
			if (stopped) break;
			if (!record$6(extension) || typeof extension.start !== "function") throw new Error("entry must export start(api)");
			const result = await extension.start(api);
			if (typeof result === "function") disposers.push({
				name,
				dispose: () => {
					result();
				}
			});
			else if (record$6(result) && typeof result.dispose === "function") {
				const dispose = result.dispose.bind(result);
				disposers.push({
					name,
					dispose: () => {
						dispose();
					}
				});
			}
			if (stopped) dispose();
			running.set(name, {
				fingerprint: installed.fingerprint,
				status: {
					state: "loaded",
					...installed.version === void 0 ? {} : { version: installed.version },
					loadedAt: (/* @__PURE__ */ new Date()).toISOString()
				}
			});
		} catch (error) {
			report(name, error);
			running.set(name, {
				fingerprint: installed.fingerprint,
				status: {
					state: "failed",
					code: "EXTENSION_START_FAILED",
					...installed.version === void 0 ? {} : { version: installed.version }
				}
			});
		}
	}
	return Object.assign(dispose, { status: async (name) => {
		if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/u.test(name)) return {
			state: "failed",
			code: "EXTENSION_ENTRY_INVALID"
		};
		const errors = /* @__PURE__ */ new Set();
		const current = (await discoverDesktopMainExtensions(profile, (failed) => {
			errors.add(failed);
		})).find((item) => item.name === name);
		if (errors.has(name) || errors.has("profile")) return {
			state: "failed",
			code: "EXTENSION_ENTRY_INVALID"
		};
		const loaded = running.get(name);
		if (current === void 0) return loaded === void 0 ? {
			state: "not-installed",
			code: "EXTENSION_NOT_INSTALLED"
		} : {
			state: "pending-restart",
			code: "EXTENSION_RESTART_REQUIRED"
		};
		try {
			const installed = await fingerprint(profile, name, current.entry);
			if (loaded?.fingerprint === installed.fingerprint) return loaded.status;
			return {
				state: "pending-restart",
				code: "EXTENSION_RESTART_REQUIRED",
				...installed.version === void 0 ? {} : { version: installed.version }
			};
		} catch (error) {
			report(name, error);
			return {
				state: "failed",
				code: "EXTENSION_ENTRY_INVALID"
			};
		}
	} });
}
