import { Focusable, IconsModule, findClassModule, findModuleExport } from '@steambrew/client';
import { Fragment, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';

/*
 * Family Library Owner
 *
 * On a library game page, Steam shows "From your Steam Family library" without
 * saying whose copy it is. This plugin appends "· Owned by <owner>" to that row,
 * rendering each owner with Steam's own avatar-and-name component (the same one
 * Steam uses for a preferred lender). Clicking an owner opens their profile.
 * When family members own copies with different DLC, the owner of the preferred
 * copy is listed first and marked with Steam's star, as in "Change Preferred Copy".
 *
 * Owners come from SteamClient.FamilySharing.GetAvailableLenders(appid), which is
 * what Steam's own library hover uses, with the app overview's owner_account_id
 * as a fallback.
 *
 * Steam globals are read through `window`, so one that isn't defined yet (early
 * in startup) reads as undefined instead of throwing a ReferenceError.
 */

const w = window as any;

const STEAMID64_BASE = 76561197960265728n;
const ATTR = 'data-family-owner';
// GetAvailableLenders is a cheap local call; keep the cache short so a changed
// preferred copy shows up almost immediately.
const CACHE_MS = 5 * 1000;
// Owners are shown with the plain fallback if finding Steam's persona component takes longer.
const PERSONA_LOOKUP_TIMEOUT_MS = 5 * 1000;

// Plain text only: Millennium's log viewer shows %c-styled console lines as blank.
function formatLogArg(arg: unknown): string {
	if (arg instanceof Error) return arg.stack ?? `${arg.name}: ${arg.message}`;
	if (typeof arg === 'object' && arg !== null) {
		try {
			return JSON.stringify(arg);
		} catch {}
	}
	return String(arg);
}
const log = (...args: unknown[]) => console.log(['[Family Owner]', ...args.map(formatLogArg)].join(' '));

function safeFind<T>(fn: () => T): T | undefined {
	try {
		return fn() ?? undefined;
	} catch (e) {
		log('lookup failed', e);
		return undefined;
	}
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

// ---- Steam internals ----------------------------------------------------------------

// CSS module of the app details page that owns the "From your Steam Family library" row.
const detailsClasses: any = safeFind(() => findClassModule((m) => m.SharedLibrary && m.AvatarAndPersona)) ?? {};

// CSS module of Steam's "Change Preferred Copy" dialog, for its star styling.
const lenderClasses: any = safeFind(() => findClassModule((m) => m.AvailableLenderRow && m.PreferredCopy)) ?? {};

const StarIcon: ComponentType<any> | undefined = safeFind(() => (IconsModule as any)?.Star);

function localize(token: string, fallback: string): string {
	const text = safeFind(() => w.LocalizationManager?.LocalizeString(token));
	return typeof text === 'string' && text && text !== token ? text : fallback;
}

// Steam's friend-state store: GetFriendState(accountid), LoadPersonaState(accountid),
// currentUserSteamID. Steam publishes it as window.friendStore; searching the modules
// is only a fallback, tried once.
let friendStoreFromModules: any;
function getFriendStore(): any {
	if (typeof w.friendStore?.GetFriendState === 'function') return w.friendStore;
	if (friendStoreFromModules === undefined) {
		friendStoreFromModules =
			safeFind(() =>
				findModuleExport((e: any) => {
					try {
						return typeof e?.GetFriendState === 'function';
					} catch {
						return false;
					}
				}),
			) ?? null;
	}
	return friendStoreFromModules ?? undefined;
}

/**
 * Steam's avatar + persona name component, used on the app page for a preferred
 * family lender. It is a MobX observer wrapped in React.memo, so its own source
 * isn't inspectable; locate it by its prop signature in Steam's module source.
 */
async function findPersonaComponent(): Promise<ComponentType<any> | undefined> {
	return typeof w.webpackChunksteamui?.push === 'function' ? findPersonaInWebpack() : findPersonaInEsModules();
}

/** Stable Steam: the UI is a webpack bundle, and webpack keeps every module's factory source. */
function findPersonaInWebpack(): ComponentType<any> | undefined {
	const chunks = w.webpackChunksteamui;
	return safeFind(() => {
		let req: any;
		chunks.push([[Symbol('family-owner')], {}, (r: any) => (req = r)]);

		for (const id of Object.keys(req?.m ?? {})) {
			const src: string = req.m[id].toString();
			if (!src.includes('bHideRichPresence') || !src.includes('bAlwaysShowGameName')) continue;

			const def = src.match(/const ([\w$]+)=\(0,[\w$]+\.[\w$]+\)\(function\([\w$]+\)\{const\{className:[\w$]+,friend:[\w$]+,appid:[\w$]+,bHideRichPresence/);
			if (!def) continue;
			const name = def[1].replace(/\$/g, '\\$');
			const exp = src.match(new RegExp(`[{,]([\\w$]+):\\(\\)=>${name}[,}]`));
			if (exp) return req(id)[exp[1]];
		}
		return undefined;
	});
}

/**
 * Steam Beta (late 2026): the UI is native ES modules. Millennium re-exports each
 * module's top-level bindings as `__millennium_x_<name>`. Read the already-loaded
 * modules' source from Steam's local file server (steamloopback.host, never the
 * internet), find the component's name where the app page uses it for a family
 * lender, and take it from the module. Importing a loaded module returns the same
 * instance; nothing runs again.
 */
async function findPersonaInEsModules(): Promise<ComponentType<any> | undefined> {
	const urls = new Set<string>();
	document.querySelectorAll<HTMLLinkElement>('link[rel="modulepreload"]').forEach((e) => urls.add(e.href));
	document.querySelectorAll<HTMLScriptElement>('script[type="module"][src]').forEach((e) => urls.add(e.src));
	performance.getEntriesByType('resource').forEach((e) => urls.add(e.name));

	const usage = /\(([\w$]+),\{className:[^{}]{0,60},friend:[\w$]+,appid:0,bHideRichPresence:!0\}\)/;
	for (const url of urls) {
		if (disposed) return undefined;
		if (!/^https:\/\/steamloopback\.host\/[^?#]+\.js(\?|$)/.test(url)) continue;
		try {
			const src = await (await fetch(url)).text();
			if (!src.includes('bHideRichPresence:!0')) continue;
			const name = src.match(usage)?.[1];
			if (!name) continue;
			const module: any = await import(/* @vite-ignore */ url);
			const component = module[`__millennium_x_${name}`];
			if (component && (typeof component === 'function' || component.$$typeof)) return component;
		} catch (e) {
			log('persona lookup failed in', url, e);
		}
	}
	return undefined;
}

let PersonaComponent: ComponentType<any> | undefined;

function toAccountId(value: unknown): number | undefined {
	try {
		if (typeof value === 'number') return value > 0 && value < 2 ** 32 ? value : undefined;
		if (typeof value === 'string' && /^\d+$/.test(value)) {
			const n = BigInt(value);
			return Number(n >= STEAMID64_BASE ? n - STEAMID64_BASE : n) || undefined;
		}
	} catch {}
	return undefined;
}

function selfAccountId(): number | undefined {
	return (
		safeFind(() => getFriendStore()?.currentUserSteamID?.GetAccountID?.()) ??
		toAccountId(safeFind(() => w.App?.m_CurrentUser?.strSteamID))
	);
}

function friendState(accountid: number): any {
	return safeFind(() => getFriendStore()?.GetFriendState(accountid));
}

function displayName(accountid: number): string {
	return safeFind(() => friendState(accountid)?.display_name) || `account ${accountid}`;
}

function openProfile(accountid: number) {
	try {
		w.SteamClient.URL.ExecuteSteamURL(`steam://url/SteamIDPage/${(STEAMID64_BASE + BigInt(accountid)).toString()}`);
	} catch (e) {
		log('could not open profile', e);
	}
}

// ---- owner lookup, cached per app ---------------------------------------------------

type OwnerInfo = { id: number; preferred: boolean };
type CacheEntry = { at: number; owners?: OwnerInfo[]; pending?: Promise<void> };
const ownerCache = new Map<number, CacheEntry>();

const personaRequested = new Set<number>();

/**
 * Asks Steam, once per owner, to load their persona, and calls onLoaded when it
 * arrives so the label can be redrawn. This never delays the label: Steam usually
 * knows an owner's name and avatar already, and for some owners the load never
 * finishes at all.
 */
function requestPersonas(ids: number[], onLoaded: () => void) {
	const store = getFriendStore();
	if (typeof store?.LoadPersonaState !== 'function') return;
	for (const id of ids) {
		if (personaRequested.has(id)) continue;
		personaRequested.add(id);
		Promise.resolve(store.LoadPersonaState(id)).then(
			() => !disposed && onLoaded(),
			() => undefined,
		);
	}
}

async function fetchOwners(appid: number): Promise<OwnerInfo[]> {
	const owners = new Map<number, OwnerInfo>();

	try {
		const lenders = await w.SteamClient?.FamilySharing?.GetAvailableLenders?.(appid);
		for (const lender of lenders ?? []) {
			const id = toAccountId(lender?.steamid);
			if (id) owners.set(id, { id, preferred: !!lender?.bPreferred });
		}
	} catch (e) {
		log(`GetAvailableLenders(${appid}) failed`, e);
	}

	if (owners.size === 0) {
		const owner = safeFind(() => w.appStore?.GetAppOverviewByAppID?.(appid)?.owner_account_id);
		if (owner) owners.set(owner, { id: owner, preferred: false });
	}

	const self = selfAccountId();
	if (self) owners.delete(self);

	const list = [...owners.values()];
	// A star only means something when there's a choice between copies.
	if (list.length < 2) list.forEach((o) => (o.preferred = false));
	return list.sort((a, b) => Number(b.preferred) - Number(a.preferred));
}

/** Returns cached owners, or undefined while a lookup is running (onReady fires when done). */
function getOwners(appid: number, onReady: () => void): OwnerInfo[] | undefined {
	let entry = ownerCache.get(appid);
	if (entry?.owners && Date.now() - entry.at < CACHE_MS) return entry.owners;
	if (entry?.pending) return entry.owners;

	entry = entry ?? { at: 0 };
	const current = entry;
	current.pending = fetchOwners(appid)
		.then((owners) => {
			current.owners = owners;
			current.at = Date.now();
			requestPersonas(
				owners.map((o) => o.id),
				onReady,
			);
		})
		.finally(() => {
			current.pending = undefined;
			onReady();
		});
	ownerCache.set(appid, current);
	return current.owners;
}

// ---- UI -----------------------------------------------------------------------------

function PreferredStar() {
	const label = localize('#FamilyGroup_PreferredCopy', 'Preferred copy');
	return (
		<span title={label} aria-label={label} className={lenderClasses.PreferredCopy} style={{ display: 'inline-flex', alignItems: 'center' }}>
			<span className={lenderClasses.Icon} style={{ display: 'inline-flex', width: 18, height: 18, color: '#ffc82c' }}>
				{StarIcon ? <StarIcon /> : '★'}
			</span>
		</span>
	);
}

// Steam's friend-list colours for in-game, online and offline.
function statusColor(persona: any): string {
	if (persona?.is_ingame) return '#90ba3c';
	if (persona?.is_online) return '#6dcff6';
	return '#898989';
}

/**
 * Steam keeps a cached name and avatar for family members who aren't your friends,
 * but never refreshes them, so the avatar can be an old one. For those owners, ask
 * Steam's own mini-profile loader (the one behind its profile hover cards) for the
 * current avatar. Owners Steam has live data for (friends) are left alone.
 */
function needsFreshAvatar(accountid: number): boolean {
	const persona = friendState(accountid)?.persona;
	return !!persona && !persona.m_bInitialized;
}

function freshAvatar(accountid: number): string | undefined {
	if (!needsFreshAvatar(accountid)) return undefined;
	return safeFind(() => {
		const loader = friendState(accountid)?.miniProfileData;
		loader?.EnsureCommunityDataLoaded?.();
		const url = loader?.community_data?.avatar_url;
		return typeof url === 'string' && url ? url.replace(/_full\.(jpg|png|gif)$/, '_medium.$1') : undefined;
	});
}

/** Polls briefly for an owner's current avatar while Steam's mini-profile loads. */
function useFreshAvatar(accountid: number): string | undefined {
	const [url, setUrl] = useState(() => freshAvatar(accountid));
	useEffect(() => {
		if (url || !needsFreshAvatar(accountid)) return;
		let tries = 0;
		const timer = setInterval(() => {
			const found = freshAvatar(accountid);
			if (found) setUrl(found);
			if (found || ++tries >= 50) clearInterval(timer);
		}, 200);
		return () => clearInterval(timer);
	}, [accountid, url]);
	return url;
}

/** Points the avatar image inside Steam's persona component at the owner's current avatar. */
function AvatarOverride({ url, children }: { url: string | undefined; children: ReactNode }) {
	const ref = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		const root = ref.current;
		if (!root || !url) return;
		const apply = () => root.querySelectorAll('img').forEach((img) => img.getAttribute('src') !== url && img.setAttribute('src', url));
		apply();
		const observer = new MutationObserver(apply);
		observer.observe(root, { subtree: true, childList: true, attributes: true, attributeFilter: ['src'] });
		return () => observer.disconnect();
	}, [url]);
	return (
		<span ref={ref} style={{ display: 'contents' }}>
			{children}
		</span>
	);
}

/** Avatar and name drawn by the plugin, for Steam builds where Steam's own component can't be found. */
function PlainPersona({ accountid, avatarUrl }: { accountid: number; avatarUrl?: string }) {
	const persona = friendState(accountid)?.persona;
	const avatar: string | undefined = avatarUrl ?? safeFind(() => persona?.avatar_url_medium);
	const color = statusColor(persona);
	return (
		<span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
			{avatar && <img src={avatar} alt="" width={32} height={32} style={{ borderRadius: 2, border: `1px solid ${color}` }} />}
			<span style={{ color }}>{displayName(accountid)}</span>
		</span>
	);
}

/** Changes when an owner's name, avatar or status does, so the label is redrawn. */
function personaSignature(accountid: number): string {
	const state = friendState(accountid);
	const persona = state?.persona;
	return [state?.display_name, persona?.m_strAvatarHash, statusColor(persona)].join('|');
}

function Owner({ owner }: { owner: OwnerInfo }) {
	const friend = friendState(owner.id);
	const avatarUrl = useFreshAvatar(owner.id);
	return (
		<span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
			{owner.preferred && <PreferredStar />}
			<Focusable
				style={{ cursor: 'pointer' }}
				title="Open Steam profile"
				onActivate={() => openProfile(owner.id)}
				// The persona component opens a chat on double-click; keep clicks meaning "profile".
				onDoubleClickCapture={(e: any) => e.stopPropagation()}
			>
				{PersonaComponent && friend ? (
					<AvatarOverride url={avatarUrl}>
						<PersonaComponent className={detailsClasses.AvatarAndPersona} friend={friend} appid={0} bHideRichPresence={true} />
					</AvatarOverride>
				) : (
					<PlainPersona accountid={owner.id} avatarUrl={avatarUrl} />
				)}
			</Focusable>
		</span>
	);
}

function OwnerList({ owners }: { owners: OwnerInfo[] }) {
	return (
		<>
			<span>· Owned by</span>
			{owners.map((owner, i) => (
				<Fragment key={owner.id}>
					{i > 0 && <span>,</span>}
					<Owner owner={owner} />
				</Fragment>
			))}
		</>
	);
}

// ---- page hookup --------------------------------------------------------------------

const roots = new Map<HTMLElement, Root>();
const cleanups: (() => void)[] = [];
let disposed = false;

function currentAppId(): number | undefined {
	const path: string | undefined = safeFind(() => w.MainWindowBrowserManager?.m_lastLocation?.pathname);
	const match = path?.replace('/routes', '').match(/^\/library\/app\/(\d+)/);
	return match ? Number(match[1]) : undefined;
}

function removeLabel(label: HTMLElement) {
	roots.get(label)?.unmount();
	roots.delete(label);
	label.remove();
}

function update(doc: Document, reschedule: () => void) {
	for (const [label] of roots) if (!label.isConnected) removeLabel(label);

	const rowClass = detailsClasses.SharedLibrary;
	if (!rowClass) return;

	const appid = currentAppId();
	for (const row of doc.querySelectorAll<HTMLElement>(`.${CSS.escape(rowClass)}`)) {
		let label = row.querySelector<HTMLElement>(`:scope > [${ATTR}]`);
		const owners = appid ? getOwners(appid, reschedule) : undefined;

		if (!appid || !owners || owners.length === 0) {
			// Unknown, still loading, or nothing to show: drop any label left from another app.
			if (label && label.getAttribute(ATTR) !== String(appid)) removeLabel(label);
			continue;
		}

		// Steam's persona component updates itself; the plain fallback is redrawn when the key changes.
		const describe = (o: OwnerInfo) => `${o.id}${o.preferred ? '*' : ''}${PersonaComponent ? '' : `=${personaSignature(o.id)}`}`;
		const key = `${appid}:${owners.map(describe).join(',')}`;
		if (label?.dataset.key === key) continue;

		if (!label) {
			label = doc.createElement('div');
			label.style.cssText = 'display:inline-flex;align-items:center;gap:6px;margin-left:6px;white-space:nowrap;';
			row.appendChild(label);
			roots.set(label, createRoot(label));
		}
		label.setAttribute(ATTR, String(appid));
		label.dataset.key = key;
		roots.get(label)!.render(<OwnerList owners={owners} />);
	}
}

const hooked = new WeakSet<Window>();
const schedulers = new Set<() => void>();

function hookWindow(win: Window | undefined) {
	if (disposed || !win || hooked.has(win) || !win.name?.startsWith('SP Desktop_')) return;
	hooked.add(win);

	let queued = false;
	const schedule = () => {
		if (queued || disposed) return;
		queued = true;
		win.requestAnimationFrame(() => {
			queued = false;
			if (disposed) return;
			try {
				update(win.document, schedule);
			} catch (e) {
				log('update failed', e);
			}
		});
	};

	const observer = new MutationObserver(schedule);
	observer.observe(win.document, { childList: true, subtree: true });
	schedulers.add(schedule);
	cleanups.push(() => {
		observer.disconnect();
		schedulers.delete(schedule);
	});
	schedule();
}

/** Stops watching Steam's windows and removes every label the plugin added. */
function dispose() {
	disposed = true;
	for (const cleanup of cleanups.splice(0)) {
		try {
			cleanup();
		} catch (e) {
			log('cleanup failed', e);
		}
	}
	for (const [label] of roots) removeLabel(label);
	ownerCache.clear();
	personaRequested.clear();
}

async function waitFor<T>(get: () => T | undefined, intervalMs = 100): Promise<T | undefined> {
	while (!disposed) {
		const value = safeFind(get);
		if (value) return value;
		await sleep(intervalMs);
	}
	return undefined;
}

export default async function PluginMain() {
	log('loading', {
		row: !!detailsClasses.SharedLibrary,
		friendStore: !!getFriendStore(),
		star: !!StarIcon,
		lenderClasses: !!lenderClasses.PreferredCopy,
	});

	// Millennium reloads Steam's UI when a plugin is turned off, which already ends all
	// of this. onDismount and window.PLUGIN_LIST['family-owner'].dispose are there for
	// anything that unloads plugins without a reload.
	const plugin = { onDismount: dispose };
	safeFind(() => Object.assign(w.PLUGIN_LIST?.['family-owner'] ?? {}, { dispose }));

	// Labels start with the plain fallback and switch to Steam's component once it's found.
	const started = performance.now();
	Promise.race([findPersonaComponent(), sleep(PERSONA_LOOKUP_TIMEOUT_MS).then(() => undefined)])
		.catch((e) => log('persona lookup failed', e))
		.then((component) => {
			PersonaComponent = component || undefined;
			log('persona component', { found: !!PersonaComponent, ms: Math.round(performance.now() - started) });
			if (PersonaComponent) schedulers.forEach((schedule) => schedule());
		});

	const popups = await waitFor(() => w.g_PopupManager);
	if (!popups) return plugin;

	hookWindow(safeFind(() => popups.GetExistingPopup('SP Desktop_uid0')?.window));
	const registration = popups.AddPopupCreatedCallback((popup: any) => hookWindow(popup?.window));
	cleanups.push(() => registration?.Unregister?.());
	return plugin;
}
