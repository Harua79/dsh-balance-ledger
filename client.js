/**
 * Client half of the dsh-balance-ledger bundle.
 *
 * Two surfaces:
 *
 * 1. The balance chip in `conversation.composer.dock` — the centered row under
 *    the composer that already holds the run stats and the context meter — so
 *    the account balance is readable without opening Settings. It keeps the look
 *    it had before it became clickable, and clicking it opens the popup.
 *
 * 2. A small popup in `shell.overlay` — the frame's overlay layer — showing
 *    where the balance went, per session. Its mask and card reuse the same
 *    theme tokens as the app's own `Modal` primitive, without importing it.
 *
 * The account projection arrives on the `account` Remote stream mounted by
 * `@deepseek-ai/dsh-api-remotes`; profile and balance are separate Platform
 * queries, so this module subscribes to the state stream and reads the wallet
 * itself, exactly the shape the account settings page uses. Nothing is read
 * from that page's DOM or component tree.
 *
 * The Host records no per-session price — `dsh-token-meter` states plainly that
 * its numbers are not billing records — so the per-session breakdown is derived
 * from the only real money signal available: observed drops in the account
 * balance, charged to the sessions that were running when the drop was seen.
 * Drops seen with nothing running stay "unattributed" rather than being guessed
 * onto a session.
 *
 * Freshness is driven by the events that can actually move the figure: the
 * forwarded `api-session/status` event marks every agent turn start and end,
 * so the read happens the moment a turn settles. While any session is running
 * a fast poll covers usage inside a long turn; when everything is idle the
 * poll backs off, and it stops entirely while the page is hidden.
 */
window.__ModuleLoader__.load({
	id: '@local/dsh-balance-ledger',
	factory(require) {
		const React = require('react');
		const h = React.createElement;

		/**
		 * Client build version carried as account request identity. The Host
		 * forwards it to Platform as `x-client-version`; it is not a dsh version
		 * gate, so a stale value never blocks the read.
		 */
		const CLIENT_VERSION = '0.2.0-rc.2';
		/** Poll cadence while an agent turn is running (usage is accruing). */
		const POLL_RUNNING_MS = 2000;
		/** Poll cadence while every session is idle (catches out-of-band top-ups). */
		const POLL_IDLE_MS = 20000;
		/** A billed drop can land just after a turn settles; keep its session a candidate this long. */
		const ATTRIBUTION_GRACE_MS = 90 * 1000;
		/** Locale namespace owned by this plugin. */
		const NS = 'balanceChip';
		/** The `shell.overlay` entry that renders the popup. */
		const POPUP_ID = 'balance-spend-popup';
		/**
		 * Where the spend ledger lives; it is display history, not account state.
		 * The key keeps the plugin's original name on purpose: renaming it would
		 * orphan the ledger a user already recorded under the previous version.
		 */
		const LEDGER_KEY = 'dsh-balance-chip.ledger.v1';
		/** Prefix shared by this plugin's class names. */
		const PREFIX = 'dshBalanceLedger';
		/** Class names for the popup, mirroring the app's Modal primitive. */
		const MODAL = `${PREFIX}Modal`;

		const CSS = [
			/* The chip: the original borderless pill, unchanged apart from being clickable. */
			`.${PREFIX}{box-sizing:border-box;max-width:100%;color:var(--dsw-alias-label-tertiary);`,
			`font:inherit;font-size:calc(var(--dsh-content-font-size-secondary,13px) - 1px);`,
			`line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));`,
			`font-variant-numeric:tabular-nums;white-space:nowrap;border-radius:999px;`,
			`align-items:center;gap:6px;padding:1px 8px;display:inline-flex;cursor:pointer}`,
			`.${PREFIX}:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}`,
			`.${PREFIX}__label{color:var(--dsw-alias-label-tertiary)}`,
			`.${PREFIX}__value{color:var(--dsw-alias-label-primary);font-weight:500}`,
			`.${PREFIX}__bonus{color:var(--dsw-alias-label-tertiary)}`,

			/* The popup: mask + centered card, matching Modal.module.css tokens. */
			`.${MODAL}{pointer-events:auto;position:absolute;inset:0;z-index:1000;display:flex;`,
			`align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}`,
			`.${MODAL}__mask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;`,
			`backdrop-filter:var(--dsw-mask-blur);background:var(--dsw-alias-bg-mask-1);`,
			`animation:${PREFIX}Fade var(--ds-transition-duration,120ms) var(--ds-ease-in-out,ease)}`,
			`.${MODAL}__card{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;`,
			`width:min(680px,100%);max-height:100%;overflow:hidden;border-radius:var(--dsw-radius-panel);`,
			`background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent);`,
			`animation:${PREFIX}Fade var(--ds-transition-duration,120ms) var(--ds-ease-in-out,ease)}`,
			`@keyframes ${PREFIX}Fade{from{opacity:0}to{opacity:1}}`,
			`@media (prefers-reduced-motion:reduce){.${MODAL}__mask,.${MODAL}__card{animation:none}}`,
			`.${MODAL}__head{align-items:center;justify-content:space-between;gap:8px;display:flex;`,
			`padding:18px 14px 12px 24px}`,
			`.${MODAL}__title{margin:0;color:var(--dsw-alias-label-primary);font-size:16px;line-height:24px;font-weight:500}`,
			`.${MODAL}__close{flex:none;width:28px;height:28px;cursor:pointer;border:none;background:0 0;`,
			`border-radius:var(--dsw-radius-sm);color:var(--dsw-alias-label-secondary);`,
			`align-items:center;justify-content:center;display:inline-flex;font:inherit}`,
			`.${MODAL}__close:hover{background:var(--dsw-alias-interactive-bg-hover)}`,
			`.${MODAL}__close:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:2px}`,
			`.${MODAL}__stats{flex-wrap:wrap;gap:22px;padding:0 24px 14px;display:flex;`,
			`border-bottom:.5px solid var(--dsw-alias-border-l2)}`,
			`.${MODAL}__stat{flex-direction:column;gap:2px;display:flex}`,
			`.${MODAL}__statLabel{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:16px}`,
			`.${MODAL}__statValue{font-size:15px;font-weight:500;line-height:22px;font-variant-numeric:tabular-nums}`,
			`.${MODAL}__sort{align-items:center;gap:10px;padding:10px 24px 8px;display:flex;flex-wrap:wrap}`,
			`.${MODAL}__sortLabel{color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:20px}`,
			`.${MODAL}__seg{box-sizing:border-box;border-radius:var(--dsw-radius-md);background:var(--dsw-alias-interactive-bg-hover);`,
			`align-items:center;gap:2px;padding:2px;display:inline-flex}`,
			`.${MODAL}__segItem{box-sizing:border-box;height:22px;padding:0 9px;cursor:pointer;border:none;border-radius:var(--dsw-radius-sm);`,
			`background:0 0;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:22px;white-space:nowrap}`,
			`.${MODAL}__segItem:hover{color:var(--dsw-alias-label-primary)}`,
			`.${MODAL}__segItem:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}`,
			`.${MODAL}__segItemActive{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);`,
			`box-shadow:0 0 0 .5px var(--dsw-alias-border-l2)}`,
			`.${MODAL}__body{min-height:0;flex:auto;overflow-y:auto;overflow-x:auto;padding:8px 24px 0}`,
			`.${MODAL}__empty{color:var(--dsw-alias-label-tertiary);padding:16px 0 20px;line-height:20px}`,
			`.${MODAL}__table{width:100%;border-collapse:collapse;table-layout:fixed}`,
			`.${MODAL}__table th{color:var(--dsw-alias-label-tertiary);text-align:left;font-size:12px;font-weight:400;`,
			`padding:0 10px 6px 0;border-bottom:.5px solid var(--dsw-alias-border-l2)}`,
			`.${MODAL}__table td{padding:9px 10px 9px 0;vertical-align:middle;overflow:hidden;`,
			`text-overflow:ellipsis;white-space:nowrap;border-bottom:.5px solid var(--dsw-alias-border-l2)}`,
			`.${MODAL}__table tr:last-child td{border-bottom:none}`,
			`.${MODAL}__toggle{flex:none;width:16px;height:16px;padding:0;margin:0;cursor:pointer;font:inherit;`,
			`color:var(--dsw-alias-label-tertiary);background:0 0;border:none;border-radius:var(--dsw-radius-sm);`,
			`align-items:center;justify-content:center;display:inline-flex}`,
			`.${MODAL}__toggle:hover{color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-interactive-bg-hover)}`,
			`.${MODAL}__toggle:focus-visible{outline:var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary));outline-offset:1px}`,
			`.${MODAL}__toggleSpace{flex:none;width:16px}`,
			`.${MODAL}__count{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}`,
			`.${MODAL}__childRow td{color:var(--dsw-alias-label-secondary)}`,
			`.${MODAL}__cellChild{padding-left:16px}`,
			`.${MODAL}__branch{flex:none;width:10px;color:var(--dsw-alias-label-tertiary);font-size:11px}`,
			`.${MODAL}__num{text-align:right;font-variant-numeric:tabular-nums}`,
			`.${MODAL}__cell{align-items:center;gap:6px;display:flex;min-width:0}`,
			`.${MODAL}__name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}`,
			`.${MODAL}__tag{flex:none;color:var(--dsw-alias-label-tertiary);border:.5px solid var(--dsw-alias-border-l2);`,
			`border-radius:var(--dsw-radius-sm);padding:0 6px;font-size:11px;line-height:16px}`,
			`.${MODAL}__bar{height:6px;border-radius:999px;background:var(--dsw-alias-interactive-bg-hover);overflow:hidden}`,
			`.${MODAL}__barFill{height:100%;border-radius:999px;background:var(--dsw-alias-state-business-primary)}`,
			`.${MODAL}__foot{color:var(--dsw-alias-label-tertiary);flex-direction:column;gap:3px;display:flex;`,
			`padding:12px 24px 18px;font-size:12px;line-height:18px}`
		].join('');

		/** Chip state shared by every mounted dock. */
		let snapshot = { phase: 'hidden', wallets: [], bonuses: [], at: 0 };
		const chipListeners = new Set();

		/** Identity of the visible chip content, used to skip identical re-renders. */
		const signature = (state) =>
			[
				state.phase,
				state.wallets.map((wallet) => `${wallet.balance} ${wallet.currency}`).join(','),
				state.bonuses.map((wallet) => `${wallet.balance} ${wallet.currency}`).join(','),
				state.at
			].join('|');

		/** Publish a new chip state, skipping a state equal to the current one. */
		const publish = (next) => {
			if (signature(snapshot) === signature(next)) return;
			snapshot = next;
			for (const listener of [...chipListeners]) listener();
		};
		const hide = () => {
			publish({ phase: 'hidden', wallets: [], bonuses: [], at: 0 });
		};

		const subscribeChip = (listener) => {
			chipListeners.add(listener);
			return () => {
				chipListeners.delete(listener);
			};
		};
		const readChip = () => snapshot;

		/** Whether the popup is open; module-scoped so switching sessions keeps it. */
		let popupOpen = false;
		const popupListeners = new Set();
		const subscribePopup = (listener) => {
			popupListeners.add(listener);
			return () => {
				popupListeners.delete(listener);
			};
		};
		const readPopup = () => popupOpen;
		const setPopupOpen = (open) => {
			if (popupOpen === open) return;
			popupOpen = open;
			for (const listener of [...popupListeners]) listener();
		};

		/** Main-session ids whose sub-session rows are expanded. */
		let expanded = new Set();
		const expandedListeners = new Set();
		const subscribeExpanded = (listener) => {
			expandedListeners.add(listener);
			return () => {
				expandedListeners.delete(listener);
			};
		};
		const readExpanded = () => expanded;
		const toggleExpanded = (id) => {
			const next = new Set(expanded);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			expanded = next;
			for (const listener of [...expandedListeners]) listener();
		};

		/** Popup ordering: amount or last-charge time, ascending or descending. */
		let sort = { key: 'amount', direction: 'desc' };
		const sortListeners = new Set();
		const subscribeSort = (listener) => {
			sortListeners.add(listener);
			return () => {
				sortListeners.delete(listener);
			};
		};
		const readSort = () => sort;
		const setSort = (next) => {
			if (next.key === sort.key && next.direction === sort.direction) return;
			sort = { key: next.key, direction: next.direction };
			for (const listener of [...sortListeners]) listener();
		};

		//#region ledger

		/**
		 * Observed spend in integer cents, so no currency maths rides on floats.
		 * `sessions` is keyed by session id; `unattributed` holds drops seen with
		 * no running session to charge them to.
		 */
		let ledger = {
			since: 0,
			updatedAt: 0,
			balances: {},
			sessions: {},
			unattributed: {}
		};
		/** Render-facing copy of the ledger, replaced on every change. */
		let ledgerView = { since: 0, updatedAt: 0, balances: {}, sessions: {}, unattributed: {} };
		const ledgerListeners = new Set();

		/** Rebuild the render-facing view and notify the popup. */
		const republishLedger = () => {
			ledgerView = {
				since: ledger.since,
				updatedAt: ledger.updatedAt,
				balances: { ...ledger.balances },
				unattributed: { ...ledger.unattributed },
				sessions: Object.fromEntries(
					Object.entries(ledger.sessions).map(([id, entry]) => [
						id,
						{ ...entry, spent: { ...entry.spent } }
					])
				)
			};
			for (const listener of [...ledgerListeners]) listener();
		};
		const subscribeLedger = (listener) => {
			ledgerListeners.add(listener);
			return () => {
				ledgerListeners.delete(listener);
			};
		};
		const readLedger = () => ledgerView;

		/** Parse one serialized cents table back into bigints. */
		const centsTable = (table) =>
			Object.fromEntries(
				Object.entries(table ?? {}).map(([key, value]) => [key, BigInt(String(value))])
			);

		/** Load the ledger, tolerating a missing, unreadable, or corrupt store. */
		const loadLedger = () => {
			let raw;
			try {
				raw = window.localStorage.getItem(LEDGER_KEY);
			} catch (_error) {
				return;
			}
			if (raw === null) return;
			try {
				const parsed = JSON.parse(raw);
				ledger = {
					since: Number(parsed.since) || 0,
					updatedAt: Number(parsed.updatedAt) || 0,
					balances: centsTable(parsed.balances),
					unattributed: centsTable(parsed.unattributed),
					sessions: Object.fromEntries(
						Object.entries(parsed.sessions ?? {}).map(([id, entry]) => [
							id,
							{
								title: typeof entry.title === 'string' ? entry.title : '',
								root: typeof entry.root === 'string' ? entry.root : undefined,
								hits: Number(entry.hits) || 0,
								lastAt: Number(entry.lastAt) || 0,
								shared: entry.shared === true,
								spent: centsTable(entry.spent)
							}
						])
					)
				};
				republishLedger();
			} catch (_error) {
				/* A corrupt ledger is discarded rather than trusted. */
			}
		};

		/** Persist the ledger; failure only costs history, never the live view. */
		const saveLedger = () => {
			try {
				const strings = (table) =>
					Object.fromEntries(Object.entries(table).map(([key, value]) => [key, value.toString()]));
				window.localStorage.setItem(
					LEDGER_KEY,
					JSON.stringify({
						since: ledger.since,
						updatedAt: ledger.updatedAt,
						balances: strings(ledger.balances),
						unattributed: strings(ledger.unattributed),
						sessions: Object.fromEntries(
							Object.entries(ledger.sessions).map(([id, entry]) => [
								id,
								{ ...entry, spent: strings(entry.spent) }
							])
						)
					})
				);
			} catch (_error) {
				/* Storage may be full or disabled; the popup still works this session. */
			}
		};

		//#endregion

		//#region formatting

		/** Currency symbol for Platform wallet text; unknown codes stay readable. */
		const symbolOf = (currency) =>
			currency === 'CNY' ? '¥' : currency === 'USD' ? '$' : `${currency} `;

		/** Parse a Platform decimal amount into integer hundredths. */
		function toCents(amount) {
			const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(String(amount).trim());
			if (match === null) return null;
			const whole = match[2].replace(/^0+/, '');
			const fraction = `${match[3] ?? ''}00`;
			const cents = BigInt((whole === '' ? '0' : whole) + fraction.slice(0, 2));
			return match[1] === '-' ? -cents : cents;
		}

		/** Group the integer part of a cent amount with thousands separators. */
		const grouped = (value) => value.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',');

		/** Render integer hundredths as plain two-decimal text. */
		const centsToText = (cents) => {
			const negative = cents < 0n;
			const absolute = negative ? -cents : cents;
			const decimals = (absolute % 100n).toString().padStart(2, '0');
			return `${negative ? '-' : ''}${grouped(absolute / 100n)}.${decimals}`;
		};

		/** Render integer hundredths as currency text. */
		const centsToMoney = (cents, currency) => `${symbolOf(currency)}${centsToText(cents)}`;

		/**
		 * Currency text for one Platform amount, following the account settings
		 * rules: two decimals with thousands grouping, a positive amount below
		 * one cent shown as `<¥0.01`. Amounts truncate toward zero at two
		 * decimals, so this never reports more money than Platform does.
		 * @param amount - decimal balance string as Platform returned it.
		 * @param symbol - currency symbol or code prefix.
		 * @returns formatted text, or null when the value is not a plain decimal.
		 */
		function formatAmount(amount, symbol) {
			const match = /^(-?)(\d+)(?:\.(\d*))?$/.exec(String(amount).trim());
			if (match === null) return null;
			const negative = match[1] === '-';
			const whole = match[2].replace(/^0+/, '');
			const fraction = match[3] ?? '';
			const cents = BigInt((whole === '' ? '0' : whole) + (fraction + '00').slice(0, 2));
			if (cents === 0n) {
				/* Anything left past the second decimal makes a positive amount
				 * "less than one cent" rather than exactly zero. */
				if (!/[1-9]/.test(fraction.slice(2))) return `${symbol}0.00`;
				return negative ? `-${symbol}0.01` : `<${symbol}0.01`;
			}
			const decimals = (cents % 100n).toString().padStart(2, '0');
			return `${negative ? '-' : ''}${symbol}${grouped(cents / 100n)}.${decimals}`;
		}

		/** Wallet text for one currency list; null when nothing is renderable. */
		function walletsText(wallets) {
			const parts = [];
			for (const wallet of wallets) {
				const text = formatAmount(wallet.balance, symbolOf(wallet.currency));
				if (text !== null) parts.push(text);
			}
			return parts.length === 0 ? null : parts.join(' / ');
		}

		/**
		 * Charge time as 月/日 时:分 in local time, so a table spanning days stays
		 * readable without a locale-dependent rendering.
		 * @param at - epoch milliseconds.
		 * @returns zero-padded `MM/DD HH:mm`.
		 */
		function formatChargeTime(at) {
			const date = new Date(at);
			const pad = (value) => String(value).padStart(2, '0');
			return `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
		}

		//#endregion

		/** Plugin context captured for session titles. */
		let host;

		/** Live session summary for one id, or undefined when the list has none. */
		const summaryOf = (id) => {
			try {
				return host?.sessions?.list?.getSnapshot()?.byId?.[id];
			} catch (_error) {
				return undefined;
			}
		};

		/** Display title for a session, falling back to a short id. */
		const titleOf = (id) => {
			const summary = summaryOf(id);
			const title = summary?.displayTitle ?? summary?.title;
			if (typeof title === 'string' && title.trim() !== '') return title.trim();
			return id.length > 12 ? `${id.slice(0, 8)}…` : id;
		};

		/**
		 * Walk `parentId` up to the main session a subagent belongs to. Subagent
		 * spend is charged to that main session. A missing session (archived or
		 * pruned) or a cycle stops the walk where it is.
		 * @param id - session id recorded in the ledger.
		 * @returns the top-level session id, or the input when it is already one.
		 */
		const rootOf = (id) => {
			let current = id;
			for (let depth = 0; depth < 64; depth += 1) {
				const parent = summaryOf(current)?.parentId;
				if (typeof parent !== 'string' || parent === '' || parent === current) break;
				current = parent;
			}
			return current;
		};

		/** Add one currency table into another, in place. */
		const addSpend = (target, source) => {
			for (const [currency, cents] of Object.entries(source)) {
				target[currency] = (target[currency] ?? 0n) + cents;
			}
		};

		/** One currency table as a single comparable amount. */
		const totalOf = (table) => Object.values(table).reduce((sum, cents) => sum + cents, 0n);

		/**
		 * Roll the ledger up into main sessions: a subagent's spend joins the
		 * session that owns it, and the subagent rows stay on the group for the
		 * expanded view.
		 * @param view - render-facing ledger.
		 * @returns main-session rows, highest spend first.
		 */
		const groupRows = (view) => {
			const groups = new Map();
			for (const [id, entry] of Object.entries(view.sessions)) {
				const root = typeof entry.root === 'string' && entry.root !== '' ? entry.root : rootOf(id);
				let group = groups.get(root);
				if (group === undefined) {
					group = { id: root, title: '', own: {}, spent: {}, lastAt: 0, shared: false, children: [] };
					groups.set(root, group);
				}
				addSpend(group.spent, entry.spent);
				group.lastAt = Math.max(group.lastAt, entry.lastAt);
				group.shared = group.shared || entry.shared === true;
				if (root === id) {
					if (typeof entry.title === 'string' && entry.title !== '') group.title = entry.title;
					addSpend(group.own, entry.spent);
				} else {
					group.children.push({
						id,
						title: typeof entry.title === 'string' && entry.title !== '' ? entry.title : titleOf(id),
						spent: { ...entry.spent },
						lastAt: entry.lastAt,
						shared: entry.shared === true
					});
				}
			}
			const rows = [...groups.values()];
			for (const row of rows) {
				if (row.title === '') row.title = titleOf(row.id);
				row.total = totalOf(row.spent);
				row.ownTotal = totalOf(row.own);
				for (const child of row.children) child.total = totalOf(child.spent);
			}
			return rows;
		};

		/**
		 * Order main rows and sub-session rows the way the popup's sort control
		 * asks. Ties fall back to the other column, so equal amounts still read in
		 * a stable newest-first or largest-first order.
		 * @param items - rows carrying `total` and `lastAt`.
		 * @param order - `{ key: 'amount' | 'time', direction: 'asc' | 'desc' }`.
		 * @returns a new ordered array.
		 */
		const sortRows = (items, order) => {
			const sign = order.direction === 'asc' ? 1 : -1;
			return [...items].sort((left, right) => {
				const byAmount = left.total === right.total ? 0 : left.total > right.total ? 1 : -1;
				const byTime = left.lastAt === right.lastAt ? 0 : left.lastAt > right.lastAt ? 1 : -1;
				const primary = order.key === 'time' ? byTime : byAmount;
				return primary === 0 ? sign * (order.key === 'time' ? byAmount : byTime) : sign * primary;
			});
		};

		/**
		 * The dock occupant. Markup and styling are the borderless pill this chip
		 * has always been; the click is the only addition.
		 * @param props - slot props; `t` is bound to this plugin's namespace.
		 */
		function BalanceChip({ t }) {
			const state = React.useSyncExternalStore(subscribeChip, readChip, readChip);
			if (state.phase === 'hidden') return null;
			const children = [
				h('style', { key: 'css', 'data-plugin': '@local/dsh-balance-ledger' }, CSS),
				h('span', { key: 'label', className: `${PREFIX}__label` }, t('label'))
			];
			if (state.phase === 'unavailable') {
				children.push(h('span', { key: 'value', className: `${PREFIX}__bonus` }, t('unavailable')));
			} else {
				const value = walletsText(state.wallets);
				if (value !== null) {
					children.push(h('span', { key: 'value', className: `${PREFIX}__value` }, value));
				}
				const bonus = walletsText(state.bonuses);
				if (bonus !== null) {
					children.push(h('span', { key: 'bonus', className: `${PREFIX}__bonus` }, `${t('bonus')} ${bonus}`));
				}
			}
			const stamp = state.at === 0 ? '' : t('updated', { time: new Date(state.at).toLocaleTimeString() });
			return h(
				'span',
				{
					className: PREFIX,
					'data-composer-balance': true,
					role: 'button',
					tabIndex: 0,
					title: [stamp, t('open')].filter((line) => line !== '').join(' · '),
					'aria-label': t('open'),
					onClick: () => {
						setPopupOpen(true);
					},
					onKeyDown: (event) => {
						if (event.key === 'Enter' || event.key === ' ') {
							event.preventDefault();
							setPopupOpen(true);
						}
					}
				},
				children
			);
		}

		/** Total recorded spend per currency, across sessions and the unattributed bucket. */
		const totalsOf = (view) => {
			const totals = {};
			const add = (table) => {
				for (const [currency, cents] of Object.entries(table)) {
					totals[currency] = (totals[currency] ?? 0n) + cents;
				}
			};
			for (const entry of Object.values(view.sessions)) add(entry.spent);
			add(view.unattributed);
			return totals;
		};

		/**
		 * The popup: which session the missing balance went to.
		 * @param props - slot props; `t` is bound to this plugin's namespace.
		 */
		function SpendPopup({ t }) {
			const open = React.useSyncExternalStore(subscribePopup, readPopup, readPopup);
			const view = React.useSyncExternalStore(subscribeLedger, readLedger, readLedger);
			const openGroups = React.useSyncExternalStore(subscribeExpanded, readExpanded, readExpanded);
			/* Every hook runs before the closed-state early return: a hook after it
			 * changes the hook count when the popup opens and React throws. */
			const order = React.useSyncExternalStore(subscribeSort, readSort, readSort);
			React.useEffect(() => {
				if (!open) return undefined;
				const onKey = (event) => {
					if (event.key === 'Escape') setPopupOpen(false);
				};
				window.addEventListener('keydown', onKey);
				return () => window.removeEventListener('keydown', onKey);
			}, [open]);
			if (!open) return null;

			const rows = groupRows(view);
			const orderedRows = sortRows(rows, order);
			const totals = totalsOf(view);
			const leader = rows.reduce((max, row) => (row.total > max ? row.total : max), 0n);
			const unattributed = Object.entries(view.unattributed).filter(([, cents]) => cents > 0n);
			const balanceEntries = Object.entries(view.balances).sort(([left], [right]) => left.localeCompare(right));

			/** Currency and amount of one currency table. */
			const moneyOf = (spent) => {
				const currency = Object.keys(spent)[0] ?? 'CNY';
				return { currency, cents: spent[currency] ?? 0n };
			};
			/** Relative bar for one amount, measured against the row it belongs to. */
			const barOf = (cents, base) => {
				const percent = base > 0n ? Number((cents * 1000n) / base) / 10 : 0;
				return h('div', { className: `${MODAL}__bar`, title: `${percent}%` }, [
					h('div', {
						key: 'fill',
						className: `${MODAL}__barFill`,
						style: { width: `${Math.max(percent, 3)}%` }
					})
				]);
			};
			/** One sub-session row, or the main session's own share, under an expanded row. */
			const childRow = (key, label, spent, lastAt, base, tag) => {
				const { currency, cents } = moneyOf(spent);
				return h('tr', { key, className: `${MODAL}__childRow` }, [
					h('td', { key: 'name' }, [
						h('span', { key: 'cell', className: `${MODAL}__cell ${MODAL}__cellChild` }, [
							h('span', { key: 'branch', className: `${MODAL}__branch`, 'aria-hidden': true }, '└'),
							h('span', { key: 'n', className: `${MODAL}__name`, title: label }, label),
							tag === null ? null : h('span', { key: 'tag', className: `${MODAL}__tag` }, tag)
						])
					]),
					h('td', { key: 'spend', className: `${MODAL}__num` }, centsToMoney(cents, currency)),
					h('td', { key: 'share' }, barOf(cents, base)),
					h(
						'td',
						{ key: 'last', className: `${MODAL}__num` },
						lastAt === 0 ? '—' : formatChargeTime(lastAt)
					)
				]);
			};

			/** One segment of the popup's ordering control. */
			const segment = (key, label, active, onClick) =>
				h(
					'button',
					{
						key,
						type: 'button',
						className: active ? `${MODAL}__segItem ${MODAL}__segItemActive` : `${MODAL}__segItem`,
						'aria-pressed': active,
						onClick
					},
					label
				);
			/** Ordering control: by amount or last charge, ascending or descending. */
			const sortBar =
				rows.length === 0
					? null
					: h('div', { key: 'sort', className: `${MODAL}__sort` }, [
							h('span', { key: 'label', className: `${MODAL}__sortLabel` }, t('sortBy')),
							h('div', { key: 'keys', className: `${MODAL}__seg`, role: 'group' }, [
								segment('time', t('sortTime'), order.key === 'time', () => {
									setSort({ key: 'time', direction: order.direction });
								}),
								segment('amount', t('sortAmount'), order.key === 'amount', () => {
									setSort({ key: 'amount', direction: order.direction });
								})
							]),
							h('div', { key: 'dir', className: `${MODAL}__seg`, role: 'group' }, [
								segment('asc', t('sortAsc'), order.direction === 'asc', () => {
									setSort({ key: order.key, direction: 'asc' });
								}),
								segment('desc', t('sortDesc'), order.direction === 'desc', () => {
									setSort({ key: order.key, direction: 'desc' });
								})
							])
						]);

			const stats = [];
			for (const [currency, cents] of balanceEntries) {
				stats.push(
					h('div', { key: `bal-${currency}`, className: `${MODAL}__stat` }, [
						h('span', { key: 'l', className: `${MODAL}__statLabel` }, t('currentBalance')),
						h('span', { key: 'v', className: `${MODAL}__statValue` }, centsToMoney(cents, currency))
					])
				);
			}
			for (const [currency, cents] of Object.entries(totals)) {
				stats.push(
					h('div', { key: `spent-${currency}`, className: `${MODAL}__stat` }, [
						h('span', { key: 'l', className: `${MODAL}__statLabel` }, t('recordedSpend')),
						h('span', { key: 'v', className: `${MODAL}__statValue` }, centsToMoney(cents, currency))
					])
				);
			}
			for (const [currency, cents] of unattributed) {
				stats.push(
					h('div', { key: `un-${currency}`, className: `${MODAL}__stat` }, [
						h('span', { key: 'l', className: `${MODAL}__statLabel` }, t('unattributed')),
						h('span', { key: 'v', className: `${MODAL}__statValue` }, centsToMoney(cents, currency))
					])
				);
			}

			const body = [];
			if (rows.length === 0) {
				body.push(h('div', { key: 'empty', className: `${MODAL}__empty` }, t('empty')));
			} else {
				const head = h('tr', { key: 'head' }, [
					h('th', { key: 'name' }, t('columnSession')),
					h('th', { key: 'spend', className: `${MODAL}__num`, style: { width: '84px' } }, t('columnSpend')),
					h('th', { key: 'share', style: { width: '92px' } }, t('columnShare')),
					h('th', { key: 'last', className: `${MODAL}__num`, style: { width: '104px' } }, t('columnLast'))
				]);
				const cells = orderedRows.flatMap((row) => {
					const { currency, cents } = moneyOf(row.spent);
					const isOpen = openGroups.has(row.id);
					const hasChildren = row.children.length > 0;
					const main = h('tr', { key: row.id }, [
						h('td', { key: 'name' }, [
							h('span', { key: 'cell', className: `${MODAL}__cell` }, [
								hasChildren
									? h(
											'button',
											{
												key: 'toggle',
												type: 'button',
												className: `${MODAL}__toggle`,
												'aria-expanded': isOpen,
												'aria-label': t(isOpen ? 'collapse' : 'expand'),
												title: t(isOpen ? 'collapse' : 'expand'),
												onClick: () => {
													toggleExpanded(row.id);
												}
											},
											h(
												'svg',
												{
													viewBox: '0 0 16 16',
													width: 12,
													height: 12,
													'aria-hidden': true,
													style: {
														transform: isOpen ? 'rotate(90deg)' : 'none',
														transition:
															'transform var(--ds-transition-duration,120ms) var(--ds-ease-in-out,ease)'
													}
												},
												h('path', {
													d: 'M6 3.5 10.5 8 6 12.5',
													fill: 'none',
													stroke: 'currentColor',
													strokeWidth: 1.6,
													strokeLinecap: 'round',
													strokeLinejoin: 'round'
												})
											)
										)
									: h('span', { key: 'toggle', className: `${MODAL}__toggleSpace` }),
								h('span', { key: 'n', className: `${MODAL}__name`, title: row.title }, row.title),
								row.shared ? h('span', { key: 's', className: `${MODAL}__tag` }, t('sharedTag')) : null,
								hasChildren
									? h('span', { key: 'c', className: `${MODAL}__count` }, t('childCount', { count: row.children.length }))
									: null
							])
						]),
						h('td', { key: 'spend', className: `${MODAL}__num` }, centsToMoney(cents, currency)),
						h('td', { key: 'share' }, barOf(cents, leader)),
						h(
							'td',
							{ key: 'last', className: `${MODAL}__num` },
							row.lastAt === 0 ? '—' : formatChargeTime(row.lastAt)
						)
					]);
					if (!isOpen) return [main];
					const extra = [];
					if (hasChildren && row.ownTotal > 0n) {
						extra.push(childRow(`own-${row.id}`, t('ownSpend'), row.own, row.lastAt, row.total, null));
					}
					for (const child of sortRows(row.children, order)) {
						extra.push(
							childRow(
								`child-${child.id}`,
								child.title,
								child.spent,
								child.lastAt,
								row.total,
								child.shared ? t('sharedTag') : null
							)
						);
					}
					return [main, ...extra];
				});
				body.push(
					h('table', { key: 'table', className: `${MODAL}__table` }, [
						h('thead', { key: 'thead' }, head),
						h('tbody', { key: 'tbody' }, cells)
					])
				);
			}

			return h('div', { className: MODAL, role: 'dialog', 'aria-modal': 'true', 'aria-label': t('panelTitle') }, [
				h('div', {
					key: 'mask',
					className: `${MODAL}__mask`,
					onClick: () => {
						setPopupOpen(false);
					}
				}),
				h('div', { key: 'card', className: `${MODAL}__card` }, [
					h('div', { key: 'head', className: `${MODAL}__head` }, [
						h('h2', { key: 'title', className: `${MODAL}__title` }, t('panelTitle')),
						h(
							'button',
							{
								key: 'close',
								type: 'button',
								className: `${MODAL}__close`,
								'aria-label': t('close'),
								title: t('close'),
								onClick: () => {
									setPopupOpen(false);
								}
							},
							h(
								'svg',
								{ viewBox: '0 0 16 16', width: 16, height: 16, 'aria-hidden': true },
								h('path', {
									d: 'M4.22 4.22a.75.75 0 0 1 1.06 0L8 6.94l2.72-2.72a.75.75 0 1 1 1.06 1.06L9.06 8l2.72 2.72a.75.75 0 0 1-1.06 1.06L8 9.06l-2.72 2.72a.75.75 0 0 1-1.06-1.06L6.94 8 4.22 5.28a.75.75 0 0 1 0-1.06z',
									fill: 'currentColor'
								})
							)
						)
					]),
					h('div', { key: 'stats', className: `${MODAL}__stats` }, stats),
					sortBar,
					h('div', { key: 'body', className: `${MODAL}__body` }, body),
					h('div', { key: 'foot', className: `${MODAL}__foot` }, [
						h('div', { key: 'how' }, t('noteHow')),
						h('div', { key: 'group' }, t('noteGroup')),
						h(
							'div',
							{ key: 'since' },
							view.since === 0
								? t('noteSinceEmpty')
								: t('noteSince', { time: new Date(view.since).toLocaleString() })
						)
					])
				])
			]);
		}

		/** Services this Client plugin needs before it activates. */
		const inject = ['slots', 'locale', 'remote', 'remote.account', 'sessions'];

		/**
		 * Subscribe to the account projection, occupy the composer dock, and
		 * register the spend popup.
		 * @param ctx - Client plugin context.
		 */
		function apply(ctx) {
			host = ctx;
			loadLedger();

			ctx.effect(
				() =>
					ctx.locale.register(NS, {
						en: {
							label: 'Balance',
							bonus: 'Bonus',
							unavailable: 'unavailable',
							updated: 'Updated {time}',
							open: 'Show where the balance went',
							panelTitle: 'Where the balance went',
							close: 'Close',
							currentBalance: 'Current balance',
							recordedSpend: 'Recorded spend',
							unattributed: 'Unattributed',
							columnSession: 'Session',
							columnSpend: 'Spend',
							columnShare: 'Share',
							columnLast: 'Last charge',
							sharedTag: 'split',
							expand: 'Expand sub-sessions',
							collapse: 'Collapse sub-sessions',
							childCount: '{count} sub-sessions',
							ownSpend: 'Itself',
							sortBy: 'Sort',
							sortTime: 'Time',
							sortAmount: 'Spend',
							sortAsc: 'Ascending',
							sortDesc: 'Descending',
							empty:
								'No spend recorded yet. A drop in the balance is charged to the sessions running at that moment.',
							noteHow:
								'Amounts are real observed drops in the account balance, charged to the sessions that were running when the drop was seen.',
							noteGroup: 'Sub-session spend is rolled into the session that owns it.',
							noteSince: 'Recording since {time}.',
							noteSinceEmpty: 'Nothing recorded yet.'
						},
						zh: {
							label: '余额',
							bonus: '赠金',
							unavailable: '不可用',
							updated: '更新于 {time}',
							open: '查看余额去向',
							panelTitle: '余额去向',
							close: '关闭',
							currentBalance: '当前余额',
							recordedSpend: '已记录消费',
							unattributed: '未归属',
							columnSession: '会话',
							columnSpend: '消费',
							columnShare: '占比',
							columnLast: '最近扣费',
							sharedTag: '均摊',
							expand: '展开子会话',
							collapse: '收起子会话',
							childCount: '{count} 个子会话',
							ownSpend: '本体',
							sortBy: '排序',
							sortTime: '时间',
							sortAmount: '消费',
							sortAsc: '正序',
							sortDesc: '倒序',
							empty: '还没有记录到消费。余额一旦下降，就会记到当时正在运行的会话上。',
							noteHow: '金额来自余额的实际下降，按看到下降时正在运行的会话归属。',
							noteGroup: '子会话的消费已计入所属主会话。',
							noteSince: '自 {time} 起记录。',
							noteSinceEmpty: '暂无记录。'
						}
					}),
				'balance-ledger: dictionaries'
			);

			/** Request identity for one account call, read at call time. */
			const accountClient = () => ({
				version: CLIENT_VERSION,
				locale: ctx.locale.getSnapshot().active,
				timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60
			});

			let disposed = false;
			let signedIn = false;
			let pending;
			let timer;
			/** Sessions whose agent turn is running right now. */
			const running = new Set();
			/** Sessions whose turn ended recently, with the time it ended. */
			const finished = new Map();

			/** Keep the last good figure on a failed read instead of blanking it. */
			const reportFailure = () => {
				if (snapshot.phase === 'ready') return;
				publish({ phase: 'unavailable', wallets: [], bonuses: [], at: 0 });
			};

			/**
			 * Compare the freshly read wallet totals with the previous sample and
			 * charge every decrease to the sessions that were running.
			 * @param wallets - every wallet Platform reported, recharge and bonus.
			 */
			const accountFor = (wallets) => {
				const totals = {};
				for (const wallet of wallets) {
					const cents = toCents(wallet.balance);
					if (cents === null || cents < 0n) continue;
					const currency =
						typeof wallet.currency === 'string' && wallet.currency !== '' ? wallet.currency : 'CNY';
					totals[currency] = (totals[currency] ?? 0n) + cents;
				}
				const now = Date.now();
				let opened = false;
				for (const [currency, cents] of Object.entries(totals)) {
					const previous = ledger.balances[currency];
					ledger.balances[currency] = cents;
					if (previous === undefined) continue;
					const drop = previous - cents;
					if (drop <= 0n) continue;
					if (!opened) {
						ledger.since = now;
						opened = true;
					}
					const candidates = new Set(running);
					for (const [id, at] of finished) {
						if (now - at <= ATTRIBUTION_GRACE_MS) candidates.add(id);
					}
					const targets = [...candidates];
					if (targets.length === 0) {
						ledger.unattributed[currency] = (ledger.unattributed[currency] ?? 0n) + drop;
						continue;
					}
					const each = drop / BigInt(targets.length);
					let remainder = drop - each * BigInt(targets.length);
					for (const id of targets) {
						const entry = ledger.sessions[id] ?? {
							title: '',
							root: rootOf(id),
							hits: 0,
							lastAt: 0,
							shared: false,
							spent: {}
						};
						const share = each + (remainder > 0n ? 1n : 0n);
						if (remainder > 0n) remainder -= 1n;
						entry.spent[currency] = (entry.spent[currency] ?? 0n) + share;
						entry.hits += 1;
						entry.lastAt = now;
						entry.title = titleOf(id);
						/* Freeze the main-session owner now: a subagent's parent stays
						 * put, and the grouping then survives the session list changing. */
						entry.root = rootOf(id);
						if (targets.length > 1) entry.shared = true;
						ledger.sessions[id] = entry;
					}
				}
				ledger.updatedAt = now;
				republishLedger();
				saveLedger();
			};

			/** Read the wallet for the signed-in account; one read at a time. */
			const refresh = () => {
				if (disposed || !signedIn) {
					hide();
					return Promise.resolve();
				}
				if (pending !== undefined) return pending;
				const work = (async () => {
					let result;
					try {
						result = await ctx.remote.account.getBalance(accountClient());
					} catch (_error) {
						if (!disposed) reportFailure();
						return;
					}
					if (disposed) return;
					const balance = result?.ok === true ? result.value : null;
					if (balance === null || balance?.status !== 'ready') {
						reportFailure();
						return;
					}
					accountFor([...(balance.value ?? []), ...(balance.bonusWallets ?? [])]);
					publish({
						phase: 'ready',
						wallets: balance.value ?? [],
						bonuses: (balance.bonusWallets ?? []).filter((wallet) => Number(wallet.balance) > 0),
						at: Date.now()
					});
				})();
				const tracked = work.finally(() => {
					if (pending === tracked) pending = undefined;
				});
				pending = tracked;
				return tracked;
			};

			/** A poll only runs while the page is visible and an account is stored. */
			const polling = () => signedIn && document.visibilityState === 'visible';

			/** Schedule the next poll at the cadence the current activity deserves. */
			const schedule = () => {
				if (timer !== undefined) {
					clearTimeout(timer);
					timer = undefined;
				}
				if (disposed || !polling()) return;
				const delay = running.size > 0 ? POLL_RUNNING_MS : POLL_IDLE_MS;
				timer = setTimeout(() => {
					timer = undefined;
					void refresh();
					schedule();
				}, delay);
			};

			const stream = ctx.remote.$stream({
				name: 'account',
				open: (signal) => ctx.remote.account.watch(signal),
				ended: () => new Error('account stream ended')
			});
			ctx.effect(
				() => () => {
					disposed = true;
					if (timer !== undefined) clearTimeout(timer);
					timer = undefined;
					return stream.dispose();
				},
				'balance-ledger: account stream'
			);

			(async () => {
				try {
					for await (const frame of stream) {
						const state = frame.value;
						signedIn = (state?.state ?? state)?.status === 'credential-stored';
						frame.accept();
						if (signedIn) {
							void refresh();
							schedule();
						} else {
							running.clear();
							finished.clear();
							hide();
							setPopupOpen(false);
							schedule();
						}
					}
				} catch (_error) {
					/* Disposal and terminal transport failure both land here; the
					 * last known chip stays until the stream is replaced. */
				}
			})();

			/* Turn boundaries are the moments the figure actually moves: a turn
			 * end means the requests it made are billed. */
			ctx.effect(
				() =>
					ctx.remote.$on('api-session/status', (sessionId, isRunning) => {
						if (isRunning === true) {
							running.add(sessionId);
							finished.delete(sessionId);
						} else {
							running.delete(sessionId);
							finished.set(sessionId, Date.now());
						}
						void refresh();
						schedule();
					}),
				'balance-ledger: turn boundaries'
			);

			ctx.effect(() => {
				const wake = () => {
					void refresh();
					schedule();
				};
				const onVisibility = () => {
					wake();
				};
				window.addEventListener('focus', wake);
				document.addEventListener('visibilitychange', onVisibility);
				schedule();
				return () => {
					window.removeEventListener('focus', wake);
					document.removeEventListener('visibilitychange', onVisibility);
					if (timer !== undefined) clearTimeout(timer);
					timer = undefined;
				};
			}, 'balance-ledger: refresh triggers');

			ctx.slots.inject('conversation.composer.dock', () =>
				ctx.slots.register(
					{
						name: 'conversation.composer.dock',
						id: 'account-balance',
						order: -1,
						locale: NS
					},
					BalanceChip
				)
			);

			ctx.slots.inject('shell.overlay', () =>
				ctx.slots.register(
					{
						name: 'shell.overlay',
						id: POPUP_ID,
						locale: NS
					},
					SpendPopup
				)
			);
		}

		return { inject, apply };
	}
});
