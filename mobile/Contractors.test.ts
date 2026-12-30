import { strict as assert } from 'node:assert';
import Module from 'node:module';
import { test } from 'node:test';
import snapshot from '../shared/portfolio.json';

type AnyNode = {
  type: unknown;
  props: Record<string, any>;
  children: unknown[];
};

// Minimal hook harness and RN stubs so we can execute the real Contractors.tsx
// component and pure helpers in Node without extra packages.
let states: any[] = [];
let stateIdx = 0;
let refs: Array<{ current: any }> = [];
let refIdx = 0;
let memos: Array<{ deps: any[]; value: any }> = [];
let memoIdx = 0;
let linkingCanOpen = true;
let linkingOpened: string[] = [];
let linkingThrows = false;

function resetHooks() {
  states = [];
  refs = [];
  memos = [];
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
}

const reactStub = {
  __esModule: true,
  default: {
    createElement(type: unknown, props: Record<string, any> | null, ...children: unknown[]): AnyNode {
      return { type, props: props ?? {}, children };
    },
    Fragment: Symbol('Fragment'),
  },
  createElement(type: unknown, props: Record<string, any> | null, ...children: unknown[]): AnyNode {
    return { type, props: props ?? {}, children };
  },
  Fragment: Symbol('Fragment'),
  useState<T>(initial: T | (() => T)) {
    const idx = stateIdx++;
    if (!(idx in states)) {
      states[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
    }
    const setState = (next: T | ((prev: T) => T)) => {
      states[idx] = typeof next === 'function' ? (next as (prev: T) => T)(states[idx]) : next;
    };
    return [states[idx], setState] as const;
  },
  useRef<T>(initial: T) {
    const idx = refIdx++;
    if (!(idx in refs)) refs[idx] = { current: initial };
    return refs[idx];
  },
  useMemo<T>(factory: () => T, deps: any[]) {
    const idx = memoIdx++;
    const prev = memos[idx];
    const same = prev && prev.deps.length === deps.length && deps.every((d, i) => Object.is(d, prev.deps[i]));
    if (!same) memos[idx] = { deps, value: factory() };
    return memos[idx].value as T;
  },
};

const rnStub = {
  View: 'View',
  Text: 'Text',
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Modal: 'Modal',
  FlatList: 'FlatList',
  StyleSheet: { create: <T extends Record<string, any>>(styles: T) => styles },
  Linking: {
    async canOpenURL() {
      if (linkingThrows) throw new Error('Dialer unavailable');
      return linkingCanOpen;
    },
    async openURL(uri: string) {
      if (linkingThrows) throw new Error('Dialer failed');
      linkingOpened.push(uri);
    },
  },
};

const originalLoad = (Module as any)._load;
(Module as any)._load = function patchedLoad(request: string, parent: unknown, isMain: boolean) {
  if (request === 'react') return reactStub;
  if (request === 'react/jsx-runtime' || request === 'react/jsx-dev-runtime') {
    return {
      jsx: (type: unknown, props: Record<string, any>) => ({ type, props: props ?? {}, children: props?.children ? [props.children] : [] }),
      jsxs: (type: unknown, props: Record<string, any>) => ({ type, props: props ?? {}, children: props?.children ? [props.children] : [] }),
      Fragment: reactStub.Fragment,
    };
  }
  if (request === 'react-native') return rnStub;
  if (request === '@expo/vector-icons/Feather') return { __esModule: true, default: 'Feather' };
  return originalLoad.call(this, request, parent, isMain);
};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const mod = require('./Contractors');
const Contractors = mod.default as (props: any) => AnyNode;
const {
  buildTelUri,
  filterContractors,
  formatContactLine,
  normalizeContractorInput,
  validateContractorInput,
} = mod;

function render(props: any): AnyNode {
  stateIdx = 0;
  refIdx = 0;
  memoIdx = 0;
  return Contractors(props);
}

function collectNodes(node: unknown, out: AnyNode[] = []): AnyNode[] {
  if (!node || typeof node !== 'object') return out;
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, out);
    return out;
  }
  const el = node as AnyNode;
  if ('type' in el && 'props' in el) {
    out.push(el);
    if (el.type === 'FlatList' && Array.isArray(el.props.data)) {
      if (el.props.data.length === 0 && el.props.ListEmptyComponent) {
        collectNodes(el.props.ListEmptyComponent, out);
      }
      for (const item of el.props.data) {
        if (typeof el.props.renderItem === 'function') {
          collectNodes(el.props.renderItem({ item }), out);
        }
      }
    }
    if (el.props.children) collectNodes(el.props.children, out);
    if (Array.isArray(el.children)) collectNodes(el.children, out);
  }
  return out;
}

function findByLabel(tree: AnyNode, label: string): AnyNode {
  const match = collectNodes(tree).find(n => n.props.accessibilityLabel === label);
  assert.ok(match, `Expected element with accessibilityLabel="${label}"`);
  return match;
}

function collectText(node: unknown): string {
  if (node == null || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(' ');
  const el = node as AnyNode;
  const parts: string[] = [];
  if (el.props?.children) parts.push(collectText(el.props.children));
  if (Array.isArray(el.children)) parts.push(collectText(el.children));
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

test('buildTelUri accepts clean numbers and rejects extras or URIs', () => {
  for (const item of snapshot.contractors) {
    assert.match(buildTelUri(item.phone) ?? '', /^tel:\+141655501\d{2}$/);
  }
  assert.equal(buildTelUri('(416) 555-0199'), 'tel:4165550199');
  assert.equal(buildTelUri('+1 416 555 0100;ext=9'), null);
  assert.equal(buildTelUri('+1 416 555 0100\n'), null);
  assert.equal(buildTelUri('tel:+14165550100'), null);
  assert.equal(buildTelUri('416-555-CALL'), null);
  assert.equal(buildTelUri('1234'), null);
  assert.equal(buildTelUri(''), null);
});

test('validation and search handle multi-word matching, soft deletes and contact rules', () => {
  assert.deepEqual(
    normalizeContractorInput({ name: '  Oak   Plumbing ', trade: ' Plumbing ', phone: ' 416  555 0100 ', email: ' ops@oak.invalid ' }),
    { name: 'Oak Plumbing', trade: 'Plumbing', phone: '416 555 0100', email: 'ops@oak.invalid' },
  );
  assert.ok(validateContractorInput({ name: '', trade: '', phone: '', email: '' }).name);
  assert.ok(validateContractorInput({ name: 'Oak', trade: 'Plumbing', phone: '', email: '' }).contact);
  assert.ok(validateContractorInput({ name: 'Oak', trade: 'Plumbing', phone: '+1 416 555 0100;ext=2', email: '' }).phone);
  assert.ok(validateContractorInput({ name: 'Oak', trade: 'Plumbing', phone: '', email: 'mailto:a@b.invalid' }).email);
  assert.deepEqual(validateContractorInput({ name: 'Oak', trade: 'Plumbing', phone: '', email: 'a@b.invalid' }), {});
  assert.deepEqual(validateContractorInput({ name: 'Oak', trade: 'Plumbing', phone: '416-555-0100', email: '' }), {});

  const list = [
    ...snapshot.contractors.slice(0, 3),
    { contractorId: 'C99', name: 'Deleted Electric', trade: 'Electrical', phone: '416-555-0199', email: 'x@example.invalid', active: false },
  ];
  assert.equal(filterContractors(list, '').length, 3);
  assert.deepEqual(
    filterContractors(list, 'north 0101').map((c: any) => c.contractorId),
    ['C02'],
  );
  assert.equal(filterContractors(list, 'deleted').length, 0);
  assert.equal(formatContactLine({ contractorId: '1', name: 'A', trade: 'B', phone: '416-555-0100', email: '' }), '416-555-0100');
});

test('directory mode supports add retry idempotency, edit, cancel delete and confirm delete', async () => {
  resetHooks();
  let items = snapshot.contractors.slice(0, 2);
  const createOps: string[] = [];
  let failNextCreate = true;
  const deletedOps: Array<{ id: string; op: string }> = [];

  const props = () => ({
    contractors: items,
    onCreate: async (input: any, opId: string) => {
      createOps.push(opId);
      if (failNextCreate) {
        failNextCreate = false;
        throw new Error('Network offline');
      }
      const created = { contractorId: 'C-new', ...input, revision: 1, active: true };
      items = [...items, created];
      return created;
    },
    onUpdate: async (target: any, input: any) => {
      const updated = { ...target, ...input, revision: (target.revision ?? 1) + 1 };
      items = items.map(c => (c.contractorId === target.contractorId ? updated : c));
      return updated;
    },
    onDelete: async (target: any, opId: string) => {
      deletedOps.push({ id: target.contractorId, op: opId });
      items = items.filter(c => c.contractorId !== target.contractorId);
    },
  });

  // Search narrows list and clears back.
  let tree = render(props());
  findByLabel(tree, 'Search contractors').props.onChangeText('plumbing');
  tree = render(props());
  assert.equal(collectNodes(tree).find(n => n.type === 'FlatList')!.props.data.length, 1);
  findByLabel(tree, 'Clear contractor search').props.onPress();
  tree = render(props());
  assert.equal(collectNodes(tree).find(n => n.type === 'FlatList')!.props.data.length, 2);

  // Open + form, fail once, verify form keeps inputs and retry reuses exact operationId.
  findByLabel(tree, 'Add contractor').props.onPress();
  tree = render(props());
  findByLabel(tree, 'Company name').props.onChangeText('Harbour Paint');
  findByLabel(tree, 'Trade').props.onChangeText('Painting');
  findByLabel(tree, 'Phone').props.onChangeText('+1 416 555 0177');
  tree = render(props());
  await findByLabel(tree, 'Save contractor').props.onPress();
  tree = render(props());
  assert.equal(findByLabel(tree, 'Company name').props.value, 'Harbour Paint');
  assert.match(collectText(tree), /Network offline/);

  await findByLabel(tree, 'Save contractor').props.onPress();
  assert.equal(createOps.length, 2);
  assert.equal(createOps[0], createOps[1]);
  tree = render(props());
  assert.equal(items.length, 3);

  // Edit the new contractor.
  findByLabel(tree, 'Harbour Paint, Painting').props.onPress();
  tree = render(props());
  findByLabel(tree, 'Edit Harbour Paint').props.onPress();
  tree = render(props());
  findByLabel(tree, 'Trade').props.onChangeText('Drywall');
  tree = render(props());
  await findByLabel(tree, 'Save changes').props.onPress();
  tree = render(props());
  assert.equal(items.find(c => c.contractorId === 'C-new')?.trade, 'Drywall');

  // Cancel delete leaves contractor intact.
  findByLabel(tree, 'Harbour Paint, Drywall').props.onPress();
  tree = render(props());
  findByLabel(tree, 'Delete Harbour Paint').props.onPress();
  tree = render(props());
  assert.match(collectText(tree), /Past correspondence, quotes, and assignments will remain intact/);
  findByLabel(tree, 'Cancel remove contractor').props.onPress();
  tree = render(props());
  assert.equal(items.length, 3);
  assert.equal(deletedOps.length, 0);

  // Confirm delete removes from active directory.
  findByLabel(tree, 'Harbour Paint, Drywall').props.onPress();
  tree = render(props());
  findByLabel(tree, 'Delete Harbour Paint').props.onPress();
  tree = render(props());
  await findByLabel(tree, 'Confirm remove contractor').props.onPress();
  tree = render(props());
  assert.equal(items.length, 2);
  assert.equal(deletedOps.length, 1);
  assert.equal(deletedOps[0].id, 'C-new');
});

test('picker mode supports skip, dialer-only call, failed dialer and email handoff', async () => {
  resetHooks();
  linkingCanOpen = true;
  linkingThrows = false;
  linkingOpened = [];

  let skipped = 0;
  let emailed: string | null = null;
  const dialEvents: string[] = [];
  const props = {
    contractors: [snapshot.contractors[0]],
    mode: 'picker',
    offline: true,
    orderSummary: '1 item selected · Maple Court 210',
    onSkip: () => { skipped += 1; },
    onEmail: (c: any) => { emailed = c.contractorId; },
    onDialOpened: (_c: any, tel: string) => { dialEvents.push(tel); },
  };

  let tree = render(props);
  assert.match(collectText(tree), /Offline/);
  findByLabel(tree, 'Skip contractor contact').props.onPress();
  assert.equal(skipped, 1);

  // Call opens number-only tel: URI and never triggers email or fakes contact.
  findByLabel(tree, 'North Plumbing, Plumbing').props.onPress();
  tree = render(props);
  await findByLabel(tree, 'Call North Plumbing').props.onPress();
  tree = render(props);
  assert.deepEqual(linkingOpened, ['tel:+14165550100']);
  assert.deepEqual(dialEvents, ['tel:+14165550100']);
  assert.equal(emailed, null);
  assert.match(collectText(tree), /does not prove or record contact/);

  // Unavailable dialer surfaces error without recording contact.
  linkingCanOpen = false;
  findByLabel(tree, 'North Plumbing, Plumbing').props.onPress();
  tree = render(props);
  await findByLabel(tree, 'Call North Plumbing').props.onPress();
  tree = render(props);
  assert.equal(dialEvents.length, 1);
  assert.match(collectText(tree), /No phone dialer is available/);

  // Email hands off cleanly.
  findByLabel(tree, 'Email North Plumbing').props.onPress();
  assert.equal(emailed, 'C01');
});

test('standalone fallback mode and external soft-delete close active details cleanly', async () => {
  resetHooks();
  let list = [snapshot.contractors[0]];
  let tree = render({ contractors: list });

  // Adding without onCreate updates local fallback state and shows P3-pending note on Email.
  findByLabel(tree, 'Add contractor').props.onPress();
  tree = render({ contractors: list });
  findByLabel(tree, 'Company name').props.onChangeText('Pine HVAC');
  findByLabel(tree, 'Trade').props.onChangeText('HVAC');
  findByLabel(tree, 'Email').props.onChangeText('service@pine-hvac.invalid');
  tree = render({ contractors: list });
  await findByLabel(tree, 'Save contractor').props.onPress();
  tree = render({ contractors: list });
  assert.equal(collectNodes(tree).find(n => n.type === 'FlatList')!.props.data.length, 2);

  findByLabel(tree, 'Pine HVAC, HVAC').props.onPress();
  tree = render({ contractors: list });
  findByLabel(tree, 'Email Pine HVAC').props.onPress();
  tree = render({ contractors: list });
  assert.match(collectText(tree), /No message was sent/);

  // Soft-deleting the currently open contractor in controlled mode hides its detail modal immediately.
  resetHooks();
  let controlled: any[] = [snapshot.contractors[0]];
  const noop = () => {};
  tree = render({ contractors: controlled, onDelete: noop });
  findByLabel(tree, 'North Plumbing, Plumbing').props.onPress();
  tree = render({ contractors: controlled, onDelete: noop });
  assert.equal(collectNodes(tree).find(n => n.type === 'Modal')!.props.visible, true);

  controlled = [{ ...snapshot.contractors[0], active: false }];
  tree = render({ contractors: controlled, onDelete: noop });
  assert.equal(collectNodes(tree).find(n => n.type === 'Modal')!.props.visible, false);
});
