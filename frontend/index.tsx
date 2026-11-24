import { Focusable, IconsModule, findClassModule, findModuleExport } from '@steambrew/client';
import { Fragment, type ComponentType } from 'react';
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
 */

declare const SteamClient: any;
declare const g_PopupManager: any;
declare const MainWindowBrowserManager: any;
declare const appStore: any;
declare const LocalizationManager: any;

const STEAMID64_BASE = 76561197960265728n;
const ATTR = 'data-family-owner';
// GetAvailableLenders is a cheap local call; keep the cache short so a changed
// preferred copy shows up almost immediately.
const CACHE_MS = 5 * 1000;

const log = (...args: unknown[]) => console.log('%c Family Owner ', 'background:#1a9fff;color:#fff;border-radius:3px', ...args);

function safeFind<T>(fn: () => T): T | undefined {
	try {
		return fn() ?? undefined;
	} catch (e) {
		log('lookup failed', e);
		return undefined;
	}
}

// ---- Steam internals ----------------------------------------------------------------

// CSS module of the app details page that owns the "From your Steam Family library" row.
const detailsClasses: any = safeFind(() => findClassModule((m) => m.SharedLibrary && m.AvatarAndPersona)) ?? {};

// CSS module of Steam's "Change Preferred Copy" dialog, for its star styling.
const lenderClasses: any = safeFind(() => findClassModule((m) => m.AvailableLenderRow && m.PreferredCopy)) ?? {};

const StarIcon: ComponentType<any> | undefined = safeFind(() => (IconsModule as any)?.Star);

function localize(token: string, fallback: string): string {
	const text = safeFind(() => LocalizationManager.LocalizeString(token));
	return typeof text === 'string' && text && text !== token ? text : fallback;
}

// Steam's friend-state store: GetFriendState(accountid), currentUserSteamID.
const friendStore: any = safeFind(() =>
	findModuleExport((e: any) => {
		try {
			return typeof e?.GetFriendState === 'function';
		} catch {
			return false;
		}
	}),
);

/**
 * Steam's avatar + persona name component, used on the app page for a preferred
 * family lender. It is a MobX observer wrapped in React.memo, so its own source
 * isn't inspectable; locate it by its prop signature in the webpack module source.
 */
const PersonaComponent: ComponentType<any> | undefined = safeFind(() => {
	let req: any;
	(window as any).webpackChunksteamui.push([[Symbol('family-owner')], {}, (r: any) => (req = r)]);

	for (const id of Object.keys(req.m)) {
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
		safeFind(() => friendStore?.currentUserSteamID?.GetAccountID?.()) ??
		toAccountId(safeFind(() => (window as any).App?.m_CurrentUser?.strSteamID))
	);
}

function displayName(accountid: number): string {
	return safeFind(() => friendStore?.GetFriendState(accountid)?.display_name) ?? `account ${accountid}`;
}

function openProfile(accountid: number) {
	try {
		SteamClient.URL.ExecuteSteamURL(`steam://url/SteamIDPage/${(STEAMID64_BASE + BigInt(accountid)).toString()}`);
	} catch (e) {
		log('could not open profile', e);
	}
}

// ---- owner lookup, cached per app ---------------------------------------------------

type OwnerInfo = { id: number; preferred: boolean };
type CacheEntry = { at: number; owners?: OwnerInfo[]; pending?: Promise<void> };
const ownerCache = new Map<number, CacheEntry>();

async function fetchOwners(appid: number): Promise<OwnerInfo[]> {
	const owners = new Map<number, OwnerInfo>();

	try {
		const lenders = await SteamClient?.FamilySharing?.GetAvailableLenders?.(appid);
		for (const lender of lenders ?? []) {
			const id = toAccountId(lender?.steamid);
			if (id) owners.set(id, { id, preferred: !!lender?.bPreferred });
		}
	} catch (e) {
		log(`GetAvailableLenders(${appid}) failed`, e);
	}

	if (owners.size === 0) {
		const owner = safeFind(() => appStore?.GetAppOverviewByAppID?.(appid)?.owner_account_id);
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

function Owner({ owner }: { owner: OwnerInfo }) {
	const friend = safeFind(() => friendStore?.GetFriendState(owner.id));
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
					<PersonaComponent className={detailsClasses.AvatarAndPersona} friend={friend} appid={0} bHideRichPresence={true} />
				) : (
					<span style={{ color: '#ffffff', fontWeight: 600 }}>{displayName(owner.id)}</span>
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

function currentAppId(): number | undefined {
	const path: string | undefined = safeFind(() => MainWindowBrowserManager?.m_lastLocation?.pathname);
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

		const key = `${appid}:${owners.map((o) => `${o.id}${o.preferred ? '*' : ''}`).join(',')}`;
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

function hookWindow(win: Window | undefined) {
	if (!win || hooked.has(win) || !win.name?.startsWith('SP Desktop_')) return;
	hooked.add(win);

	let queued = false;
	const schedule = () => {
		if (queued) return;
		queued = true;
		win.requestAnimationFrame(() => {
			queued = false;
			try {
				update(win.document, schedule);
			} catch (e) {
				log('update failed', e);
			}
		});
	};

	new MutationObserver(schedule).observe(win.document, { childList: true, subtree: true });
	schedule();
}

async function waitFor<T>(get: () => T | undefined, intervalMs = 100): Promise<T> {
	for (;;) {
		const value = safeFind(get);
		if (value) return value;
		await new Promise((r) => setTimeout(r, intervalMs));
	}
}

export default async function PluginMain() {
	log('loading', {
		row: !!detailsClasses.SharedLibrary,
		friendStore: !!friendStore,
		persona: !!PersonaComponent,
		star: !!StarIcon,
		lenderClasses: !!lenderClasses.PreferredCopy,
	});
	const popups = await waitFor(() => (typeof g_PopupManager !== 'undefined' ? g_PopupManager : undefined));

	hookWindow(safeFind(() => popups.GetExistingPopup('SP Desktop_uid0')?.window));
	popups.AddPopupCreatedCallback((popup: any) => hookWindow(popup?.window));
}
