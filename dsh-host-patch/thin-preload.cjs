//#region lib/types/preload-browser.js
/** Origin-gated, namespace-restricted plugin IPC plus the protocol-1 compatibility facade. */
function createDesktopBrowserBridge() {
	const invokeChannel = "dsh-browser:invoke";
	const validChannel = (channel) => typeof channel === "string" && channel.startsWith("dsh-browser:") && channel !== invokeChannel && channel.length <= 256;
	const invokeRaw = (channel, payload) => {
		if (!validChannel(channel)) return Promise.reject(new Error("desktop plugin IPC channel must use the dsh-browser: namespace"));
		return electron.ipcRenderer.invoke(invokeChannel, { channel, payload });
	};
	const on = (channel, listener) => {
		if (!validChannel(channel) || typeof listener !== "function") throw new Error("desktop plugin IPC channel must use the dsh-browser: namespace");
		const handle = (_event, payload) => listener(payload);
		electron.ipcRenderer.on(channel, handle);
		return () => electron.ipcRenderer.off(channel, handle);
	};
	const unpack = (answer) => {
		if (typeof answer === "object" && answer !== null && "ok" in answer) {
			if (answer.ok === true) return answer.result;
			const error = new Error(typeof answer.message === "string" ? answer.message : "Desktop plugin IPC operation failed");
			if (typeof answer.code === "string") error.code = answer.code;
			throw error;
		}
		return answer;
	};
	const invoke = (channel, payload) => invokeRaw(channel, payload).then(unpack);
	const request = (payload) => invoke("dsh-browser:nativeViews.request", payload);
	const nativeListeners = /* @__PURE__ */ new Map();
	on("dsh-browser:native-view-state", (input) => {
		if (typeof input !== "object" || input === null || !("lease" in input) || typeof input.lease !== "string" || !("state" in input) || typeof input.state !== "object" || input.state === null) return;
		const state = input.state;
		if (!("stage" in state) || !["attached", "document", "closed", "failed"].includes(String(state.stage)) || !("generation" in state) || typeof state.generation !== "string" || state.generation.length === 0 || state.stage === "document" && (!("frameId" in state) || typeof state.frameId !== "string" || !("loaderId" in state) || typeof state.loaderId !== "string") || state.stage === "failed" && (!("code" in state) || typeof state.code !== "string")) return;
		const lease = input.lease;
		for (const listener of [...nativeListeners.get(lease) ?? []]) try {
			listener(state);
		} catch (error) {
			console.error("Desktop native view listener failed", error);
		}
		if (state.stage === "closed") nativeListeners.delete(lease);
	});
	const created = /* @__PURE__ */ new Map();
	const closed = /* @__PURE__ */ new Map();
	on("dsh-browser:native-child-event", (input) => {
		if (typeof input !== "object" || input === null || !("parent" in input) || typeof input.parent !== "string" || !("type" in input) || !("child" in input)) return;
		if (input.type !== "created" && input.type !== "closed") return;
		const child = input.child;
		if (typeof child !== "object" || child === null || !["request", "opener", "child", "lease", "target", "url", "disposition"].every((key) => key in child && typeof Reflect.get(child, key) === "string")) return;
		if (child.opener !== input.parent) return;
		const registry = input.type === "created" ? created : closed;
		for (const listener of [...registry.get(input.parent) ?? []]) try {
			listener(child);
		} catch (error) {
			console.error("Native child listener failed", error);
		}
	});
	const subscribe = (registry, parent, listener) => {
		let listeners = registry.get(parent);
		if (listeners === void 0) {
			listeners = /* @__PURE__ */ new Set();
			registry.set(parent, listeners);
		}
		listeners.add(listener);
		return () => {
			listeners.delete(listener);
			if (listeners.size === 0 && registry.get(parent) === listeners) registry.delete(parent);
		};
	};
	const nativeViews = {
		protocolVersion: 1,
		persistentSession: true,
		slots: {
			enter: (owner) => request({ op: "enter", owner }),
			leave: (admission) => request({ op: "leave", admission }),
			register: (admission, scope) => request({ op: "register", admission, scope }),
			update: (slot, placement) => request({ op: "update", slot, placement }),
			revoke: (slot) => request({ op: "revoke", slot })
		},
		acquire: (scope, workspace, persistent) => request({ op: "acquire", scope, workspace, persistent }),
		attach: (lease, slot) => request({ op: "attach", lease, slot }),
		command: (lease, method, params) => request({ op: "command", lease, method, params }),
		release: (lease) => request({ op: "release", lease }),
		onState(lease, listener) {
			let callbacks = nativeListeners.get(lease);
			if (callbacks === void 0) {
				callbacks = /* @__PURE__ */ new Set();
				nativeListeners.set(lease, callbacks);
			}
			callbacks.add(listener);
			return () => {
				callbacks.delete(listener);
				if (callbacks.size === 0 && nativeListeners.get(lease) === callbacks) nativeListeners.delete(lease);
			};
		}
	};
	const childTabs = {
		protocolVersion: 2,
		async registerOwner(parent, slot) {
			const token = await request({ op: "child-register", parent, slot });
			let active = true;
			return () => {
				if (!active) return;
				active = false;
				request({ op: "child-unregister", parent, token }).catch((error) => console.error("Native child owner release failed", error));
			};
		},
		onCreated: (parent, listener) => subscribe(created, parent, listener),
		onClosed: (parent, listener) => subscribe(closed, parent, listener),
		adopt: (requestId, slot) => request({ op: "child-adopt", request: requestId, slot })
	};
	const listeners = /* @__PURE__ */ new Map();
	on("dsh-browser:browser-open-requested", (request) => {
		if (typeof request !== "object" || request === null || !("lease" in request) || !("url" in request) || typeof request.lease !== "string" || typeof request.url !== "string") return;
		const callbacks = listeners.get(request.lease);
		if (callbacks === void 0) return;
		for (const callback of [...callbacks]) try {
			callback(request.url);
		} catch (error) {
			console.error("Desktop browser link handler failed", error);
		}
	});
	return {
		pluginBridge: { revision: 1, thinBootstrap: "dsh-browser generic plugin IPC revision 1", invoke, on },
		childTabs,
		nativeViews,
		persistentSession: true,
		acquire: (workspace, persistent) => invoke("dsh-browser:browser.acquire", { workspace, persistent }),
		release: (lease) => invoke("dsh-browser:browser.release", { lease }),
		onOpenRequested(lease, listener) {
			let callbacks = listeners.get(lease);
			if (callbacks === void 0) {
				callbacks = /* @__PURE__ */ new Set();
				listeners.set(lease, callbacks);
			}
			callbacks.add(listener);
			return () => {
				callbacks.delete(listener);
				if (callbacks.size === 0 && listeners.get(lease) === callbacks) listeners.delete(lease);
			};
		}
	};
}
//#endregion
