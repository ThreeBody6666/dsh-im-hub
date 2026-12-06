// dsh-im-hub — turn a DeepSeek Harness (dsh) agent into an IM assistant.
//
// This is a dsh *bundle* plugin: package.json declares `dsh.bundle.patch` →
// ./cordis.patch.yml, which inserts the `im-hub` row into the profile's
// Cordis loader tree. When enabled (see the patch file), this plugin mounts
// one or more IM adapters (Feishu / Lark / WeCom / Telegram / mock), bridges
// inbound chat messages into dsh agents, and relays the agent's replies back
// to the chat.
//
// The driving pattern mirrors @deepseek-ai/dsh-headless: create an agent
// through the core registry (`ctx.agents`), followup a user message, wait for
// quiescence, and read the assistant text back from the session log. Unlike
// headless, the bridge keeps agents alive per chat so multi-turn conversations
// retain context, and it streams the session events to the IM side.
//
// Configuration (dsh >= 0.2)
// --------------------------
// Configuration is the plugin's own `Config` entry in the profile patch. Every
// leaf is declared `.volatile()`, so dsh-settings exposes it as an editable
// form identified by this plugin's *profile entry id*, secrets keep their
// `role('secret')` redaction, and writes persist through the active profile's
// Cordis patch. A volatile field parses into a stable reference whose value is
// read with `.get()` — the reference stays valid across updates, so this
// module never caches a value: it unwraps the whole config on every read.
//
// The pre-0.2 model (a registered `dsh-settings` namespace + a hand-written
// browser card built on `@deepseek-ai/dsh-client-runtime`) is gone upstream:
// `settingsNamespace` no longer exists and neither does that client runtime.
// The browser half was therefore dropped; the auto-generated settings form
// replaces it.

import z from '@deepseek-ai/schemastery';
import { Bridge } from './bridge.js';

/** Stable Cordis plugin name (row id in the bundle patch). */
export const name = 'dsh-im-hub';

/**
 * Core services the bridge needs before it can drive turns. `loader` is
 * awaited at start so the whole tree is mounted before the first message.
 */
export const inject = ['agentDefaultModel', 'agents', 'sessions', 'loader'];

/**
 * Settings namespace this plugin used to own. Kept as a plain string for
 * importers; dsh >= 0.2 identifies the plugin by its profile entry id instead.
 */
export const SETTINGS_NAMESPACE = 'im-hub';

/** Configuration schema (validated by the Cordis loader). */
export const Config = z.object({
	/** Master switch: when false the whole IM gateway stays dormant. */
	enabled: z.boolean().default(true).volatile(),
	adapters: z.object({
		telegram: z.object({
			enabled: z.boolean().default(false).volatile(),
			/** Bot token from BotFather: `123456:ABC-DEF...` */
			token: z.string().role('secret').default('').volatile(),
			/** Numeric user ids allowed to talk to the bot; empty = everyone. */
			allowedUserIds: z.array(z.number()).default([]).volatile(),
			/** getUpdates long-poll timeout, seconds. */
			timeoutSeconds: z.number().default(50).volatile(),
			/** Poll gap after a timeout/error, ms. */
			pollIntervalMs: z.number().default(500).volatile()
		}).default({}),
		feishu: z.object({
			enabled: z.boolean().default(false).volatile(),
			/** App id of a Feishu/Lark custom app with the message-receive event subscribed. */
			appId: z.string().default('').volatile(),
			appSecret: z.string().role('secret').default('').volatile(),
			/**
			 * `websocket` = official long connection (no public endpoint needed).
			 * `webhook` = HTTP callback (needs a public URL; server binds on
			 * http.host/http.port under config.webhookPath).
			 */
			mode: z.union(['websocket', 'webhook']).default('websocket').volatile(),
			webhookPath: z.string().default('/feishu').volatile(),
			/** Webhook challenge / event verification token. */
			verificationToken: z.string().default('').volatile(),
			/** Open ids allowed to talk to the bot; empty = everyone. */
			allowedUserIds: z.array(z.string()).default([]).volatile()
		}).default({}),
		lark: z.object({
			/** International edition of the same open platform (open.larksuite.com). */
			enabled: z.boolean().default(false).volatile(),
			/** App id of a Lark custom app with the message-receive event subscribed. */
			appId: z.string().default('').volatile(),
			appSecret: z.string().role('secret').default('').volatile(),
			/**
			 * `websocket` = official long connection (no public endpoint needed).
			 * `webhook` = HTTP callback (needs a public URL; server binds on
			 * http.host/http.port under config.webhookPath).
			 */
			mode: z.union(['websocket', 'webhook']).default('websocket').volatile(),
			webhookPath: z.string().default('/lark').volatile(),
			/** Webhook challenge / event verification token. */
			verificationToken: z.string().default('').volatile(),
			/** Open ids allowed to talk to the bot; empty = everyone. */
			allowedUserIds: z.array(z.string()).default([]).volatile()
		}).default({}),
		wecom: z.object({
			enabled: z.boolean().default(false).volatile(),
			/** Corp id (企业ID). */
			corpId: z.string().default('').volatile(),
			/** Secret of the app used to send messages (应用的Secret). */
			corpSecret: z.string().role('secret').default('').volatile(),
			/** Agent id of that app. */
			agentId: z.string().default('').volatile(),
			/** Callback Token configured in WeCom admin console (接收消息服务器配置). */
			token: z.string().role('secret').default('').volatile(),
			/** Callback EncodingAESKey (43 chars). */
			encodingAesKey: z.string().role('secret').default('').volatile(),
			/** HTTP path the callback server binds. */
			path: z.string().default('/wecom').volatile(),
			/** User ids allowed to talk to the bot; empty = everyone. */
			allowedUserIds: z.array(z.string()).default([]).volatile()
		}).default({}),
		mock: z.object({
			/** Test-only adapter: reads stdin lines, prints replies to stdout. */
			enabled: z.boolean().default(false).volatile(),
			/** Optional fixed HTTP port for the mock endpoint (0 = ephemeral). */
			port: z.number().default(0).volatile()
		}).default({})
	}),
	agent: z.object({
		/** Working directory for agent sessions (defaults to the dsh process cwd). */
		cwd: z.string().default('').volatile(),
		/** Override provider/model; empty = use the deployment default selection. */
		provider: z.string().default('').volatile(),
		model: z.string().default('').volatile(),
		/** Maximum chars per outbound message; longer replies are split. */
		maxMessageLength: z.number().default(4000).volatile(),
		/** Idle ms before a chat's agent is disposed (memory reclamation). 0 = never. */
		idleTimeoutMs: z.number().default(30 * 60 * 1000).volatile(),
		/** Prefix attached to every user message (optional instruction bias). */
		instructionPrefix: z.string().default('').volatile(),
		/** Agent preset id to mount for IM sessions ('' = deployment default). */
		preset: z.string().default('').volatile()
	}).default({}),
	http: z.object({
		/** Bind host for the webhook-mode HTTP server (feishu webhook / wecom callback). */
		host: z.string().default('0.0.0.0').volatile(),
		/** Bind port for the webhook-mode HTTP server. */
		port: z.number().default(8080).volatile()
	}).default({})
});

// ------------------------------------------------------------- volatile reads

/** A volatile config reference: the shared protocol exposes only `get()`. */
function isReference(value) {
	return value !== null && typeof value === 'object' && !Array.isArray(value) && typeof value.get === 'function';
}

/**
 * Unwrap a parsed config into plain data. References are read through `.get()`
 * on every call, so a settings write lands without a profile restart; nothing
 * here caches a value.
 */
function unwrap(value) {
	if (isReference(value)) return unwrap(value.get());
	if (Array.isArray(value)) return value.map(unwrap);
	if (value === null || typeof value !== 'object') return value;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return value;
	const out = {};
	for (const [key, item] of Object.entries(value)) out[key] = unwrap(item);
	return out;
}

/** How often the effective config is re-read to notice a settings write. */
const RELOAD_POLL_MS = 2000;

/**
 * Mount the IM bridge and keep it in step with the effective configuration.
 * @param ctx - plugin context carrying the core services.
 * @param config - validated plugin configuration (volatile fields are references).
 */
export function apply(ctx, config) {
	let bridge;
	/** (Re)create the bridge from the current effective config. */
	const sync = () => {
		if (bridge !== undefined) {
			bridge.stop();
			bridge = undefined;
		}
		const effective = unwrap(config ?? {});
		if (effective.enabled === false) return;
		bridge = new Bridge(ctx, effective);
		// Start asynchronously; failures surface through the logger, not the boot
		// path, so a misconfigured adapter never bricks the profile.
		bridge.start().catch((error) => {
			ctx.logger?.warn?.(`dsh-im-hub: failed to start: ${error instanceof Error ? error.message : String(error)}`);
		});
	};

	// A volatile reference has no change notification, so the effective config
	// is fingerprinted and compared; a write through the settings form rebuilds
	// the bridge without a profile restart.
	let fingerprint = JSON.stringify(unwrap(config ?? {}));
	const timer = setInterval(() => {
		const next = JSON.stringify(unwrap(config ?? {}));
		if (next === fingerprint) return;
		fingerprint = next;
		sync();
	}, RELOAD_POLL_MS);
	timer.unref?.();

	ctx.on('dispose', () => {
		clearInterval(timer);
		if (bridge !== undefined) bridge.stop();
	});
	sync();
}
