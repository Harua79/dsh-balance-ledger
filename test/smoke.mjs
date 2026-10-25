/**
 * Smoke test for the dsh-balance-ledger client module.
 *
 * It loads the real client.js with stub React / Cordis surfaces, then drives the
 * plugin through a signed-in frame, balance samples for a main session, a
 * subagent and a second main session, and checks:
 *  - the balance chip keeps its original pill markup and opens the popup;
 *  - subagent spend is rolled into its main session and folds/unfolds;
 *  - the popup orders rows by amount or time, ascending or descending.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const CLIENT =
  process.env.BALANCE_CHIP_CLIENT ?? join(dirname(fileURLToPath(import.meta.url)), '..', 'client.js');

const failures = [];
const check = (label, condition, detail = '') => {
  if (condition) console.log(`ok   ${label}`);
  else {
    console.log(`FAIL ${label}${detail === '' ? '' : ` — ${detail}`}`);
    failures.push(label);
  }
};

//#region stubs

const registered = [];
const store = new Map();
const windowListeners = new Map();
globalThis.window = {
  addEventListener: (type, listener) => windowListeners.set(type, listener),
  removeEventListener: () => {},
  localStorage: {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, value)
  },
  __ModuleLoader__: {
    load: (registration) => registered.push(registration)
  }
};
globalThis.document = {
  visibilityState: 'visible',
  addEventListener() {},
  removeEventListener() {}
};

/** Hooks called during the current stub render; a changing count is a React error. */
let hookCalls = 0;

const React = {
  createElement: (type, props, ...children) => ({
    type,
    props: props ?? {},
    children: children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false)
  }),
  memo: (component) => component,
  useSyncExternalStore: (_subscribe, getSnapshot) => {
    hookCalls += 1;
    return getSnapshot();
  },
  useEffect: (effect) => {
    hookCalls += 1;
    effect();
  }
};

/** Render one component and fail the test if its hook count drifts between renders. */
const hookCounts = new Map();
const renderWithHooks = (component, props) => {
  hookCalls = 0;
  const element = component(props);
  const previous = hookCounts.get(component);
  if (previous !== undefined && previous !== hookCalls) {
    failures.push(`hook count changed for ${component.name || 'component'}`);
    console.log(
      `FAIL hook count changed for ${component.name || 'component'} — ${previous} -> ${hookCalls} ` +
        '(a hook ran after an early return)'
    );
  }
  hookCounts.set(component, hookCalls);
  return element;
};

const requires = { react: React };

//#endregion

new Function(readFileSync(CLIENT, 'utf8'))();
const registration = registered[0];
check('registers exactly one module', registered.length === 1, `got ${registered.length}`);
const PACKAGE = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8'));
check('module id is the package name', registration?.id === PACKAGE.name, registration?.id);

const plugin = registration.factory((name) => {
  if (!(name in requires)) throw new Error(`unexpected require("${name}")`);
  return requires[name];
});
check('factory exports inject list', Array.isArray(plugin.inject), JSON.stringify(plugin.inject));
check(
  'inject covers slots/locale/remote/account/sessions',
  ['slots', 'locale', 'remote', 'remote.account', 'sessions'].every((name) => plugin.inject.includes(name)),
  plugin.inject.join(',')
);
check('no longer needs the layout service', !plugin.inject.includes('layout'), plugin.inject.join(','));

//#region context stub

const components = new Map();
const listeners = new Map();
let balanceCents = 1000n; // ¥10.00
let balanceReads = 0;

/** sess-2 is a subagent session owned by sess-1; sess-3 is a second main session. */
const SESSIONS = {
  'sess-1': { displayTitle: '演示会话' },
  'sess-2': { displayTitle: '子代理 · 检索', parentId: 'sess-1', origin: 'subagent' },
  'sess-3': { displayTitle: '另一个会话' }
};

const frame = { value: { status: 'credential-stored' }, accept() {} };

const ctx = {
  effect(fn) {
    const dispose = fn();
    return typeof dispose === 'function' ? dispose : () => {};
  },
  on() {},
  locale: {
    register: () => () => {},
    bind: () => (key, params) => (params === undefined ? key : `${key}(${Object.values(params).join(',')})`),
    getSnapshot: () => ({ active: 'zh-CN' })
  },
  slots: {
    inject(name, callback) {
      callback();
    },
    register(options, component) {
      components.set(options.key ?? options.id, component);
      return () => {};
    }
  },
  remote: {
    $stream: () =>
      (async function* () {
        yield frame;
      })(),
    $on: (event, listener) => {
      listeners.set(event, listener);
      return () => {};
    },
    account: {
      getBalance: async () => {
        balanceReads += 1;
        const whole = balanceCents / 100n;
        const cents = (balanceCents % 100n).toString().padStart(2, '0');
        return {
          ok: true,
          value: {
            status: 'ready',
            value: [{ balance: `${whole}.${cents}`, currency: 'CNY' }],
            bonusWallets: []
          }
        };
      },
      watch: () => (async function* () {})()
    }
  },
  sessions: {
    list: {
      getSnapshot: () => ({ byId: SESSIONS })
    }
  }
};

plugin.apply(ctx);

const settle = async () => {
  for (let index = 0; index < 12; index += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
};

/** Depth-first walk of the stub element tree. */
const walk = (node, visit) => {
  if (node === null || node === undefined || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node);
  walk(node.children, visit);
};
const findAll = (node, predicate) => {
  const found = [];
  walk(node, (candidate) => {
    if (predicate(candidate)) found.push(candidate);
  });
  return found;
};
const byClass = (node, className) =>
  findAll(
    node,
    (candidate) =>
      typeof candidate.props?.className === 'string' &&
      candidate.props.className.split(' ').includes(className)
  );
/** Body rows of the spend table, in rendered order. */
const bodyRows = (popup) => {
  const table = byClass(popup, 'dshBalanceLedgerModal__table')[0];
  return table.children[1].children;
};
/** Header cells of the spend table. */
const headerCells = (popup) => {
  const table = byClass(popup, 'dshBalanceLedgerModal__table')[0];
  return table.children[0].children[0].children;
};
/** Click one segment of the ordering control by its rendered label. */
const clickSegment = (popup, label) => {
  const item = byClass(popup, 'dshBalanceLedgerModal__segItem').find((node) => node.children.includes(label));
  if (item === undefined) throw new Error(`no sort segment labelled ${label}`);
  item.props.onClick();
};

//#endregion

await settle();

check('registers the composer dock occupant', components.has('account-balance'));
check('registers the overlay popup', components.has('balance-spend-popup'));

const t = (key, params) => (params === undefined ? key : `${key}(${Object.values(params).join(',')})`);
const render = () => renderWithHooks(components.get('balance-spend-popup'), { t });
const renderChip = () => renderWithHooks(components.get('account-balance'), { t });

const chip = renderChip();
check('chip keeps its span markup', chip.type === 'span', String(chip.type));
check('chip shows the balance', JSON.stringify(chip.children).includes('¥10.00'), JSON.stringify(chip.children));
check('popup is closed until the chip is clicked', render() === null, 'popup rendered while closed');
chip.props.onClick();
check('chip click opens the popup', render() !== null, 'popup did not open');

// A clock the test drives, so attribution windows and row times are deterministic.
const realNow = Date.now;
let offset = 0;
Date.now = () => realNow() + offset;

// sess-1 turn: ¥0.50.
listeners.get('api-session/status')('sess-1', true);
await settle();
balanceCents = 950n;
listeners.get('api-session/status')('sess-1', false);
await settle();

// sess-2 (subagent) turn five minutes later: ¥0.30, past sess-1's grace window.
offset += 5 * 60 * 1000;
listeners.get('api-session/status')('sess-2', true);
await settle();
balanceCents = 920n;
listeners.get('api-session/status')('sess-2', false);
await settle();

// sess-3 (second main session) turn five minutes later: ¥0.50.
offset += 5 * 60 * 1000;
listeners.get('api-session/status')('sess-3', true);
await settle();
balanceCents = 870n;
listeners.get('api-session/status')('sess-3', false);
await settle();

check('balance was read', balanceReads >= 4, String(balanceReads));

//#region grouping

const collapsed = render();
const collapsedText = JSON.stringify(collapsed);
check('popup is a dialog', collapsed.props.role === 'dialog', JSON.stringify(collapsed.props));
check('main row keeps the main session title', collapsedText.includes('演示会话'), 'main title missing');
check('subagent spend is rolled into the main session', collapsedText.includes('¥0.80'), 'rolled-up total missing');
check('subagent row is folded away', !collapsedText.includes('子代理'), 'subagent row visible while collapsed');
check(
  'main row announces its sub-sessions',
  byClass(collapsed, 'dshBalanceLedgerModal__count').some((node) => JSON.stringify(node.children).includes('1')),
  JSON.stringify(byClass(collapsed, 'dshBalanceLedgerModal__count').map((node) => node.children))
);
check('two main sessions are listed', bodyRows(collapsed).length === 2, String(bodyRows(collapsed).length));
check(
  'charge time column is fixed-width so the timestamp is not clipped',
  /^\d+px$/.test(headerCells(collapsed)[3]?.props?.style?.width ?? ''),
  JSON.stringify(headerCells(collapsed)[3]?.props?.style)
);
check(
  'session column takes the remaining width',
  headerCells(collapsed)[0]?.props?.style?.width === undefined,
  JSON.stringify(headerCells(collapsed)[0]?.props?.style)
);

const toggles = byClass(collapsed, 'dshBalanceLedgerModal__toggle');
check('only the session with sub-sessions is expandable', toggles.length === 1, String(toggles.length));
toggles[0].props.onClick();

const expanded = render();
const expandedText = JSON.stringify(expanded);
check('expanding reveals the subagent row', expandedText.includes('子代理'), 'subagent row missing');
check('subagent row shows its own amount', expandedText.includes('¥0.30'), 'subagent amount missing');
check('expanded view splits out the main session own share', expandedText.includes('¥0.50'), 'own share missing');
check(
  'own share is labelled',
  byClass(expanded, 'dshBalanceLedgerModal__name').some((node) => node.children.includes('ownSpend')),
  JSON.stringify(byClass(expanded, 'dshBalanceLedgerModal__name').map((node) => node.children))
);
check(
  'expanded row count includes own share and subagent',
  bodyRows(expanded).length === 4,
  String(bodyRows(expanded).length)
);

const CHARGE_TIME = /\d{2}\/\d{2} \d{2}:\d{2}/;
check(
  'charge time renders as 月/日 时:分',
  CHARGE_TIME.test(expandedText),
  JSON.stringify(byClass(expanded, 'dshBalanceLedgerModal__table').map((node) => JSON.stringify(node)))
);
check(
  'sub-session rows share the charge time format',
  CHARGE_TIME.test(JSON.stringify(byClass(expanded, 'dshBalanceLedgerModal__childRow'))),
  'child rows do not use 月/日 时:分'
);

byClass(expanded, 'dshBalanceLedgerModal__toggle')[0].props.onClick();
check(
  'collapsing folds the subagent row again',
  !JSON.stringify(render()).includes('子代理'),
  'subagent row stayed visible'
);

//#endregion

//#region sorting

const firstRow = (popup) => JSON.stringify(bodyRows(popup)[0].children[0]);
check('default order is spend descending', firstRow(render()).includes('演示会话'), firstRow(render()));

clickSegment(render(), 'sortTime');
check('switching to time keeps the descending direction', firstRow(render()).includes('另一个会话'), firstRow(render()));

clickSegment(render(), 'sortAsc');
check('ascending time lists the oldest charge first', firstRow(render()).includes('演示会话'), firstRow(render()));

clickSegment(render(), 'sortAmount');
check('ascending spend lists the smallest first', firstRow(render()).includes('另一个会话'), firstRow(render()));

clickSegment(render(), 'sortDesc');
check('descending spend restores the largest first', firstRow(render()).includes('演示会话'), firstRow(render()));

check(
  'active segments are marked',
  byClass(render(), 'dshBalanceLedgerModal__segItemActive').length === 2,
  String(byClass(render(), 'dshBalanceLedgerModal__segItemActive').length)
);

//#endregion

const persisted = store.get('dsh-balance-chip.ledger.v1');
check('ledger persisted', typeof persisted === 'string' && persisted.length > 0);
if (typeof persisted === 'string') {
  const parsed = JSON.parse(persisted);
  check(
    'ledger keeps the subagent record separate',
    parsed.sessions?.['sess-2']?.spent?.CNY === '30',
    JSON.stringify(parsed.sessions?.['sess-2'])
  );
  check(
    'ledger freezes the main-session owner',
    parsed.sessions?.['sess-2']?.root === 'sess-1',
    JSON.stringify(parsed.sessions?.['sess-2']?.root)
  );
  check(
    'ledger recorded no unattributed spend',
    Object.keys(parsed.unattributed ?? {}).length === 0,
    JSON.stringify(parsed.unattributed)
  );
}

// A drop that arrives long after every turn ended, with nothing running, must
// stay unattributed rather than being charged to the last session again.
offset += 10 * 60 * 1000;
balanceCents = 850n;
windowListeners.get('focus')();
await settle();
Date.now = realNow;

const parsedEnd = JSON.parse(store.get('dsh-balance-chip.ledger.v1'));
check(
  'late drop with no running session is unattributed',
  parsedEnd.unattributed?.CNY === '20',
  JSON.stringify(parsedEnd.unattributed)
);

const finalPopup = render();
check(
  'clicking the mask closes the popup',
  (() => {
    finalPopup.children[0].props.onClick();
    return render() === null;
  })(),
  'popup stayed open'
);

console.log('');
if (failures.length === 0) console.log('ALL CHECKS PASSED');
else console.log(`${failures.length} CHECK(S) FAILED: ${failures.join('; ')}`);
/* The plugin keeps a poll timer alive; end the process on purpose. */
process.exit(failures.length === 0 ? 0 : 1);
