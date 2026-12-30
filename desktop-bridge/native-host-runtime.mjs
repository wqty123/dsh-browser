import { app as electronApp, ipcMain as electronIpcMain, session as electronSession, View as ElectronView, WebContentsView as ElectronWebContentsView } from "electron";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, readFile as readFile$1, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as setTimeout$1 } from "node:timers/promises";
import { promisify } from "node:util";

let app = electronApp;
let ipcMain = electronIpcMain;
let session = electronSession;
let View = ElectronView;
let WebContentsView = ElectronWebContentsView;

const DESKTOP_IPC = {
	nativeViewState: "dsh-browser:native-view-state",
	nativeChildEvent: "dsh-browser:native-child-event",
	browserOpenRequested: "dsh-browser:browser-open-requested"
};

class HarnessError extends Error {
	constructor(message, code, options) {
		super(message, options);
		this.code = code;
		this.name = new.target.name;
	}
}

async function writeFileAtomic(file, raw, options = {}) {
	await mkdir(dirname(file), { recursive: true, mode: options.dirMode });
	const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
	try {
		await writeFile(temporary, raw, { mode: options.mode, flag: "wx" });
		try {
			await rename(temporary, file);
		} catch (error) {
			if (process.platform !== "win32" || error?.code !== "EPERM") throw error;
			await rm(file, { force: true });
			await rename(temporary, file);
		}
	} finally {
		await rm(temporary, { force: true }).catch(() => {});
	}
}

const sameSites = new Set(["unspecified", "no_restriction", "lax", "strict"]);
function validCookieRecord(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	if (typeof value.name !== "string" || typeof value.value !== "string" || typeof value.domain !== "string" || value.domain.length === 0) return false;
	if (typeof value.path !== "string" || !value.path.startsWith("/")) return false;
	if (typeof value.secure !== "boolean" || typeof value.httpOnly !== "boolean" || typeof value.hostOnly !== "boolean") return false;
	if (!sameSites.has(value.sameSite) || value.session !== true || value.expirationDate !== void 0) return false;
	return Object.keys(value).every((key) => ["name", "value", "domain", "path", "secure", "httpOnly", "hostOnly", "sameSite", "session"].includes(key));
}
const cookieRecord = { safeParse(value) {
	return validCookieRecord(value) ? { success: true, data: value } : { success: false };
} };
const sidecar = { parse(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value) || value.version !== 1 || !Array.isArray(value.cookies)) throw new Error("invalid Sidebar cookie checkpoint");
	return value;
} };
const stores = /* @__PURE__ */ new WeakMap();
function details(cookie) {
	const domain = cookie.domain.replace(/^\./, "");
	const host = domain.includes(":") && !domain.startsWith("[") ? `[${domain}]` : domain;
	const url = new URL(`${cookie.secure ? "https:" : "http:"}//${host}/`);
	if (url.username || url.password || url.port || url.hostname.toLowerCase() !== host.toLowerCase()) throw new HarnessError("Unsupported Sidebar cookie scope", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
	url.pathname = cookie.path;
	return {
		url: url.href,
		name: cookie.name,
		value: cookie.value,
		path: cookie.path,
		secure: cookie.secure,
		httpOnly: cookie.httpOnly,
		sameSite: cookie.sameSite,
		...cookie.hostOnly ? {} : { domain: cookie.domain }
	};
}
function key(cookie) {
	return JSON.stringify([
		cookie.hostOnly === true,
		cookie.domain?.replace(/^\./, "").toLowerCase(),
		cookie.path,
		cookie.name
	]);
}
/** Partition-local session-cookie checkpoints; Chromium retains expiring cookies. */
var SidebarSessionCookies = class SidebarSessionCookies {
	browserSession;
	static forSession(browserSession, home) {
		const existing = stores.get(browserSession.cookies);
		if (existing !== void 0) {
			if (existing.file !== join(home, "dsh-builtin-browser-host", "desktop-session-cookies.json")) throw existing.failure();
			return existing;
		}
		const store = new SidebarSessionCookies(browserSession, home);
		stores.set(browserSession.cookies, store);
		return store;
	}
	writes = Promise.resolve();
	flushing;
	dirty = false;
	file;
	ready = false;
	disposed = false;
	permissions;
	permissionsRetryAt = 0;
	lastSnapshot;
	restoration;
	backupPending = false;
	changed = () => {
		if (this.ready && !this.disposed) this.flush().catch(() => {
			this.warn();
		});
	};
	constructor(browserSession, home) {
		this.browserSession = browserSession;
		this.file = join(home, "dsh-builtin-browser-host", "desktop-session-cookies.json");
	}
	async protect() {
		await mkdir(dirname(this.file), {
			recursive: true,
			mode: 448
		});
		if (process.platform !== "win32") {
			await chmod(dirname(this.file), 448);
			return;
		}
		const systemRoot = process.env.SystemRoot;
		if (typeof systemRoot !== "string" || systemRoot.length === 0) throw new HarnessError("Windows SystemRoot is unavailable", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
		const userName = process.env.USERNAME;
		if (typeof userName !== "string" || userName.length === 0) throw new HarnessError("Windows USERNAME is unavailable", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
		const userDomain = process.env.USERDOMAIN;
		const principal = typeof userDomain === "string" && userDomain.length > 0 ? `${userDomain}\\${userName}` : userName;
		const icacls = join(systemRoot, "System32", "icacls.exe");
		const runIcacls = promisify(execFile);
		await runIcacls(icacls, [
			dirname(this.file),
			"/inheritance:r",
			"/grant:r",
			`${principal}:(OI)(CI)F`
		], {
			windowsHide: true,
			timeout: 1e4
		});
		let fileExists = false;
		try {
			await access(this.file);
			fileExists = true;
		} catch (error) {
			if (error?.code !== "ENOENT") throw error;
		}
		if (fileExists) await runIcacls(icacls, [
			this.file,
			"/inheritance:r",
			"/grant:r",
			`${principal}:F`
		], {
			windowsHide: true,
			timeout: 1e4
		});
	}
	protection() {
		if (this.permissions !== void 0) return this.permissions;
		if (Date.now() < this.permissionsRetryAt) return Promise.reject(this.failure());
		this.permissions = this.protect().catch((error) => {
			this.permissions = void 0;
			this.permissionsRetryAt = Date.now() + 6e4;
			throw error;
		});
		return this.permissions;
	}
	/** Listen before reading; gate checkpoints until individually valid entries are restored. */
	restore() {
		this.restoration ??= this.initialize();
		return this.restoration;
	}
	async savedCookies() {
		let raw;
		for (let attempt = 0; attempt < 3; attempt++) try {
			raw = await readFile$1(this.file, "utf8");
			break;
		} catch (error) {
			if (error.code === "ENOENT") return [];
			if (attempt < 2) await setTimeout$1(25 * (attempt + 1));
			else {
				this.warn();
				this.backupPending = true;
				await this.preserveCheckpoint().catch(() => {
					this.warn();
				});
				return [];
			}
		}
		try {
			return sidecar.parse(JSON.parse(raw ?? "")).cookies;
		} catch (_corruptCheckpoint) {
			this.warn();
			return [];
		}
	}
	async preserveCheckpoint() {
		if (!this.backupPending) return;
		try {
			await rename(this.file, this.file + ".bak");
		} catch (error) {
			if (error.code !== "ENOENT") throw error;
		}
		this.backupPending = false;
	}
	async initialize() {
		this.browserSession.cookies.on("changed", this.changed);
		let saved = await this.savedCookies();
		let existing;
		try {
			existing = new Set((await this.browserSession.cookies.get({ session: false })).map(key));
		} catch (_unavailableCookies) {
			this.warn();
			this.backupPending = true;
			await this.preserveCheckpoint().catch(() => {
				this.warn();
			});
			existing = /* @__PURE__ */ new Set();
			saved = [];
		}
		for (const entry of saved) {
			const parsed = cookieRecord.safeParse(entry);
			if (!parsed.success) {
				this.warn();
				continue;
			}
			if (existing.has(key(parsed.data))) continue;
			try {
				await this.browserSession.cookies.set(details(parsed.data));
			} catch (_unsupportedCookie) {
				this.warn();
			}
		}
		this.ready = true;
		void this.flush().catch(() => {
			this.warn();
		});
	}
	async writeSnapshot() {
		await this.protection();
		await this.preserveCheckpoint();
		const cookies = [];
		for (const value of await this.browserSession.cookies.get({ session: true })) {
			const parsed = cookieRecord.safeParse(value);
			if (!parsed.success) {
				this.warn();
				continue;
			}
			try {
				details(parsed.data);
				cookies.push(parsed.data);
			} catch (_unsupportedScope) {
				this.warn();
			}
		}
		const raw = JSON.stringify({
			version: 1,
			cookies
		});
		if (raw === this.lastSnapshot) return;
		await writeFileAtomic(this.file, raw, {
			mode: 384,
			dirMode: 448
		});
		this.lastSnapshot = raw;
	}
	/** Await after host cookie mutations/logout, including deletion and replacement. */
	flush() {
		if (!this.ready || this.disposed) return this.writes;
		this.dirty = true;
		if (this.flushing !== void 0) return this.flushing;
		const run = this.writes.catch(() => void 0).then(async () => {
			while (this.dirty && !this.disposed) {
				this.dirty = false;
				await this.writeSnapshot();
			}
		}).catch(() => {
			this.dirty = false;
			throw this.failure();
		}).finally(() => {
			if (this.flushing === run) this.flushing = void 0;
		});
		this.flushing = run;
		this.writes = run;
		return run;
	}
	/** Drain changes, checkpoint, flush Chromium, then detach the listener. */
	async shutdown() {
		try {
			await this.restoration;
			await this.flush();
		} finally {
			try {
				await this.browserSession.cookies.flushStore();
				let pending = this.writes;
				await pending;
				while (pending !== this.writes) {
					pending = this.writes;
					await pending;
				}
			} finally {
				this.disposed = true;
				this.browserSession.cookies.removeListener("changed", this.changed);
				stores.delete(this.browserSession.cookies);
			}
		}
	}
	warn() {
		console.error("Sidebar session-cookie checkpoint unavailable or unsupported; cookie values omitted");
	}
	failure() {
		return new HarnessError("Sidebar session cookie storage is unavailable", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
	}
};

/** Main-process ownership and fixed isolation policy for Sidebar webview guests. */
/** Owns storage partitions independently from individual tab guests. */
var DesktopBrowserGuests = class {
	hostUrl;
	dshHome;
	partitions = /* @__PURE__ */ new Map();
	leases = /* @__PURE__ */ new Map();
	persistence;
	cookieStore;
	closing = false;
	/** @param hostUrl - current authenticated DSH Host, which guests cannot request. */
	constructor(hostUrl, dshHome) {
		this.hostUrl = hostUrl;
		this.dshHome = dshHome;
	}
	/** Restore session cookies before exposing the persistent partition to either guest carrier. */
	preparePersistent() {
		if (this.closing) return Promise.reject(new HarnessError("Sidebar storage is shutting down", "BROWSER_GUEST_CLOSED"));
		this.persistence ??= (async () => {
			if (this.dshHome === void 0) throw new HarnessError("Persistent Sidebar storage is unavailable", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
			const partition = `persist:dsh-sidebar-browser-${createHash("sha256").update(this.dshHome).digest("hex")}`;
			const cookies = SidebarSessionCookies.forSession(session.fromPartition(partition), this.dshHome);
			await cookies.restore();
			this.cookieStore = cookies;
		})();
		return this.persistence;
	}
	/** Reconcile before a host cookie-changing operation reports completion. */
	async reconcilePersistent() {
		await this.persistence;
		await this.cookieStore?.flush().catch(() => {
			console.error("Sidebar cookie reconciliation failed");
		});
	}
	/** Stop admission before draining storage for partition teardown. */
	async shutdown() {
		this.closing = true;
		await this.persistence;
		await this.cookieStore?.shutdown();
	}
	/**
	* Reserve a guest in workspace memory storage or opt-in persistent profile storage.
	* @param owner - authenticated primary application WebContents.
	* @param workspace - workspace identity received over IPC.
	* @param persistent - use the main-owned DSH_HOME partition instead of workspace memory storage.
	* @returns opaque lease and the partition approved for it.
	*/
	acquire(owner, workspace, persistent = false) {
		if (this.closing) throw new HarnessError("Sidebar storage is shutting down", "BROWSER_GUEST_CLOSED");
		if (typeof workspace !== "string" || workspace.length === 0 || workspace.length > 4096) throw new Error("desktop browser: a workspace storage identity is required");
		if (persistent && this.dshHome === void 0) throw new HarnessError("Persistent Sidebar storage is unavailable", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
		if (persistent && this.cookieStore === void 0) throw new HarnessError("Sidebar session restoration has not completed", "BROWSER_PERSISTENT_SESSION_UNAVAILABLE");
		const key = persistent ? "" : workspace;
		let partition = this.partitions.get(key);
		if (partition === void 0) {
			partition = persistent ? `persist:dsh-sidebar-browser-${createHash("sha256").update(this.dshHome ?? "").digest("hex")}` : `dsh-sidebar-browser-${randomUUID()}`;
			this.configureSession(session.fromPartition(partition));
			this.partitions.set(key, partition);
		}
		const lease = randomUUID();
		this.leases.set(lease, {
			owner,
			partition,
			attached: false
		});
		return {
			lease,
			partition
		};
	}
	/**
	* Release only a lease issued to this application window; workspace storage survives.
	* @param owner - authenticated IPC sender.
	* @param id - lease received over IPC.
	*/
	async release(owner, id) {
		if (typeof id !== "string") throw new Error("desktop browser: invalid guest lease");
		const key = id;
		const lease = this.leases.get(key);
		if (lease === void 0) return;
		if (lease.owner !== owner) throw new Error("desktop browser: guest belongs to another window");
		lease.releaseInput?.();
		this.leases.delete(key);
		const guest = lease.guest;
		if (guest !== void 0 && !guest.isDestroyed()) {
			guest.close({ waitForBeforeUnload: false });
		}
	}
	/** Bind a main-created guest to an approved workspace reservation. */
	bindNative(owner, id, guest) {
		const lease = this.leases.get(id);
		if (lease === void 0 || lease.owner !== owner || lease.attached) throw new HarnessError("Invalid native reservation", "BROWSER_OWNER_UNKNOWN");
		lease.attached = true;
		lease.guest = guest;
		guest.once("destroyed", () => {
			this.leases.delete(id);
		});
		guest.setWindowOpenHandler(() => ({ action: "deny" }));
		guest.on("will-frame-navigate", (event) => {
			if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault();
		});
		guest.on("will-redirect", (event, url, _inPlace, mainFrame) => {
			if (mainFrame && !this.allowedNavigation(url)) event.preventDefault();
		});
		guest.on("will-attach-webview", (event) => {
			event.preventDefault();
		});
		guest.on("login", (event, _details, _authInfo, callback) => {
			event.preventDefault();
			callback();
		});
	}
	/**
	* Install attachment checks before the application document can create a webview.
	* @param window - primary application window.
	* @param attachInput - attaches native input after guest ownership is verified and returns its disposer.
	*/
	bind(window, attachInput) {
		const owner = window.webContents;
		owner.on("will-attach-webview", (event, preferences, params) => {
			const id = typeof params.src === "string" && params.src.startsWith("about:blank#") ? params.src.slice(12) : "";
			const lease = this.leases.get(id);
			if (lease === void 0 || lease.owner !== owner || lease.attached || params.partition !== lease.partition) {
				event.preventDefault();
				return;
			}
			lease.attached = true;
			for (const key of Object.keys(preferences)) if (key !== "disablePopups") Reflect.deleteProperty(preferences, key);
			Object.assign(preferences, {
				partition: lease.partition,
				nodeIntegration: false,
				nodeIntegrationInWorker: false,
				nodeIntegrationInSubFrames: false,
				contextIsolation: true,
				sandbox: true,
				webSecurity: true,
				allowRunningInsecureContent: false,
				webviewTag: false,
				plugins: false,
				navigateOnDragDrop: false,
				disableDialogs: true,
				devTools: !app.isPackaged
			});
			params.httpreferrer = "";
		});
		owner.on("did-attach-webview", (_event, guest) => {
			let attachedLease;
			guest.once("dom-ready", () => {
				const url = guest.getURL();
				const id = url.startsWith("about:blank#") ? url.slice(12) : "";
				const lease = this.leases.get(id);
				if (lease === void 0 || lease.owner !== owner || lease.guest !== void 0) {
					guest.close({ waitForBeforeUnload: false });
					return;
				}
				lease.guest = guest;
				attachedLease = id;
				guest.on("before-input-event", (event, input) => {
					if (!["keyDown", "rawKeyDown"].includes(input?.type) || !(input.control === true || input.meta === true) || input.alt === true) return;
					const key = String(input.key ?? "").toLowerCase();
					const shortcut = key === "f" ? "find"
						: key === "+" || key === "=" ? "zoom-in"
							: key === "-" || key === "_" ? "zoom-out"
								: key === "0" ? "zoom-reset" : void 0;
					if (shortcut === void 0) return;
					event.preventDefault();
					if (!owner.isDestroyed()) owner.send("dsh-browser:browser-chrome-shortcut", { lease: id, shortcut });
				});
				lease.releaseInput = attachInput(guest, id);
				guest.once("destroyed", () => {
					lease.releaseInput?.();
					this.leases.delete(id);
				});
			});
			guest.setWindowOpenHandler(({ url, postBody }) => {
				const lease = attachedLease === void 0 ? void 0 : this.leases.get(attachedLease);
				if (attachedLease !== void 0 && lease?.guest === guest && lease.owner === owner && !owner.isDestroyed() && postBody === void 0 && this.allowedNavigation(url)) {
					const request = {
						lease: attachedLease,
						url: new URL(url).href
					};
					owner.send(DESKTOP_IPC.browserOpenRequested, request);
				}
				return { action: "deny" };
			});
			guest.on("will-frame-navigate", (event) => {
				if (event.isMainFrame && !this.allowedNavigation(event.url)) event.preventDefault();
			});
			guest.on("will-redirect", (event, url, _inPlace, mainFrame) => {
				if (mainFrame && !this.allowedNavigation(url)) event.preventDefault();
			});
			guest.on("will-attach-webview", (event) => {
				event.preventDefault();
			});
			guest.on("login", (event, _details, _authInfo, callback) => {
				event.preventDefault();
				callback();
			});
		});
		const releaseAll = () => {
			for (const [id, lease] of this.leases) if (lease.owner === owner) this.release(owner, id).catch((error) => {
				console.error(error);
			});
		};
		owner.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
			if (mainFrame && !inPlace) releaseAll();
		});
		owner.on("render-process-gone", releaseAll);
		owner.once("destroyed", releaseAll);
	}
	configureSession(browserSession) {
		browserSession.setPermissionRequestHandler((_contents, _permission, callback) => {
			callback(false);
		});
		browserSession.setPermissionCheckHandler(() => false);
		browserSession.setDevicePermissionHandler(() => false);
		browserSession.setDisplayMediaRequestHandler((_request, callback) => {
			callback({});
		});
		browserSession.on("will-download", (event) => {
			event.preventDefault();
		});
		browserSession.webRequest.onBeforeRequest((details, callback) => {
			const url = new URL(details.url);
			callback({ cancel: [
				"http:",
				"https:",
				"ws:",
				"wss:"
			].includes(url.protocol) ? url.username !== "" || url.password !== "" || this.isApplicationHost(url) : ![
				"about:",
				"data:",
				"blob:"
			].includes(url.protocol) });
		});
	}
	allowedNavigation(value) {
		if (!URL.canParse(value)) return false;
		const url = new URL(value);
		return ["http:", "https:"].includes(url.protocol) && url.username === "" && url.password === "" && !this.isApplicationHost(url);
	}
	isApplicationHost(url) {
		const value = this.hostUrl();
		if (value === void 0) return false;
		const host = new URL(value);
		return url.port === host.port && (url.hostname === host.hostname || [
			"localhost",
			"127.0.0.1",
			"[::1]"
		].includes(url.hostname));
	}
};

/** Primary-renderer slot admission and main-owned native Sidebar presentation. */
var DesktopNativeViewError = class extends HarnessError {
	constructor(code) {
		super(code, code);
	}
};
function refuse(code) {
	throw new DesktopNativeViewError(code);
}
function record$5(value) {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("BROWSER_COMMAND_DENIED");
	return value;
}
/** Parse the plugin's canonical address without treating its owner field as authorization. */
function tab(value) {
	if (typeof value !== "string" || !value.startsWith("dsh-tab:v1:") || value.length > 16384) return refuse("BROWSER_HANDLE_STALE");
	let parts;
	try {
		parts = JSON.parse(decodeURIComponent(value.slice(11)));
	} catch (_error) {
		return refuse("BROWSER_HANDLE_STALE");
	}
	if (!Array.isArray(parts) || parts.length !== 3 || parts.some((part) => typeof part !== "string" || part.length === 0) || `dsh-tab:v1:${encodeURIComponent(JSON.stringify(parts))}` !== value) return refuse("BROWSER_HANDLE_STALE");
	const [owner, session, id] = parts;
	return {
		owner,
		session,
		tab: id,
		wire: value
	};
}
const methods = new Set([
	"Page.navigate",
	"Page.reload",
	"Page.stopLoading",
	"Page.getFrameTree",
	"Page.createIsolatedWorld",
	"Page.getNavigationHistory",
	"Page.navigateToHistoryEntry",
	"Page.getLayoutMetrics",
	"Page.captureScreenshot",
	"Runtime.evaluate",
	"Runtime.terminateExecution",
	"Input.dispatchMouseEvent",
	"Input.dispatchKeyEvent",
	"Input.insertText",
	"Network.getCookies",
	"Storage.setCookies",
	"DshBrowser.armCredentialCapture",
	"DshBrowser.pollCredentialCapture",
	"DshBrowser.disarmCredentialCapture",
	"DshBrowser.armAutofill",
	"DshBrowser.pollAutofill",
	"DshBrowser.disarmAutofill",
	"DshBrowser.setZoomFactor",
	"DshBrowser.findInPage",
	"DshBrowser.stopFindInPage"
]);
const documentIndependentMethods = new Set([
	"Page.navigate",
	"Page.stopLoading",
	"Page.getFrameTree",
	"Runtime.terminateExecution",
	"DshBrowser.setZoomFactor",
	"DshBrowser.findInPage",
	"DshBrowser.stopFindInPage"
]);
const AUTOFILL_WORLD = "dsh-browser-autofill";
const AUTOFILL_GESTURE_WINDOW_MS = 2000;
const RENDERER_PRIME_TIMEOUT_MS = 3000;

/** CDP commands sent before the first renderer exists can never settle. */
async function primeRenderer(view) {
	let timer;
	try {
		await Promise.race([
			view.webContents.loadURL("about:blank"),
			new Promise((_resolve, reject) => {
				timer = setTimeout(() => reject(new Error("renderer prime timeout")), RENDERER_PRIME_TIMEOUT_MS);
			})
		]);
	} catch (_error) {
		// A caller-controlled navigation can still create the renderer.
	} finally {
		clearTimeout(timer);
	}
}

function discardPrimedBlankHistory(view) {
	const history = view.webContents.navigationHistory;
	if (history === void 0 || typeof history.getEntryAtIndex !== "function" || typeof history.removeEntryAtIndex !== "function") return;
	try {
		const length = typeof history.length === "function" ? history.length() : Number(history.length);
		if (length > 1 && history.getEntryAtIndex(0)?.url === "about:blank") history.removeEntryAtIndex(0);
	} catch (_error) {
		// History cleanup is best effort; a host without editable history keeps the entry.
	}
}

function credentialCaptureScript(token) {
  const encoded = JSON.stringify(token);
  return `(() => {
    if (window !== window.top || window.__dshCredentialCaptureToken === ${encoded}) return;
    const token = ${encoded};
    window.__dshCredentialCaptureToken = token;
    let intent;
    let lastCapture;
    const inputsOf = (scope) => {
      try {
        if (scope instanceof HTMLFormElement) {
          const elements = Object.getOwnPropertyDescriptor(HTMLFormElement.prototype, 'elements').get;
          return [...elements.call(scope)].filter((input) => input instanceof HTMLInputElement);
        }
      } catch (_error) {}
      return scope && typeof scope.querySelectorAll === 'function'
        ? [...scope.querySelectorAll('input')].filter((input) => input instanceof HTMLInputElement)
        : [];
    };
    const textish = (input) => {
      const type = String(input.type || 'text').toLowerCase();
      return !input.disabled && !input.readOnly && !['hidden', 'password', 'checkbox', 'radio', 'submit', 'button', 'file'].includes(type);
    };
    const hint = (input) => [input.autocomplete, input.name, input.id, input.placeholder, input.getAttribute('aria-label')].join(' ').toLowerCase();
    const snapshot = (scope) => {
      const fields = inputsOf(scope);
      const passwords = fields.filter((input) => String(input.type).toLowerCase() === 'password' && !input.disabled && !input.readOnly && input.value !== '');
      if (passwords.length !== 1) return undefined;
      const password = passwords[0];
      if (password.__dshBrowserAutofilled === true) return undefined;
      const hinted = (input) => /user|email|account|login/.test(hint(input));
      const usable = fields.filter(textish);
      let user = usable.find(hinted) || usable[0];
      if (user === undefined && scope !== document && typeof document.querySelectorAll === 'function') {
        const outside = [...document.querySelectorAll('input')].filter((input) => input instanceof HTMLInputElement && !fields.includes(input) && textish(input));
        user = outside.find(hinted) || outside[0];
      }
      const username = String(user && user.value || '').trim();
      const secret = String(password.value || '');
      if (username === '' || secret === '' || username.length > 512 || secret.length > 1024) return undefined;
      return { username, secret };
    };
    const capture = (scope, stored) => {
      try {
        const credential = stored || snapshot(scope);
        if (credential === undefined) return;
        const now = Date.now();
        if (lastCapture && lastCapture.username === credential.username && lastCapture.secret === credential.secret && now - lastCapture.at < 2000) return;
        lastCapture = { username: credential.username, secret: credential.secret, at: now };
        const binding = window.__dshBrowserCredentialCapture;
        if (typeof binding === 'function') binding(JSON.stringify({ token, url: location.href, username: credential.username, password: credential.secret }));
      } catch (_error) {}
    };
    const scopeOf = (control) => {
      let node = control;
      for (let depth = 0; node && depth < 12; depth += 1) {
        if (node.tagName === 'FORM') return node;
        node = node.parentNode;
      }
      return document;
    };
    const activator = (target) => {
      let node = target;
      for (let depth = 0; node && depth < 8; depth += 1) {
        const tag = String(node.tagName || '').toUpperCase();
        const type = String(node.type || '').toLowerCase();
        const role = String((node.getAttribute && node.getAttribute('role')) || '').toLowerCase();
        if (!(tag === 'BUTTON' || tag === 'A' || role === 'button' || (tag === 'INPUT' && ['submit', 'button', 'image'].includes(type)))) {
          node = node.parentNode;
          continue;
        }
        const label = [node.textContent, node.value, node.name, node.id, node.title, typeof node.className === 'string' ? node.className : '', node.getAttribute && node.getAttribute('aria-label')].join(' ');
        const words = label.toLowerCase();
        const confident = ['submit', 'image'].includes(type) || ['login', 'log in', 'signin', 'sign in', 'continue', 'next', 'submit', '\u767B\u5F55', '\u767B\u5165', '\u767B\u9646'].some((word) => words.includes(word));
        return { control: node, confident };
      }
      return undefined;
    };
    const noteClick = (target) => {
      try {
        const activation = activator(target);
        if (activation === undefined) return;
        const credential = snapshot(scopeOf(activation.control));
        if (credential === undefined) return;
        intent = { credential, confident: activation.confident, at: Date.now() };
      } catch (_error) {}
    };
    const noteKey = (event) => {
      try {
        if (!event || !['Enter', 'NumpadEnter'].includes(String(event.key || ''))) return;
        const target = event.target;
        const tag = String(target && target.tagName || '').toUpperCase();
        if (!['INPUT', 'TEXTAREA'].includes(tag)) return;
        const credential = snapshot(scopeOf(target));
        if (credential === undefined) return;
        intent = { credential, confident: true, at: Date.now() };
      } catch (_error) {}
    };
    const bodyText = (body) => {
      try {
        if (typeof body === 'string') return body;
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return body.toString();
        if (typeof FormData !== 'undefined' && body instanceof FormData) return [...body.entries()].map(([, value]) => typeof value === 'string' ? value : '').join(' ');
        if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer && typeof TextDecoder !== 'undefined') return new TextDecoder().decode(body);
        if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(body) && typeof TextDecoder !== 'undefined') return new TextDecoder().decode(body);
      } catch (_error) {}
      return '';
    };
    const bodyConfirms = (body, credential) => {
      const text = bodyText(body);
      if (text === '') return false;
      const encoded = (value) => {
        const escaped = encodeURIComponent(value);
        const formEscaped = escaped.replace(/[!'()~]/g, (char) => '%' + char.charCodeAt(0).toString(16).toUpperCase());
        const jsonEscaped = JSON.stringify(value).slice(1, -1);
        return [value, escaped, formEscaped, escaped.replace(/%20/g, '+'), formEscaped.replace(/%20/g, '+'), jsonEscaped];
      };
      return encoded(credential.secret).some((value) => value !== '' && text.includes(value))
        || encoded(credential.username).some((value) => value !== '' && text.includes(value));
    };
    const credentialNetwork = (method, body, contentType) => {
      try {
        if (!['POST', 'PUT', 'PATCH'].includes(String(method || 'GET').toUpperCase())) return;
        const current = intent;
        if (current === undefined || Date.now() - current.at > 5000) return;
        if (bodyConfirms(body, current.credential)) {
          intent = undefined;
          capture(undefined, current.credential);
          return;
        }
        // A Request body is stream-shaped and cannot be inspected synchronously. Clone it before
        // fetch consumes it, then keep the click intent unless the body really carries the login.
        if ((typeof Request !== 'undefined' && body instanceof Request && typeof body.clone === 'function')
          || (body && typeof body.text === 'function')) {
          const readable = typeof Request !== 'undefined' && body instanceof Request ? body.clone() : body;
          try {
            readable.text().then((text) => {
              try {
                if (intent !== current || Date.now() - current.at > 5000) return;
                if (!bodyConfirms(text, current.credential)) return;
                intent = undefined;
                capture(undefined, current.credential);
              } catch (_error) {}
            }, () => {});
          } catch (_error) {}
        }
      } catch (_error) {}
    };
    window.__dshCredentialCaptureNetwork = (method, body, contentType) => {
      try { credentialNetwork(method, body, contentType); } catch (_error) {}
    };
    document.addEventListener('click', (event) => {
      noteClick(event.composedPath?.()[0] ?? event.target);
    }, true);
    document.addEventListener('keydown', (event) => {
      noteKey(event);
    }, true);
    document.addEventListener('submit', (event) => {
      if (event.isTrusted !== false) capture(event.composedPath?.()[0] ?? event.target);
    }, true);
    const submit = HTMLFormElement.prototype.submit;
    HTMLFormElement.prototype.submit = function() {
      capture(this);
      return submit.call(this);
    };
    const nativeFetch = window.fetch;
    if (typeof nativeFetch === 'function') {
      window.fetch = function(input, init) {
        const body = init && init.body !== undefined ? init.body : (typeof Request !== 'undefined' && input instanceof Request ? input : undefined);
        credentialNetwork((init && init.method) || (typeof Request !== 'undefined' && input instanceof Request ? input.method : undefined) || 'GET', body);
        return nativeFetch.apply(this, arguments);
      };
    }
    const open = XMLHttpRequest.prototype.open;
    const send = XMLHttpRequest.prototype.send;
    const methods = new WeakMap();
    XMLHttpRequest.prototype.open = function(method, url, ...args) {
      methods.set(this, String(method || 'GET').toUpperCase());
      return open.call(this, method, url, ...args);
    };
    XMLHttpRequest.prototype.send = function(...args) {
      credentialNetwork(methods.get(this) || 'GET', args[0]);
      return send.apply(this, args);
    };
  })();`;
}
function validCredentialPayload(value, capture, native) {
	if (typeof value !== "string" || value.length > 8192) return undefined;
	let payload;
	try { payload = JSON.parse(value); } catch (_error) { return undefined; }
	if (typeof payload !== "object" || payload === null || Array.isArray(payload) || payload.token !== capture.token) return undefined;
	if (typeof payload.url !== "string" || !/^https?:\/\//i.test(payload.url) || typeof payload.username !== "string" || typeof payload.password !== "string") return undefined;
	const username = payload.username.trim();
	const password = payload.password;
	if (username === "" || password === "" || username.length > 512 || password.length > 1024) return undefined;
	let url;
	try { url = new URL(payload.url); } catch (_error) { return undefined; }
	try {
		const current = new URL(native.view.webContents.getURL());
		if (current.origin !== url.origin) return undefined;
	} catch (_error) { return undefined; }
	return { url: payload.url, origin: url.origin, username, password, capturedAt: Date.now() };
}
/** Owns slots, leases, native objects and document generations for one product window. */
var DesktopNativeViews = class {
	window;
	policy;
	admissions = /* @__PURE__ */ new Map();
	slots = /* @__PURE__ */ new Map();
	views = /* @__PURE__ */ new Map();
	releasing = /* @__PURE__ */ new Map();
	childOwners = /* @__PURE__ */ new Map();
	children = /* @__PURE__ */ new Map();
	endedChildren = /* @__PURE__ */ new Map();
	constructor(window, policy) {
		this.window = window;
		this.policy = policy;
	}
	/** Authenticate in main.ts before dispatch; errors are serialized without private exceptions. */
	async request(renderer, input) {
		try {
			const request = record$5(input);
			let result;
			switch (request.op) {
				case "enter":
					result = this.enter(renderer, request.owner);
					break;
				case "leave":
					result = await this.leave(renderer, request.admission);
					break;
				case "register":
					result = this.register(renderer, request.admission, request.scope);
					break;
				case "update":
					result = this.update(renderer, request.slot, request.placement);
					break;
				case "revoke":
					result = await this.revoke(renderer, request.slot);
					break;
				case "acquire":
					if (request.persistent === true) await this.policy.preparePersistent();
					result = this.acquire(renderer, request.scope, request.workspace, request.persistent === true);
					break;
				case "attach":
					result = this.attach(renderer, request.lease, request.slot);
					break;
				case "command":
					result = await this.command(renderer, request.lease, request.method, request.params, request.deadline);
					break;
				case "release":
					result = await this.release(renderer, request.lease);
					break;
				case "child-register":
					result = this.registerChildOwner(renderer, request.parent, request.slot);
					break;
				case "child-unregister":
					result = await this.unregisterChildOwner(renderer, request.parent, request.token);
					break;
				case "child-adopt":
					result = this.adoptChild(renderer, request.request, request.slot);
					break;
				default: return refuse("BROWSER_COMMAND_DENIED");
			}
			return {
				ok: true,
				result
			};
		} catch (error) {
			if (error instanceof HarnessError && error.code === "BROWSER_PERSISTENT_SESSION_UNAVAILABLE") return {
				ok: false,
				code: error.code,
				message: "Persistent Sidebar storage is unavailable"
			};
			return {
				ok: false,
				code: error instanceof DesktopNativeViewError ? error.code : "BROWSER_NATIVE_SURFACE_UNAVAILABLE",
				message: error instanceof DesktopNativeViewError ? error.message : "Native Sidebar operation failed"
			};
		}
	}
	enter(renderer, owner) {
		if (typeof owner !== "string" || owner.length === 0 || owner.length > 4096) return refuse("BROWSER_OWNER_UNKNOWN");
		const id = randomUUID();
		this.admissions.set(id, {
			renderer,
			owner
		});
		return id;
	}
	async leave(renderer, id) {
		if (typeof id !== "string") return refuse("BROWSER_OWNER_UNKNOWN");
		const admission = this.admissions.get(id);
		if (admission === void 0) return;
		if (admission.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		this.admissions.delete(id);
		for (const [key, slot] of this.slots) if (slot.admission === id) await this.revoke(renderer, key);
	}
	register(renderer, admission, scope) {
		const address = tab(scope);
		const admitted = typeof admission === "string" ? this.admissions.get(admission) : void 0;
		if (admitted === void 0 || admitted.renderer !== renderer || admitted.owner !== address.owner) return refuse("BROWSER_OWNER_UNKNOWN");
		if ([...this.slots.values()].some((slot) => slot.renderer === renderer && slot.scope === address.wire)) return refuse("BROWSER_SLOT_UNAVAILABLE");
		const id = randomUUID();
		this.slots.set(id, {
			renderer,
			scope: address.wire,
			admission: String(admission)
		});
		return id;
	}
	slot(renderer, id) {
		const slot = typeof id === "string" ? this.slots.get(id) : void 0;
		if (slot === void 0) return refuse("BROWSER_SLOT_UNAVAILABLE");
		if (slot.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		return slot;
	}
	native(renderer, id) {
		const native = typeof id === "string" ? this.views.get(id) : void 0;
		if (native === void 0 || native.view.webContents.isDestroyed()) return refuse("BROWSER_GUEST_CLOSED");
		if (native.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		return native;
	}
	update(renderer, id, value) {
		const slot = this.slot(renderer, id);
		const { x, y, width, height, visible, background } = record$5(value);
		if ([
			x,
			y,
			width,
			height
		].some((part) => typeof part !== "number" || !Number.isFinite(part)) || Number(width) < 0 || Number(height) < 0 || Number(width) > 1e5 || Number(height) > 1e5 || typeof visible !== "boolean" || typeof background !== "boolean" || visible && background) return refuse("BROWSER_SLOT_UNAVAILABLE");
		slot.placement = {
			x: Number(x),
			y: Number(y),
			width: Number(width),
			height: Number(height),
			visible,
			background
		};
		if (slot.lease !== void 0) this.compose(this.native(renderer, slot.lease), slot);
	}
	acquire(renderer, scope, workspace, persistent) {
		const address = tab(scope);
		if ([...this.slots.values()].find((item) => item.scope === address.wire && item.renderer === renderer) === void 0) return refuse("BROWSER_OWNER_UNKNOWN");
		if ([...this.views.values()].some((view) => view.scope === address.wire)) return refuse("BROWSER_HANDLE_STALE");
		const window = this.window();
		if (window === void 0 || window.isDestroyed() || window.webContents !== renderer) return refuse("BROWSER_NATIVE_SURFACE_UNAVAILABLE");
		const reservation = this.policy.acquire(renderer, workspace, persistent);
		let view;
		try {
			view = new WebContentsView({ webPreferences: {
				partition: reservation.partition,
				sandbox: true,
				contextIsolation: true,
				nodeIntegration: false,
				nodeIntegrationInWorker: false,
				nodeIntegrationInSubFrames: false,
				webSecurity: true,
				allowRunningInsecureContent: false,
				webviewTag: false,
				plugins: false,
				navigateOnDragDrop: false,
				disableDialogs: true,
				backgroundThrottling: false
			} });
			this.policy.bindNative(renderer, reservation.lease, view.webContents);
		} catch (_error) {
			this.policy.release(renderer, reservation.lease).catch((error) => console.error(error));
			return refuse("BROWSER_NATIVE_SURFACE_UNAVAILABLE");
		}
		return this.install(renderer, address.wire, workspace, reservation.lease, view, true);
	}
	install(renderer, scope, workspace, reservation, view, prime = false) {
		const lease = randomUUID();
		const generation = randomUUID();
		const native = {
			renderer,
			scope,
			workspace,
			reservation,
			view,
			container: new View(),
			generation,
			state: {
				stage: "attached",
				generation
			},
			queue: Promise.resolve()
		};
		native.container.addChildView(view);
		this.views.set(lease, native);
		native.documentTimer = setTimeout(() => {
			this.fail(lease, native, "BROWSER_SLOT_UNAVAILABLE");
		}, 15e3);
		view.webContents.on("input-event", (_event, input) => {
			if (["mouseDown", "keyDown", "rawKeyDown"].includes(input?.type)) native.userGestureAt = Date.now();
		});
		view.webContents.on("before-input-event", (_event, input) => {
			if (["keyDown", "rawKeyDown"].includes(input?.type)) native.userGestureAt = Date.now();
		});
		view.webContents.on("found-in-page", (_event, result) => {
			this.noteFindResult(native, result);
		});
		view.webContents.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
			if (mainFrame && !inPlace && this.views.get(lease) === native) {
				native.generation = randomUUID();
				clearTimeout(native.documentTimer);
				// Do not arm a fixed 15s document timer here: Page.getFrameTree may be queued
				// behind a slow observation on a large DOM. The caller deadline and provider
				// settle loop own that timeout; the lease must survive until quarantine probes it.
				this.publish(lease, native, {
					stage: "attached",
					generation: native.generation
				});
			}
		});
		const committed = () => {
			if (native.primedBlankHistory === true && view.webContents.getURL() !== "about:blank") {
				discardPrimedBlankHistory(view);
				native.primedBlankHistory = false;
			}
			const generation = native.generation;
			this.send(native, "Page.getFrameTree").then((value) => {
				const frame = record$5(record$5(record$5(value).frameTree).frame);
				if (this.views.get(lease) === native && generation === native.generation && typeof frame.id === "string" && typeof frame.loaderId === "string") {
					clearTimeout(native.documentTimer);
					this.publish(lease, native, {
						stage: "document",
						generation,
						frameId: frame.id,
						loaderId: frame.loaderId
					});
				}
				void this.policy.reconcilePersistent().catch(() => {
					console.error("Sidebar cookie reconciliation failed");
				});
			}).catch((_error) => {
				// A queued frame-tree probe timing out is not proof the guest is gone. Keep the
				// lease so the provider can quarantine, terminate, and probe without a stale handle.
			});
		};
		native.acknowledge = committed;
		view.webContents.on("did-navigate", committed);
		view.webContents.on("did-navigate-in-page", (_event, _url, mainFrame) => {
			if (mainFrame) committed();
		});
		view.webContents.on("did-fail-load", (_event, code, _description, _url, mainFrame) => {
			if (mainFrame && code !== -3) this.fail(lease, native, "BROWSER_DOCUMENT_UNACKNOWLEDGED");
		});
		view.webContents.on("render-process-gone", () => {
			this.fail(lease, native, "BROWSER_GUEST_CLOSED");
		});
		view.webContents.once("destroyed", () => {
			this.clearCredentialCapture(native);
			this.clearFindRequests(native);
			this.endChild(lease, "BROWSER_GUEST_CLOSED");
			this.closeChildren(renderer, lease).catch((error) => console.error(error));
			clearTimeout(native.documentTimer);
			if (this.views.get(lease) === native) {
				this.publish(lease, native, {
					stage: "closed",
					generation: native.generation
				});
				this.views.delete(lease);
				if (native.slot !== void 0) this.slots.delete(native.slot);
			}
			this.detach(native);
		});
		if (prime === true && view.webContents.getURL() === "") {
			native.primedBlankHistory = true;
			native.rendererPrime = primeRenderer(view);
		}
		return { lease };
	}
	registerChildOwner(renderer, parent, slotId) {
		const scope = tab(parent).wire;
		const slot = this.slot(renderer, slotId);
		if (slot.scope !== scope || slot.lease === void 0) return refuse("BROWSER_OWNER_UNKNOWN");
		const lease = slot.lease, native = this.native(renderer, lease);
		if (native.scope !== scope || native.slot !== slotId) return refuse("BROWSER_OWNER_UNKNOWN");
		if (this.childOwners.has(lease)) return refuse("BROWSER_HANDLE_STALE");
		const registration = {
			token: randomUUID(),
			slot: slotId
		};
		this.childOwners.set(lease, registration);
		native.view.webContents.setWindowOpenHandler((details) => {
			if (this.childOwners.get(lease) !== registration || this.views.get(lease) !== native || this.slots.get(registration.slot) !== slot || renderer.isDestroyed() || [...this.children.values()].filter((child) => child.parent === lease && child.slot === void 0).length >= 32 || details.url !== "about:blank" && !this.policy.allowedNavigation(details.url)) return { action: "deny" };
			return {
				action: "allow",
				outlivesOpener: false,
				overrideBrowserWindowOptions: { webPreferences: {
					session: native.view.webContents.session,
					sandbox: true,
					contextIsolation: true,
					nodeIntegration: false,
					nodeIntegrationInWorker: false,
					nodeIntegrationInSubFrames: false,
					webSecurity: true,
					allowRunningInsecureContent: false,
					webviewTag: false,
					plugins: false,
					navigateOnDragDrop: false,
					disableDialogs: true,
					backgroundThrottling: false
				} },
				createWindow: (options) => {
					if (this.childOwners.get(lease) !== registration || this.views.get(lease) !== native) return refuse("BROWSER_OWNER_UNKNOWN");
					const address = tab(scope);
					const child = `dsh-tab:v1:${encodeURIComponent(JSON.stringify([
						address.owner,
						address.session,
						randomUUID()
					]))}`;
					const reservation = this.policy.acquire(renderer, native.workspace);
					let view;
					try {
						view = new WebContentsView(options);
						this.policy.bindNative(renderer, reservation.lease, view.webContents);
						const created = this.install(renderer, child, native.workspace, reservation.lease, view);
						const event = {
							request: randomUUID(),
							opener: scope,
							child,
							lease: created.lease,
							target: details.frameName,
							url: details.url,
							disposition: details.disposition
						};
						const timer = setTimeout(() => {
							this.endChild(created.lease, "BROWSER_CHILD_ADOPTION_TIMEOUT");
							this.release(renderer, created.lease).catch((error) => console.error(error));
						}, 1e4);
						this.children.set(event.request, {
							event,
							renderer,
							parent: lease,
							timer
						});
						renderer.send(DESKTOP_IPC.nativeChildEvent, {
							type: "created",
							parent: scope,
							child: event
						});
						return view.webContents;
					} catch (_error) {
						const guest = view?.webContents ?? options.webContents;
						if (guest !== void 0 && !guest.isDestroyed()) guest.close({ waitForBeforeUnload: false });
						this.policy.release(renderer, reservation.lease).catch((error) => console.error(error));
						return refuse("BROWSER_NATIVE_CHILD_UNAVAILABLE");
					}
				}
			};
		});
		return registration.token;
	}
	adoptChild(renderer, request, slotId) {
		if (typeof request !== "string") return refuse("BROWSER_HANDLE_STALE");
		const child = this.children.get(request);
		if (child === void 0) {
			const ended = this.endedChildren.get(request);
			if (ended !== void 0 && ended.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
			return refuse(ended?.code ?? "BROWSER_HANDLE_STALE");
		}
		if (child.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		const slot = this.slot(renderer, slotId);
		if (child.slot !== void 0 && child.slot !== slotId) return refuse("BROWSER_CHILD_ALREADY_ADOPTED");
		const parent = this.native(renderer, child.parent);
		const owner = this.childOwners.get(child.parent);
		if (owner === void 0 || parent.slot !== owner.slot || !this.slots.has(owner.slot)) return refuse("BROWSER_OWNER_UNKNOWN");
		if (slot.scope !== child.event.child || this.slots.get(owner.slot)?.admission !== slot.admission) return refuse("BROWSER_OWNER_UNKNOWN");
		this.attach(renderer, child.event.lease, slotId);
		child.slot = slotId;
		clearTimeout(child.timer);
		return {
			child: child.event.child,
			lease: child.event.lease
		};
	}
	endChild(lease, code) {
		for (const [request, child] of this.children) {
			if (child.event.lease !== lease) continue;
			clearTimeout(child.timer);
			this.children.delete(request);
			this.endedChildren.set(request, {
				renderer: child.renderer,
				code
			});
			if (this.endedChildren.size > 256) {
				const oldest = this.endedChildren.keys().next().value;
				if (oldest !== void 0) this.endedChildren.delete(oldest);
			}
			if (!child.renderer.isDestroyed()) child.renderer.send(DESKTOP_IPC.nativeChildEvent, {
				type: "closed",
				parent: child.event.opener,
				child: child.event
			});
		}
	}
	async closeChildren(renderer, lease) {
		this.childOwners.delete(lease);
		const children = [...this.children.values()].filter((child) => child.parent === lease);
		for (const child of children) await this.release(renderer, child.event.lease);
	}
	async unregisterChildOwner(renderer, parent, token) {
		const scope = tab(parent).wire;
		const entry = [...this.views].find(([, native]) => native.scope === scope);
		if (entry === void 0) return;
		const [lease, native] = entry;
		if (native.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		if (this.childOwners.get(lease)?.token !== token) return refuse("BROWSER_HANDLE_STALE");
		native.view.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
		await this.closeChildren(renderer, lease);
	}
	publish(lease, native, state) {
		native.state = state;
		if (!native.renderer.isDestroyed()) native.renderer.send(DESKTOP_IPC.nativeViewState, {
			lease,
			state
		});
	}
	fail(lease, native, code) {
		if (this.views.get(lease) !== native) return;
		this.publish(lease, native, {
			stage: "failed",
			generation: native.generation,
			code
		});
		this.release(native.renderer, lease).catch((error) => console.error(error));
	}
	attach(renderer, id, slotId) {
		const native = this.native(renderer, id);
		const slot = this.slot(renderer, slotId);
		if (slot.scope !== native.scope || slot.lease !== void 0 && slot.lease !== id || native.slot !== void 0 && native.slot !== slotId || slot.placement === void 0) return refuse("BROWSER_SLOT_UNAVAILABLE");
		native.slot = slotId;
		slot.lease = id;
		this.compose(native, slot);
		clearTimeout(native.documentTimer);
		this.publish(id, native, native.state);
		if (native.state.stage === "attached" && native.view.webContents.getURL() === "about:blank" && [...this.children.values()].some((child) => child.event.lease === id)) native.acknowledge?.();
	}
	compose(native, slot) {
		const window = this.window(), placement = slot.placement;
		if (window === void 0 || window.isDestroyed() || placement === void 0 || native.renderer !== window.webContents) return refuse("BROWSER_NATIVE_SURFACE_UNAVAILABLE");
		const zoom = window.webContents.getZoomFactor();
		const bounds = window.getContentBounds();
		const x = Math.max(0, Math.min(bounds.width, Math.round(placement.x * zoom)));
		const y = Math.max(0, Math.min(bounds.height, Math.round(placement.y * zoom)));
		const width = Math.max(0, Math.min(bounds.width - x, Math.round(placement.width * zoom)));
		const height = Math.max(0, Math.min(bounds.height - y, Math.round(placement.height * zoom)));
		native.container.setBounds({
			x,
			y,
			width,
			height
		});
		native.view.setBounds({
			x: 0,
			y: 0,
			width,
			height
		});
		window.contentView.addChildView(native.container, placement.background ? 0 : void 0);
		native.container.setVisible(width > 0 && height > 0 && (placement.visible || placement.background));
	}
	async command(renderer, id, method, params, deadline) {
		const native = this.native(renderer, id);
		if (native.slot === void 0) return refuse("BROWSER_SLOT_UNAVAILABLE");
		this.slot(renderer, native.slot);
		if (typeof method !== "string" || !methods.has(method)) return refuse("BROWSER_COMMAND_DENIED");
		const input = params === void 0 ? {} : record$5(params);
		if (method === "DshBrowser.setZoomFactor") {
			if (typeof input.factor !== "number" || !Number.isFinite(input.factor) || input.factor < 0.5 || input.factor > 3) return refuse("BROWSER_COMMAND_DENIED");
			native.view.webContents.setZoomFactor(input.factor);
			return { factor: input.factor };
		}
		if (method === "DshBrowser.findInPage") return this.findInPage(native, input);
		if (method === "DshBrowser.stopFindInPage") {
			native.view.webContents.stopFindInPage("clearSelection");
			return {};
		}
		if (method === "DshBrowser.armCredentialCapture") return this.armCredentialCapture(native, input);
		if (method === "DshBrowser.pollCredentialCapture") return this.pollCredentialCapture(native);
		if (method === "DshBrowser.disarmCredentialCapture") {
			this.clearCredentialCapture(native);
			return {};
		}
		if (method === "DshBrowser.armAutofill") return this.armAutofill(native, input);
		if (method === "DshBrowser.pollAutofill") return this.pollAutofill(native);
		if (method === "DshBrowser.disarmAutofill") {
			this.clearAutofill(native);
			return {};
		}
		if (method === "Storage.setCookies" && (!Array.isArray(input.cookies) || Object.keys(input).some((key) => key !== "cookies"))) return refuse("BROWSER_COMMAND_DENIED");
		if (method === "Page.createIsolatedWorld" && input.grantUniveralAccess === true) return refuse("BROWSER_COMMAND_DENIED");
		if (method === "Page.navigate" && (typeof input.url !== "string" || !this.policy.allowedNavigation(input.url))) return refuse("BROWSER_URL_DENIED");
		if (native.state.stage !== "document" && !documentIndependentMethods.has(method)) return refuse("BROWSER_DOCUMENT_UNACKNOWLEDGED");
		const expectedGeneration = documentIndependentMethods.has(method) ? void 0 : native.generation;
		try {
			const result = await this.send(native, method === "Storage.setCookies" ? "Network.setCookies" : method, input, expectedGeneration, deadline);
			if (method === "Storage.setCookies") await this.policy.reconcilePersistent();
			else if (method === "Runtime.evaluate") void this.policy.reconcilePersistent().catch(() => {
				console.error("Sidebar cookie reconciliation failed");
			});
			return result;
		} catch (error) {
			// A caller-budget timeout is recoverable quarantine material, not proof that the
			// guest is gone. The provider owns termination, probe, and tab failure state;
			// destroying the native lease here races that recovery and turns the next command
			// into a stale handle. Re-throw the original coded error to the caller.
			throw error;
		}
	}
	clearCredentialCapture(native) {
		if (native.credentialCapture === void 0) return;
		clearTimeout(native.credentialCapture.timer);
		native.credentialCapture = void 0;
	}
	async ensureCredentialNetwork(native) {
		if (native.credentialNetworkEnabled === true) return;
		await this.send(native, "Network.enable", { maxResourceBufferSize: 0, maxTotalBufferSize: 0 });
		native.credentialNetworkEnabled = true;
	}
	forwardCredentialNetwork(native, params) {
		const request = params?.request;
		const mainFrameId = native.autofillMainFrameId ?? native.state.frameId;
		if (typeof params?.frameId === "string" && typeof mainFrameId === "string" && params.frameId !== mainFrameId) return;
		const requestMethod = String(request?.method ?? "GET").toUpperCase();
		const headers = request?.headers ?? {};
		const contentType = String(headers["Content-Type"] ?? headers["content-type"] ?? "");
		if (!["POST", "PUT", "PATCH"].includes(requestMethod)) return;
		const deliver = body => {
			if (typeof body !== "string" || native.autofillContextId === void 0) return;
			const bounded = body.slice(0, 65536);
			const contextId = native.autofillContextId;
			if (native.autofill !== void 0) {
				const message = { kind: "network", token: native.autofill.token, method: requestMethod, body: bounded, contentType };
				const expression = `window.__dshAutofillDeliver && window.__dshAutofillDeliver(${JSON.stringify(JSON.stringify(message))})`;
				this.send(native, "Runtime.evaluate", { expression, returnByValue: true, contextId }).catch(() => {});
			}
			if (native.credentialCapture !== void 0) {
				const expression = `window.__dshCredentialCaptureNetwork && window.__dshCredentialCaptureNetwork(${JSON.stringify(requestMethod)},${JSON.stringify(bounded)},${JSON.stringify(contentType)})`;
				this.send(native, "Runtime.evaluate", { expression, returnByValue: true, contextId }).catch(() => {});
			}
		};
		if (typeof request?.postData === "string") {
			deliver(request.postData);
			return;
		}
		if (request?.hasPostData === true && typeof params?.requestId === "string") {
			this.send(native, "Network.getRequestPostData", { requestId: params.requestId }).then(result => {
				deliver(typeof result?.postData === "string" ? result.postData : "");
			}).catch(() => { deliver(""); });
			return;
		}
		deliver("");
	}
	credentialDebuggerMessage(native, method, params) {
		if (method === "Network.requestWillBeSent") {
			this.forwardCredentialNetwork(native, params);
			return;
		}
		if (method === "Page.frameNavigated" && typeof params?.frame?.id === "string" && params.frame.parentId === void 0) {
			// Runtime events are ordered on this channel: submission binding calls that
			// preceded the commit have already been accepted here. Retire the old world
			// only now, so Electron's earlier did-start-navigation cannot race them away.
			native.autofillContextId = void 0;
			native.autofillWorldFrameId = void 0;
			native.autofillMainFrameId = params.frame.id;
			return;
		}
		if (method === "Runtime.executionContextCreated" && params?.context?.name === AUTOFILL_WORLD) {
			const context = params.context;
			const frameId = context.auxData?.frameId;
			const mainFrameId = native.autofillMainFrameId ?? native.state.frameId;
			if (Number.isSafeInteger(context.id) && typeof frameId === "string" && frameId === mainFrameId) {
				native.autofillContextId = Number(context.id);
				if (typeof frameId === "string") native.autofillWorldFrameId = frameId;
				if (native.autofill !== void 0) {
					this.send(native, "Runtime.evaluate", { expression: `window.__dshAutofillRotate && window.__dshAutofillRotate(${JSON.stringify(native.autofill.token)})`, returnByValue: true, contextId: native.autofillContextId }).catch(() => {});
					this.send(native, "Runtime.evaluate", { expression: native.autofill.source, returnByValue: true, contextId: native.autofillContextId }).catch(() => {});
				}
				if (native.credentialCapture !== void 0) {
					this.send(native, "Runtime.evaluate", { expression: credentialCaptureScript(native.credentialCapture.token), returnByValue: true, contextId: native.autofillContextId }).catch(() => {});
				}
			}
			return;
		}
		if (method === "Runtime.bindingCalled" && params?.name === "__dshBrowserAutofill") {
			this.autofillBindingMessage(native, params);
			return;
		}
		const capture = native.credentialCapture;
		if (capture === void 0 || method !== "Runtime.bindingCalled" || params?.name !== "__dshBrowserCredentialCapture") return;
		if (!Number.isSafeInteger(params.executionContextId) || Number(params.executionContextId) !== native.autofillContextId) return;
		const candidate = validCredentialPayload(params.payload, capture, native);
		if (candidate !== undefined) capture.candidate = candidate;
	}
	autofillBindingMessage(native, params) {
		const autofill = native.autofill;
		if (autofill === void 0) return;
		const value = params?.payload;
		if (typeof value !== "string" || value.length > 65536) return;
		let payload;
		try { payload = JSON.parse(value); } catch (_error) { return; }
		if (typeof payload !== "object" || payload === null || Array.isArray(payload) || payload.token !== autofill.token) return;
		if (!Number.isSafeInteger(params.executionContextId) || Number(params.executionContextId) !== native.autofillContextId) return;
		if (typeof payload.kind !== "string" || payload.kind.length > 64) return;
		if (payload.kind === "fill") {
			if (payload.userGesture !== true || typeof native.userGestureAt !== "number" || Date.now() - native.userGestureAt > AUTOFILL_GESTURE_WINDOW_MS) return;
			native.userGestureAt = 0;
		}
		autofill.events.push({ ...payload, contextId: Number(params.executionContextId) });
		if (autofill.events.length > 100) autofill.events.splice(0, autofill.events.length - 100);
	}
	clearAutofill(native) {
		if (native.autofill === void 0) return;
		clearTimeout(native.autofill.timer);
		native.autofill = void 0;
	}
	async ensureAutofillWorld(native) {
		const frameId = native.state.frameId;
		if (typeof frameId !== "string") return;
		if (native.autofillContextId !== void 0 && native.autofillWorldFrameId === frameId) return;
		const created = await this.send(native, "Page.createIsolatedWorld", { frameId, worldName: AUTOFILL_WORLD });
		if (Number.isSafeInteger(created?.executionContextId)) {
			native.autofillContextId = Number(created.executionContextId);
			native.autofillWorldFrameId = frameId;
		}
	}
	async installAutofill(native, autofill) {
		const debugger_ = native.view.webContents.debugger;
		if (native.credentialCaptureListener === void 0) {
			native.credentialCaptureListener = (_event, method, params) => this.credentialDebuggerMessage(native, method, params);
			debugger_.on("message", native.credentialCaptureListener);
		}
		await this.send(native, "Page.enable");
		await this.send(native, "Runtime.enable");
		await this.ensureCredentialNetwork(native);
		if (native.autofillBindingInstalled !== true) {
			await this.send(native, "Runtime.addBinding", { name: "__dshBrowserAutofill", executionContextName: AUTOFILL_WORLD });
			native.autofillBindingInstalled = true;
		}
		if (native.autofillScriptSource !== autofill.source) {
			const added = await this.send(native, "Page.addScriptToEvaluateOnNewDocument", { source: autofill.source, worldName: AUTOFILL_WORLD });
			if (typeof added?.identifier === "string") {
				const previous = native.autofillScriptIdentifier;
				native.autofillScriptIdentifier = added.identifier;
				native.autofillScriptSource = autofill.source;
				if (typeof previous === "string" && previous !== added.identifier) await this.send(native, "Page.removeScriptToEvaluateOnNewDocument", { identifier: previous }).catch(() => {});
			}
		}
		await this.ensureAutofillWorld(native);
		if (native.autofillContextId !== void 0) {
			await this.send(native, "Runtime.evaluate", { expression: `window.__dshAutofillRotate && window.__dshAutofillRotate(${JSON.stringify(autofill.token)})`, returnByValue: true, contextId: native.autofillContextId });
			await this.send(native, "Runtime.evaluate", { expression: autofill.source, returnByValue: true, contextId: native.autofillContextId });
		}
	}
	scheduleAutofillExpiry(native, autofill, maxWaitMs) {
		clearTimeout(autofill.timer);
		autofill.expiresAt = Date.now() + maxWaitMs;
		autofill.timer = setTimeout(() => {
			if (native.autofill === autofill) this.clearAutofill(native);
		}, maxWaitMs);
		if (typeof autofill.timer.unref === "function") autofill.timer.unref();
	}
	async armAutofill(native, input) {
		const source = input.source;
		if (typeof source !== "string" || source.length === 0 || source.length > 200000) return refuse("BROWSER_COMMAND_DENIED");
		const token = input.token;
		if (typeof token !== "string" || token.length === 0 || token.length > 128) return refuse("BROWSER_COMMAND_DENIED");
		const requested = Number(input.maxWaitMs);
		const maxWaitMs = Number.isFinite(requested) ? Math.max(1000, Math.min(600000, requested)) : 120000;
		let autofill = native.autofill;
		if (autofill !== void 0 && autofill.expiresAt > Date.now() && autofill.source === source && autofill.token === token) {
			this.scheduleAutofillExpiry(native, autofill, maxWaitMs);
			await this.installAutofill(native, autofill);
			return { armed: true, expiresAt: autofill.expiresAt };
		}
		this.clearAutofill(native);
		autofill = { source, token, events: [], expiresAt: 0, timer: setTimeout(() => {}, 0) };
		clearTimeout(autofill.timer);
		this.scheduleAutofillExpiry(native, autofill, maxWaitMs);
		native.autofill = autofill;
		try {
			await this.installAutofill(native, autofill);
		} catch (error) {
			// A navigation can interrupt installation after Page.addScriptToEvaluateOnNewDocument
			// has already succeeded. Keeping the armed state is what makes that partial install
			// safe to retry: pre-commit emission still matches the token and is queued, while the
			// next arm attempt completes the missing world/context evaluation instead of starting
			// over with events silently dropped.
			throw error;
		}
		return { armed: true, expiresAt: autofill.expiresAt };
	}
	pollAutofill(native) {
		const autofill = native.autofill;
		if (autofill === void 0 || autofill.expiresAt <= Date.now()) {
			this.clearAutofill(native);
			return {};
		}
		const events = autofill.events;
		autofill.events = [];
		return events.length === 0 ? {} : { events };
	}
	async installCredentialCapture(native, capture) {
		const debugger_ = native.view.webContents.debugger;
		if (native.credentialCaptureListener === void 0) {
			native.credentialCaptureListener = (_event, method, params) => this.credentialDebuggerMessage(native, method, params);
			debugger_.on("message", native.credentialCaptureListener);
		}
		await this.send(native, "Page.enable");
		await this.send(native, "Runtime.enable");
		await this.ensureCredentialNetwork(native);
		if (native.credentialBindingInstalled !== true) {
			await this.send(native, "Runtime.addBinding", { name: "__dshBrowserCredentialCapture", executionContextName: AUTOFILL_WORLD });
			native.credentialBindingInstalled = true;
		}
		const source = credentialCaptureScript(capture.token);
		if (native.credentialCaptureScriptSource !== source) {
			const added = await this.send(native, "Page.addScriptToEvaluateOnNewDocument", { source, worldName: AUTOFILL_WORLD });
			if (typeof added?.identifier === "string") {
				const previous = native.credentialCaptureScriptIdentifier;
				native.credentialCaptureScriptIdentifier = added.identifier;
				native.credentialCaptureScriptSource = source;
				if (typeof previous === "string" && previous !== added.identifier) await this.send(native, "Page.removeScriptToEvaluateOnNewDocument", { identifier: previous }).catch(() => {});
			}
		}
		await this.ensureAutofillWorld(native);
		if (native.autofillContextId !== void 0) await this.send(native, "Runtime.evaluate", { expression: source, returnByValue: true, contextId: native.autofillContextId });
	}
	scheduleCredentialCaptureExpiry(native, capture, maxWaitMs) {
		clearTimeout(capture.timer);
		capture.expiresAt = Date.now() + maxWaitMs;
		capture.timer = setTimeout(() => {
			if (native.credentialCapture === capture) this.clearCredentialCapture(native);
		}, maxWaitMs);
		if (typeof capture.timer.unref === "function") capture.timer.unref();
	}
	async armCredentialCapture(native, input) {
		const requested = Number(input.maxWaitMs);
		const maxWaitMs = Number.isFinite(requested) ? Math.max(1000, Math.min(600000, requested)) : 120000;
		let capture = native.credentialCapture;
		if (capture !== void 0 && capture.expiresAt > Date.now()) {
			this.scheduleCredentialCaptureExpiry(native, capture, maxWaitMs);
			await this.installCredentialCapture(native, capture);
			return { armed: true, expiresAt: capture.expiresAt };
		}
		this.clearCredentialCapture(native);
		capture = { token: native.credentialCaptureToken ??= randomUUID(), expiresAt: 0, timer: setTimeout(() => {}, 0) };
		clearTimeout(capture.timer);
		this.scheduleCredentialCaptureExpiry(native, capture, maxWaitMs);
		native.credentialCapture = capture;
		try {
			await this.installCredentialCapture(native, capture);
		} catch (error) {
			// Installation is retryable and can be partially complete around a navigation: the
			// persistent document script may already be installed even when the final in-context
			// evaluation failed. Keep the armed state so those events still validate against the
			// same token instead of being dropped before the caller's retry completes installation.
			throw error;
		}
		return { armed: true, expiresAt: capture.expiresAt };
	}
	pollCredentialCapture(native) {
		const capture = native.credentialCapture;
		if (capture === void 0 || capture.expiresAt <= Date.now()) {
			this.clearCredentialCapture(native);
			return {};
		}
		const candidate = capture.candidate;
		capture.candidate = void 0;
		return candidate === undefined ? {} : { candidate };
	}
	send(native, method, params = {}, expectedGeneration, deadline) {
		let effect;
		const execute = async () => {
			if (![...this.views.values()].includes(native) || native.view.webContents.isDestroyed()) return refuse("BROWSER_GUEST_CLOSED");
			if (expectedGeneration !== void 0 && (native.generation !== expectedGeneration || native.state.stage !== "document")) return refuse("BROWSER_DOCUMENT_UNACKNOWLEDGED");
			if (Number.isFinite(deadline) && Date.now() >= deadline) throw new DesktopNativeViewError("BROWSER_DOCUMENT_TIMEOUT");
			if (native.rendererPrime !== undefined) await native.rendererPrime;
			const debugger_ = native.view.webContents.debugger;
			if (!debugger_.isAttached()) debugger_.attach("1.3");
			const running = debugger_.sendCommand(method, params);
			effect = running.catch(() => {});
			const timeoutMs = Number.isFinite(deadline) ? Math.max(1, deadline - Date.now() + 1000) : 15e3;
			let timer;
			try {
				return await Promise.race([running, new Promise((_resolve, reject) => {
					timer = setTimeout(() => {
						reject(new DesktopNativeViewError("BROWSER_DOCUMENT_TIMEOUT"));
					}, timeoutMs);
				})]);
			} finally {
				clearTimeout(timer);
			}
		};
		if (method === "Runtime.terminateExecution" || method === "Page.stopLoading") {
			// Page.stopLoading must reach Chromium even while Page.navigate is still
			// waiting on a slow document response. Normal commands are ordered behind
			// that pending navigation, so a Stop click could never cancel the request
			// that is holding the queue. Send the stop directly, then release the queue
			// so work issued after the cancel is not blocked by the abandoned navigate.
			return execute().then((result) => {
				native.queue = Promise.resolve();
				return result;
			});
		}
		const pending = native.queue.then(execute);
		// Preserve command ordering for mutating commands after a timeout. The exception is a
		// read-only frame-tree probe: an orphaned Page.getFrameTree is optional receipt data and
		// must not block every later action on the page. Quarantine clears the queue explicitly
		// by successfully sending Runtime.terminateExecution (which bypasses this queue).
		native.queue = pending.catch((error) => {
			if (method === "Page.getFrameTree" && error instanceof DesktopNativeViewError && error.code === "BROWSER_DOCUMENT_TIMEOUT") return;
			return effect;
		});
		return pending;
	}
	/** Run one Electron find session and resolve with its final match counts. */
	findInPage(native, input) {
		const query = input.query;
		if (typeof query !== "string" || query.length === 0 || query.length > 500) return refuse("BROWSER_COMMAND_DENIED");
		const forward = input.forward !== false;
		const findNext = input.findNext === true;
		const options = { forward, ...findNext ? { findNext: true } : {} };
		return new Promise((resolve) => {
			let requestId = 0;
			let timer;
			const pending = {
				latest: { matches: 0, active: 0 },
				finish: (value) => {
					clearTimeout(timer);
					if (native.findRequests?.get(requestId) === pending) native.findRequests.delete(requestId);
					resolve(value);
				}
			};
			timer = setTimeout(() => pending.finish(pending.latest), 3000);
			if (typeof timer?.unref === "function") timer.unref();
			native.findRequests ??= new Map();
			try {
				requestId = native.view.webContents.findInPage(query, options);
			} catch {
				pending.finish({ matches: 0, active: 0 });
				return;
			}
			if (!Number.isFinite(requestId) || requestId <= 0) {
				pending.finish({ matches: 0, active: 0 });
				return;
			}
			native.findRequests.set(requestId, pending);
		});
	}
	/** Fold one Electron found-in-page event into the owning command. */
	noteFindResult(native, result) {
		const pending = native.findRequests?.get(result?.requestId);
		if (pending === void 0) return;
		const matches = typeof result.matches === "number" && Number.isFinite(result.matches) ? Math.max(0, Math.floor(result.matches)) : pending.latest.matches;
		const activeRaw = typeof result.activeMatchOrdinal === "number" && Number.isFinite(result.activeMatchOrdinal) ? Math.max(0, Math.floor(result.activeMatchOrdinal)) : pending.latest.active;
		pending.latest = { matches, active: Math.min(activeRaw, matches) };
		if (result.finalUpdate !== false) pending.finish(pending.latest);
	}
	clearFindRequests(native) {
		const requests = native.findRequests;
		if (requests === void 0) return;
		native.findRequests = void 0;
		for (const pending of requests.values()) pending.finish({ matches: 0, active: 0 });
	}
	async release(renderer, id) {
		if (typeof id !== "string") return refuse("BROWSER_GUEST_CLOSED");
		const native = this.views.get(id);
		if (native === void 0) {
			const pending = this.releasing.get(id);
			if (pending !== void 0 && pending.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
			return;
		}
		if (native.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		this.views.delete(id);
		this.clearCredentialCapture(native);
		this.clearAutofill(native);
		this.clearFindRequests(native);
		this.endChild(id, "BROWSER_GUEST_CLOSED");
		const children = this.closeChildren(renderer, id);
		clearTimeout(native.documentTimer);
		this.detach(native);
		if (native.slot !== void 0) this.slots.delete(native.slot);
		// Logical closure must not wait for renderer teardown.
		this.publish(id, native, {
			stage: "closed",
			generation: native.generation
		});
		const completion = Promise.resolve().then(async () => {
			await children;
			await this.policy.release(renderer, native.reservation);
		}).catch((error) => {
			console.error(error);
		}).finally(() => {
			this.releasing.delete(id);
		});
		this.releasing.set(id, {
			renderer,
			completion
		});
	}
	/** Trusted main extensions can enumerate only admitted native surfaces of the primary window. */
	snapshot() {
		const renderer = this.window()?.webContents;
		return [...this.views].filter(([, native]) => native.renderer === renderer && native.slot !== void 0).map(([lease, native]) => ({
			scope: native.scope,
			lease,
			state: { ...native.state },
			url: native.view.webContents.getURL(),
			title: native.view.webContents.getTitle()
		}));
	}
	/** Release only the lease bound to this canonical scope. */
	async scopedRelease(scope, lease) {
		const renderer = this.window()?.webContents;
		if (renderer === void 0) return refuse("BROWSER_NATIVE_SURFACE_UNAVAILABLE");
		const native = this.views.get(lease);
		if (native === void 0) return;
		if (native.scope !== tab(scope).wire || native.renderer !== renderer) return refuse("BROWSER_OWNER_UNKNOWN");
		await this.release(renderer, lease);
	}
	/** Download through the same scoped guest session and its network policy. */
	async scopedFetch(scope, lease, url, signal) {
		const renderer = this.window()?.webContents;
		if (renderer === void 0) return refuse("BROWSER_NATIVE_SURFACE_UNAVAILABLE");
		const native = this.native(renderer, lease);
		if (native.scope !== tab(scope).wire) return refuse("BROWSER_OWNER_UNKNOWN");
		if (!this.policy.allowedNavigation(url)) return refuse("BROWSER_URL_DENIED");
		const response = await native.view.webContents.session.fetch(url, {
			credentials: "include",
			signal
		});
		await this.policy.reconcilePersistent();
		return response;
	}
	/** Resolve the scoped binding again at dispatch, rather than exposing Electron guests. */
	async scopedCommand(scope, lease, method, params, deadline) {
		const renderer = this.window()?.webContents;
		if (renderer === void 0) return refuse("BROWSER_NATIVE_SURFACE_UNAVAILABLE");
		if (this.native(renderer, lease).scope !== tab(scope).wire) return refuse("BROWSER_OWNER_UNKNOWN");
		return this.command(renderer, lease, method, params, deadline);
	}
	detach(native) {
		const window = this.window();
		if (window !== void 0 && !window.isDestroyed()) window.contentView.removeChildView(native.container);
	}
	async revoke(renderer, id) {
		if (typeof id !== "string" || !this.slots.has(id)) return;
		const slot = this.slot(renderer, id);
		this.slots.delete(id);
		for (const [lease, native] of this.views) if (native.renderer === renderer && native.scope === slot.scope) await this.release(renderer, lease);
	}
	/** Revoke admissions before releasing native objects on owner navigation or death. */
	bind(window) {
		const renderer = window.webContents;
		const revoke = () => {
			for (const [id, admission] of this.admissions) if (admission.renderer === renderer) this.admissions.delete(id);
			for (const [id, slot] of this.slots) if (slot.renderer === renderer) this.slots.delete(id);
			for (const [id, native] of this.views) if (native.renderer === renderer) this.release(renderer, id).catch((error) => console.error(error));
		};
		renderer.on("did-start-navigation", (_event, _url, inPlace, mainFrame) => {
			if (mainFrame && !inPlace) revoke();
		});
		renderer.on("render-process-gone", revoke);
		renderer.once("destroyed", revoke);
	}
};


function validRenderer(api, event) {
	try {
		if (typeof api?.assertProductSender === "function") {
			api.assertProductSender(event);
			return true;
		}
		if (typeof api?.isPrimaryFrame === "function") return api.isPrimaryFrame(event.sender) === true;
	} catch (_error) {}
	return false;
}

function envelope(error) {
	return {
		ok: false,
		code: error?.code === undefined ? "BROWSER_NATIVE_SURFACE_UNAVAILABLE" : String(error.code),
		message: String(error?.message ?? error)
	};
}

/**
 * Start the plugin-owned native Sidebar runtime inside Electron main.
 *
 * The host patch is deliberately only a loader plus capability pass-through. Everything here can
 * evolve with the plugin package: native view leases, persistent partitions and cookie checkpoints,
 * credential capture, recovery queueing and shutdown behavior.
 */
export function startNativeHostRuntime(api) {
	app = api?.app ?? electronApp;
	ipcMain = api?.ipcMain ?? electronIpcMain;
	session = api?.session ?? electronSession;
	View = api?.View ?? ElectronView;
	WebContentsView = api?.WebContentsView ?? ElectronWebContentsView;
	const browserGuests = new DesktopBrowserGuests(api?.hostUrl ?? (() => void 0), api?.dshHome);
	const nativeViews = new DesktopNativeViews(() => api?.mainWindow?.(), browserGuests);
	let boundWindow;
	const bind = () => {
		const window = api?.mainWindow?.();
		if (window === void 0 || window.isDestroyed() || boundWindow === window) return;
		boundWindow = window;
		browserGuests.bind(window, (guest, name) => api?.attachGuest?.(window, guest, name));
		nativeViews.bind(window);
	};
	app.on("browser-window-created", bind);
	bind();

	const unwrapNativeAnswer = answer => {
		if (answer?.ok === true) return answer.result;
		throw new HarnessError(typeof answer?.message === "string" ? answer.message : "Native Sidebar operation failed", typeof answer?.code === "string" ? answer.code : "BROWSER_NATIVE_SURFACE_UNAVAILABLE");
	};
	const handlers = new Map([
		["dsh-browser:nativeViews.request", async (event, request) => unwrapNativeAnswer(await nativeViews.request(event.sender, request))],
		["dsh-browser:browser.acquire", async (event, input) => {
			const request = typeof input === "object" && input !== null ? input : {};
			if (request.persistent === true) await browserGuests.preparePersistent();
			return browserGuests.acquire(event.sender, request.workspace, request.persistent === true);
		}],
		["dsh-browser:browser.release", (event, input) => {
			const request = typeof input === "object" && input !== null ? input : {};
			return browserGuests.release(event.sender, request.lease);
		}],
	]);
	const invokeChannel = "dsh-browser:invoke";
	const invoke = async (event, input) => {
		try {
			if (!validRenderer(api, event)) throw new HarnessError("Desktop plugin IPC sender is not the primary application frame", "BROWSER_COMMAND_DENIED");
			if (typeof input !== "object" || input === null || Array.isArray(input)) throw new HarnessError("Desktop plugin IPC request must be an object", "BROWSER_COMMAND_DENIED");
			const channel = input.channel;
			if (typeof channel !== "string" || !channel.startsWith("dsh-browser:") || channel === invokeChannel || channel.length > 256) {
				throw new HarnessError("Desktop plugin IPC channel is outside the dsh-browser namespace", "BROWSER_COMMAND_DENIED");
			}
			const handler = handlers.get(channel);
			if (handler === undefined) throw new HarnessError(`Desktop plugin IPC channel is unavailable: ${channel}`, "BROWSER_COMMAND_DENIED");
			bind();
			return { ok: true, result: await handler(event, input.payload) };
		} catch (error) {
			return envelope(error);
		}
	};
	ipcMain.handle(invokeChannel, invoke);

	let shutdownPromise;
	let shutdownComplete = false;
	const shutdown = () => {
		shutdownPromise ??= (async () => {
			ipcMain.removeHandler(invokeChannel);
			await browserGuests.shutdown().catch(error => console.error(error));
			shutdownComplete = true;
		})();
		return shutdownPromise;
	};
	// Quit confirmation happens in before-quit. Cleanup must wait for will-quit: draining on
	// before-quit would close the plugin IPC surface even when the user cancels that confirmation.
	let quitRecovery;
	const onWillQuit = event => {
		if (shutdownComplete) return;
		event?.preventDefault?.();
		if (quitRecovery !== undefined) return;
		const watchdog = setTimeout(() => app.exit(0), 5e3);
		watchdog.ref?.();
		quitRecovery = shutdown().finally(() => {
			clearTimeout(watchdog);
			app.quit();
		});
	};
	app.on("will-quit", onWillQuit);
	const unsubscribeQuit = () => app.off("will-quit", onWillQuit);

	const capability = {
		protocolVersion: 1,
		snapshot: () => (bind(), nativeViews.snapshot()),
		command: (scope, lease, method, params, deadline) => nativeViews.scopedCommand(scope, lease, method, params, deadline),
		release: (scope, lease) => nativeViews.scopedRelease(scope, lease),
		fetch: (scope, lease, url, signal) => nativeViews.scopedFetch(scope, lease, url, signal)
	};
	return {
		browserGuests: capability,
		nativeViews,
		guests: browserGuests,
		registerChannel(channel, handler) {
			if (typeof channel !== "string" || !channel.startsWith("dsh-browser:") || channel === invokeChannel) throw new Error("plugin IPC channel must use the dsh-browser: namespace");
			if (handlers.has(channel)) throw new Error(`duplicate plugin IPC channel: ${channel}`);
			handlers.set(channel, handler);
			return () => { if (handlers.get(channel) === handler) handlers.delete(channel); };
		},
		async stop() {
			app.off("browser-window-created", bind);
			try {
				await shutdown();
			} finally {
				unsubscribeQuit();
			}
		}
	};
}

export { DesktopBrowserGuests, DesktopNativeViews, SidebarSessionCookies };
