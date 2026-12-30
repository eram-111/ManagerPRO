import { waitForResponse } from './requestTimeout';
import React, { useMemo, useRef, useState } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';
import Feather from '@expo/vector-icons/Feather';
import { ink, line, muted, teal, ui } from './theme';

export type Contractor = {
  contractorId: string;
  name: string;
  trade: string;
  phone: string;
  email: string;
  revision?: number;
  active?: boolean;
  createdAt?: string;
  updatedAt?: string;
  deletedAt?: string | null;
};

export type ContractorInput = {
  name: string;
  trade: string;
  phone: string;
  email: string;
};

export type ContractorErrors = Partial<Record<keyof ContractorInput | 'contact', string>>;

export type ContractorsProps = {
  contractors: Contractor[];
  mode?: 'directory' | 'picker';
  query?: string;
  onQueryChange?: (next: string) => void;
  orderSummary?: string;
  offline?: boolean;
  onBack?: () => void;
  onSkip?: () => void;
  onCreate?: (input: ContractorInput, operationId: string) => Promise<Contractor> | Contractor;
  onUpdate?: (
    contractor: Contractor,
    input: ContractorInput,
    operationId: string,
  ) => Promise<Contractor> | Contractor;
  onDelete?: (contractor: Contractor, operationId: string) => Promise<void> | void;
  onEmail?: (contractor: Contractor) => void;
  onDialOpened?: (contractor: Contractor, telUri: string) => void;
  onDial?: (contractor: Contractor, telUri: string) => Promise<boolean> | boolean;
};

const PHONE_CHARS = /^\+?[0-9 \-().]+$/;
const PHONE_DIGITS = /^\+?[0-9]{7,15}$/;
const PHONE_BAD_SEQ = /(?:--|\.\.|\(\(|\)\)|\(\)|\+ )/;
const EMAIL_LOCAL_BAD_CHARS = /[\s,;<>\"'\\/@?:#%]/;
const EMAIL_DOMAIN_LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const EMAIL_TLD = /^[A-Za-z]{2,63}$/;
const FORBIDDEN_CTRL_FMT = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;

const EMPTY_INPUT: ContractorInput = { name: '', trade: '', phone: '', email: '' };
let idSequence = 0;

function randomSuffix(): string {
  const cryptoObj = (globalThis as { crypto?: { getRandomValues?: (arr: Uint32Array) => Uint32Array } }).crypto;
  if (cryptoObj?.getRandomValues) {
    const bytes = new Uint32Array(2);
    cryptoObj.getRandomValues(bytes);
    return Array.from(bytes, n => n.toString(36)).join('').slice(0, 10);
  }
  return Math.random().toString(36).slice(2, 10);
}

function makeOperationId(): string {
  idSequence += 1;
  return `op-ctr-${Date.now().toString(36)}-${idSequence.toString(36)}-${randomSuffix()}`;
}

function makeContractorId(): string {
  idSequence += 1;
  return `ctr-${Date.now().toString(36)}-${idSequence.toString(36)}-${randomSuffix()}`;
}

function hasForbiddenChars(value: string): boolean {
  if (FORBIDDEN_CTRL_FMT.test(value)) return true;
  // Reject lone UTF-16 surrogates while still allowing valid surrogate-pair emoji.
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
      if (next < 0xdc00 || next > 0xdfff) return true;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}

function hasBalancedPhoneParens(value: string): boolean {
  let depth = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '(') {
      depth += 1;
      if (depth > 1) return false;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

function isValidEmail(cleaned: string): boolean {
  if (cleaned.length > 254 || cleaned.toLowerCase().startsWith('mailto:')) return false;
  const parts = cleaned.split('@');
  if (parts.length !== 2) return false;
  const [local, domain] = parts;
  if (!local || !domain || local.length > 64) return false;
  if (local.startsWith('.') || local.endsWith('.') || local.includes('..')) return false;
  if (EMAIL_LOCAL_BAD_CHARS.test(local)) return false;
  if (!/^[\x00-\x7f]+$/.test(domain)) return false;
  const labels = domain.split('.');
  if (labels.length < 2) return false;
  if (!labels.every(label => EMAIL_DOMAIN_LABEL.test(label))) return false;
  return EMAIL_TLD.test(labels[labels.length - 1]);
}

function collapseSpaces(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function buildTelUri(phone: string): string | null {
  if (hasForbiddenChars(phone)) return null;
  const trimmed = phone.replace(/\u00a0/g, ' ').trim();
  if (!trimmed || trimmed.length > 40) return null;
  if (!PHONE_CHARS.test(trimmed) || PHONE_BAD_SEQ.test(trimmed)) return null;
  if (!'+0123456789('.includes(trimmed[0]) || !'0123456789)'.includes(trimmed[trimmed.length - 1])) {
    return null;
  }
  if (!hasBalancedPhoneParens(trimmed)) return null;
  const compact = trimmed.replace(/[ \-().]/g, '');
  if (!PHONE_DIGITS.test(compact)) return null;
  return `tel:${compact}`;
}

export function normalizeContractorInput(input: ContractorInput): ContractorInput {
  return {
    name: collapseSpaces(input.name),
    trade: collapseSpaces(input.trade),
    phone: collapseSpaces(input.phone),
    email: input.email.trim(),
  };
}

export function validateContractorInput(input: ContractorInput): ContractorErrors {
  const cleaned = normalizeContractorInput(input);
  const errors: ContractorErrors = {};

  if (!cleaned.name) {
    errors.name = 'Company name is required.';
  } else if (hasForbiddenChars(input.name)) {
    errors.name = 'Company name contains unsupported characters.';
  } else if (cleaned.name.length > 120) {
    errors.name = 'Company name must be 120 characters or fewer.';
  }

  if (!cleaned.trade) {
    errors.trade = 'Trade is required.';
  } else if (hasForbiddenChars(input.trade)) {
    errors.trade = 'Trade contains unsupported characters.';
  } else if (cleaned.trade.length > 80) {
    errors.trade = 'Trade must be 80 characters or fewer.';
  }

  if (cleaned.phone) {
    if (hasForbiddenChars(input.phone) || !buildTelUri(input.phone)) {
      errors.phone = 'Enter a valid phone number (7–15 digits, optional leading +).';
    }
  }

  if (cleaned.email) {
    if (hasForbiddenChars(input.email) || !isValidEmail(cleaned.email)) {
      errors.email = 'Enter a valid email address.';
    }
  }

  if (!cleaned.phone && !cleaned.email) {
    errors.contact = 'Enter at least a phone number or an email address.';
  }

  return errors;
}

export function filterContractors(contractors: Contractor[], query: string): Contractor[] {
  const words = query.toLowerCase().trim().split(/\s+/).filter(Boolean);
  return contractors
    .filter(item => item.active !== false)
    .filter(item => {
      if (!words.length) return true;
      const digits = item.phone.replace(/[^0-9]/g, '');
      const haystack = `${item.name} ${item.trade} ${item.phone} ${item.email} ${digits}`.toLowerCase();
      return words.every(word => haystack.includes(word));
    })
    .slice()
    .sort((a, b) => {
      const nameDiff = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
      if (nameDiff !== 0) return nameDiff;
      const tradeDiff = a.trade.toLowerCase().localeCompare(b.trade.toLowerCase());
      if (tradeDiff !== 0) return tradeDiff;
      return a.contractorId.localeCompare(b.contractorId);
    });
}

async function openSystemDialer(telUri: string): Promise<boolean> {
  // Call openURL directly instead of canOpenURL so iOS/Android 11+ visibility
  // restrictions (LSApplicationQueriesSchemes / <queries>) do not hide an
  // available phone dialer.
  try {
    await Linking.openURL(telUri);
    return true;
  } catch {
    return false;
  }
}

export function formatContactLine(item: Contractor): string {
  return [item.phone.trim(), item.email.trim()].filter(Boolean).join(' · ');
}

export default function Contractors({
  contractors,
  mode = 'directory',
  query: controlledQuery,
  onQueryChange,
  orderSummary,
  offline = false,
  onBack,
  onSkip,
  onCreate,
  onUpdate,
  onDelete,
  onEmail,
  onDialOpened,
  onDial,
}: ContractorsProps) {
  const [internalQuery, setInternalQuery] = useState('');
  const [localRecords, setLocalRecords] = useState<Contractor[] | null>(null);
  const [selected, setSelected] = useState<Contractor | null>(null);
  const [formVisible, setFormVisible] = useState(false);
  const [editing, setEditing] = useState<Contractor | null>(null);
  const [form, setForm] = useState<ContractorInput>(EMPTY_INPUT);
  const [fieldErrors, setFieldErrors] = useState<ContractorErrors>({});
  const [formError, setFormError] = useState('');
  const [confirmDelete, setConfirmDelete] = useState<Contractor | null>(null);
  const [deleteError, setDeleteError] = useState('');
  const [statusNotice, setStatusNotice] = useState('');
  const [actionError, setActionError] = useState('');
  const [saving, setSaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [dialing, setDialing] = useState(false);

  const pendingSaveOpRef = useRef<{ signature: string; id: string } | null>(null);
  const pendingDeleteOpRef = useRef<{ contractorId: string; id: string } | null>(null);
  const savingLockRef = useRef(false);
  const deletingLockRef = useRef(false);
  const dialingLockRef = useRef(false);

  const isControlledMutations = Boolean(onCreate || onUpdate || onDelete);
  const canCreate = !isControlledMutations || Boolean(onCreate);
  const canUpdate = !isControlledMutations || Boolean(onUpdate);
  const canDelete = !isControlledMutations || Boolean(onDelete);
  const sourceList = isControlledMutations ? contractors : (localRecords ?? contractors);
  const query = controlledQuery ?? internalQuery;
  const setQuery = (next: string) => {
    if (controlledQuery === undefined) setInternalQuery(next);
    onQueryChange?.(next);
  };

  const visible = useMemo(() => filterContractors(sourceList, query), [sourceList, query]);

  const openAddForm = () => {
    if (!canCreate) return;
    setEditing(null);
    setForm(EMPTY_INPUT);
    setFieldErrors({});
    setFormError('');
    setActionError('');
    pendingSaveOpRef.current = null;
    setFormVisible(true);
  };

  const openEditForm = (item: Contractor) => {
    if (!canUpdate) return;
    setSelected(null);
    setEditing(item);
    setForm({
      name: item.name,
      trade: item.trade,
      phone: item.phone,
      email: item.email,
    });
    setFieldErrors({});
    setFormError('');
    setActionError('');
    pendingSaveOpRef.current = null;
    setFormVisible(true);
  };

  const closeForm = () => {
    if (savingLockRef.current || saving) return;
    setFormVisible(false);
    setEditing(null);
    setFieldErrors({});
    setFormError('');
    pendingSaveOpRef.current = null;
  };

  const updateField = (key: keyof ContractorInput, value: string) => {
    setForm(current => ({ ...current, [key]: value }));
    setFieldErrors(current => {
      if (!current[key] && !current.contact) return current;
      const next = { ...current };
      delete next[key];
      if (key === 'phone' || key === 'email') delete next.contact;
      return next;
    });
    setFormError('');
  };

  const saveForm = async () => {
    if (savingLockRef.current) return;
    const errors = validateContractorInput(form);
    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      return;
    }

    const normalized = normalizeContractorInput(form);
    const signature = JSON.stringify({ target: editing?.contractorId ?? 'new', ...normalized });
    const operationId =
      pendingSaveOpRef.current?.signature === signature
        ? pendingSaveOpRef.current.id
        : makeOperationId();
    pendingSaveOpRef.current = { signature, id: operationId };

    savingLockRef.current = true;
    setSaving(true);
    setFormError('');
    try {
      let saved: Contractor;
      if (editing) {
        if (onUpdate) {
          saved = await waitForResponse(onUpdate(editing, normalized, operationId));
        } else if (!isControlledMutations) {
          saved = { ...editing, ...normalized, revision: (editing.revision ?? 1) + 1 };
          setLocalRecords(current =>
            (current ?? contractors).map(item =>
              item.contractorId === editing.contractorId ? saved : item,
            ),
          );
        } else {
          throw new Error('Editing is unavailable right now.');
        }
        setStatusNotice(`Updated ${saved.name}.`);
      } else {
        if (onCreate) {
          saved = await waitForResponse(onCreate(normalized, operationId));
        } else if (!isControlledMutations) {
          saved = {
            contractorId: makeContractorId(),
            ...normalized,
            revision: 1,
            active: true,
          };
          setLocalRecords(current => [...(current ?? contractors), saved]);
        } else {
          throw new Error('Adding contractors is unavailable right now.');
        }
        setStatusNotice(`Added ${saved.name}.`);
      }
      pendingSaveOpRef.current = null;
      setFormVisible(false);
      setEditing(null);
      setFieldErrors({});
      setActionError('');
      if (mode === 'picker') {
        setSelected(saved);
      }
    } catch (error) {
      const message =
        error instanceof Error && error.message
          ? error.message
          : 'Could not save contractor. Your changes are still here.';
      const conflictHint = /revision|conflict/i.test(message)
        ? ' Close and reopen after refreshing to get the latest details.'
        : '';
      setFormError(message + conflictHint);
    } finally {
      savingLockRef.current = false;
      setSaving(false);
    }
  };

  const requestDelete = (item: Contractor) => {
    if (!canDelete) return;
    setDeleteError('');
    setActionError('');
    setSelected(null);
    pendingDeleteOpRef.current = null;
    setConfirmDelete(item);
  };

  const cancelDelete = () => {
    if (deletingLockRef.current || deleting) return;
    setConfirmDelete(null);
    setDeleteError('');
    pendingDeleteOpRef.current = null;
  };

  const performDelete = async () => {
    if (!confirmDelete || deletingLockRef.current) return;
    const target = confirmDelete;
    const operationId =
      pendingDeleteOpRef.current?.contractorId === target.contractorId
        ? pendingDeleteOpRef.current.id
        : makeOperationId();
    pendingDeleteOpRef.current = { contractorId: target.contractorId, id: operationId };

    deletingLockRef.current = true;
    setDeleting(true);
    setDeleteError('');
    try {
      if (onDelete) {
        await waitForResponse(onDelete(target, operationId));
      } else if (!isControlledMutations) {
        setLocalRecords(current =>
          (current ?? contractors).filter(item => item.contractorId !== target.contractorId),
        );
      } else {
        throw new Error('Deleting contractors is unavailable right now.');
      }
      pendingDeleteOpRef.current = null;
      setConfirmDelete(null);
      setActionError('');
      setStatusNotice(`Removed ${target.name} from the directory. Past history remains intact.`);
    } catch (error) {
      setDeleteError(
        error instanceof Error && error.message
          ? error.message
          : 'Could not remove contractor. Nothing was changed.',
      );
    } finally {
      deletingLockRef.current = false;
      setDeleting(false);
    }
  };

  const handleCall = async (item: Contractor) => {
    if (dialingLockRef.current) return;
    setActionError('');
    const telUri = buildTelUri(item.phone);
    if (!telUri) {
      setActionError('No valid phone number is saved for this contractor.');
      return;
    }
    dialingLockRef.current = true;
    setDialing(true);
    try {
      const opened = await waitForResponse(onDial ? onDial(item, telUri) : openSystemDialer(telUri));
      if (!opened) {
        setActionError('No phone dialer is available on this device.');
        return;
      }
      onDialOpened?.(item, telUri);
      setStatusNotice(
        `Opened the dialer for ${item.name} (${item.phone.trim()}). Opening the dialer does not prove or record contact.`,
      );
      setSelected(null);
    } catch {
      setActionError('Could not open the phone dialer. No contact was recorded.');
    } finally {
      dialingLockRef.current = false;
      setDialing(false);
    }
  };

  const handleEmail = (item: Contractor) => {
    setActionError('');
    const email = item.email.trim();
    if (!email && !onEmail) {
      setActionError('No email address is saved for this contractor.');
      return;
    }
    if (onEmail) {
      setSelected(null);
      onEmail(item);
      return;
    }
    setStatusNotice(
      `Email drafting for ${item.name} (${email}) opens once the email screen is connected. No message was sent.`,
    );
    setSelected(null);
  };

  const isPicker = mode === 'picker';
  const matchedSelected = selected
    ? sourceList.find(c => c.contractorId === selected.contractorId)
    : undefined;
  // The active-only directory can omit a deleted record entirely.
  const activeSelected = matchedSelected?.active === false ? null : matchedSelected ?? null;
  const selectedPhone = activeSelected ? activeSelected.phone.trim() : '';
  const selectedEmail = activeSelected ? activeSelected.email.trim() : '';
  const canEmail = !dialing && Boolean(selectedEmail || onEmail);
  const selectedTelUri = activeSelected ? buildTelUri(activeSelected.phone) : null;
  const closeSelected = () => {
    setSelected(null);
    setActionError('');
  };

  return (
    <View style={styles.root}>
      {isPicker && (
        <View style={styles.pickerHeader}>
          <View style={ui.between}>
            {onBack ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Back"
                onPress={onBack}
                style={[ui.row, styles.headerAction]}
              >
                <Feather name="arrow-left" size={19} color={teal} />
                <Text style={[ui.heading, { color: teal }]}>Back</Text>
              </Pressable>
            ) : (
              <Text style={ui.kicker}>PENDING CONTRACTOR CONTACT</Text>
            )}
            {onSkip && (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="Skip contractor contact"
                onPress={onSkip}
                style={styles.skipButton}
              >
                <Text style={styles.skipText}>Skip</Text>
              </Pressable>
            )}
          </View>
          <Text style={ui.title}>Contact a contractor</Text>
          {!!orderSummary && <Text style={ui.body}>{orderSummary}</Text>}
          <Text style={ui.caption}>
            Choose a contractor to call or email, add one with +, or skip to leave the work order pending.
          </Text>
        </View>
      )}

      <View style={styles.searchWrap}>
        {offline && (
          <View style={styles.offlineBanner} accessibilityRole="text">
            <Feather name="wifi-off" size={15} color={ink} />
            <Text style={ui.caption}>
              Offline · Calls open the dialer only. Sending email requires a connection.
            </Text>
          </View>
        )}
        <View style={[ui.row, ui.field]}>
          <Feather name="search" color={muted} size={19} />
          <TextInput
            value={query}
            onChangeText={setQuery}
            placeholderTextColor={muted}
            accessibilityLabel="Search contractors"
            placeholder="Company, trade, phone or email"
            autoCapitalize="none"
            autoCorrect={false}
            style={styles.searchInput}
          />
          {!!query && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Clear contractor search"
              onPress={() => setQuery('')}
              hitSlop={8}
              style={styles.clearButton}
            >
              <Feather name="x" size={17} color={muted} />
            </Pressable>
          )}
        </View>
        <Text style={ui.caption}>
          {visible.length} {visible.length === 1 ? 'contractor' : 'contractors'}
        </Text>
        {!!statusNotice && (
          <View style={styles.noticeBox} accessibilityLiveRegion="polite">
            <Feather name="check" size={16} color={teal} />
            <Text style={[ui.caption, { color: ink, flex: 1 }]}>{statusNotice}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss notice"
              onPress={() => setStatusNotice('')}
              hitSlop={8}
            >
              <Feather name="x" size={15} color={muted} />
            </Pressable>
          </View>
        )}
        {!!actionError && (
          <View style={styles.errorBox} accessibilityLiveRegion="polite">
            <Feather name="alert-circle" size={16} color="#9e2f24" />
            <Text style={[ui.caption, { color: '#7d241c', flex: 1 }]}>{actionError}</Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Dismiss error"
              onPress={() => setActionError('')}
              hitSlop={8}
            >
              <Feather name="x" size={15} color="#7d241c" />
            </Pressable>
          </View>
        )}
      </View>

      <FlatList
        data={visible}
        keyExtractor={item => item.contractorId}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.listContent}
        ListEmptyComponent={
          <View style={ui.card}>
            <Text style={ui.heading}>No contractors found</Text>
            <Text style={ui.caption}>
              {query.trim()
                ? 'Try another search term or clear the filter.'
                : 'Tap + in the bottom-right corner to add a contractor.'}
            </Text>
          </View>
        }
        renderItem={({ item }) => (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${item.name}, ${item.trade}`}
            onPress={() => {
              setActionError('');
              setSelected(item);
            }}
            style={({ pressed }) => [ui.card, pressed && styles.cardPressed]}
          >
            <View style={ui.between}>
              <View style={styles.cardBody}>
                <Text style={ui.kicker}>{item.trade.toUpperCase()}</Text>
                <Text style={ui.heading}>{item.name}</Text>
                <Text style={ui.caption}>{formatContactLine(item)}</Text>
              </View>
              <Feather name="chevron-right" size={19} color={muted} />
            </View>
          </Pressable>
        )}
      />

      {canCreate && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="Add contractor"
          onPress={openAddForm}
          style={({ pressed }) => [styles.fab, pressed && styles.fabPressed]}
        >
          <Feather name="plus" size={26} color="white" />
        </Pressable>
      )}

      <Modal
        visible={Boolean(activeSelected)}
        transparent
        animationType="slide"
        onRequestClose={closeSelected}
      >
        <View style={styles.backdrop}>
          <Pressable
            style={styles.backdropDismiss}
            accessibilityRole="button"
            accessibilityLabel="Dismiss contractor details"
            onPress={closeSelected}
          />
          <View style={styles.sheet}>
            {activeSelected && (
              <>
                <View style={ui.between}>
                  <Text style={ui.kicker}>{activeSelected.trade.toUpperCase()}</Text>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Close contractor details"
                    onPress={closeSelected}
                    style={styles.iconButton}
                  >
                    <Feather name="x" size={20} color={ink} />
                  </Pressable>
                </View>
                <Text style={ui.title}>{activeSelected.name}</Text>
                <View style={styles.detailGroup}>
                  <Text style={ui.caption}>Phone</Text>
                  <Text style={ui.body}>{selectedPhone || 'Not provided'}</Text>
                  <Text style={[ui.caption, { marginTop: 8 }]}>Email</Text>
                  <Text style={ui.body}>{selectedEmail || 'Not provided'}</Text>
                </View>

                {!!actionError && (
                  <View style={styles.errorBox} accessibilityLiveRegion="polite">
                    <Feather name="alert-circle" size={16} color="#9e2f24" />
                    <Text style={[ui.caption, { color: '#7d241c', flex: 1 }]}>{actionError}</Text>
                  </View>
                )}

                <View style={styles.actionRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Call ${activeSelected.name}`}
                    accessibilityState={{ disabled: !selectedTelUri || dialing }}
                    disabled={!selectedTelUri || dialing}
                    onPress={() => handleCall(activeSelected)}
                    style={[styles.primaryButton, (!selectedTelUri || dialing) && styles.buttonDisabled]}
                  >
                    <Feather name="phone" size={18} color="white" />
                    <Text style={styles.primaryButtonText}>{dialing ? 'Opening…' : 'Call'}</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={`Email ${activeSelected.name}`}
                    accessibilityState={{ disabled: !canEmail }}
                    disabled={!canEmail}
                    onPress={() => handleEmail(activeSelected)}
                    style={[styles.secondaryButton, !canEmail && styles.buttonDisabled]}
                  >
                    <Feather name="mail" size={18} color={teal} />
                    <Text style={styles.secondaryButtonText}>Email</Text>
                  </Pressable>
                </View>
                <Text style={ui.caption}>
                  {!selectedEmail && onEmail ? 'Enter the recipient address in the email draft. ' : ''}
                  Call opens the phone dialer with the number only. It does not record contact.
                </Text>

                {(canUpdate || canDelete) && (
                  <View style={styles.manageRow}>
                    {canUpdate && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Edit ${activeSelected.name}`}
                        onPress={() => openEditForm(activeSelected)}
                        style={styles.linkButton}
                      >
                        <Feather name="edit-2" size={16} color={teal} />
                        <Text style={[ui.body, { color: teal, fontWeight: '600' }]}>Edit</Text>
                      </Pressable>
                    )}
                    {canDelete && (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`Delete ${activeSelected.name}`}
                        onPress={() => requestDelete(activeSelected)}
                        style={styles.linkButton}
                      >
                        <Feather name="trash-2" size={16} color="#9e2f24" />
                        <Text style={[ui.body, { color: '#9e2f24', fontWeight: '600' }]}>Delete</Text>
                      </Pressable>
                    )}
                  </View>
                )}
              </>
            )}
          </View>
        </View>
      </Modal>

      <Modal
        visible={formVisible}
        transparent
        animationType="slide"
        onRequestClose={closeForm}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : Platform.OS === 'android' ? 'height' : undefined}
          style={styles.keyboardWrap}
        >
          <View style={styles.backdrop}>
            <Pressable
              style={styles.backdropDismiss}
              accessibilityRole="button"
              accessibilityLabel="Dismiss contractor form"
              onPress={closeForm}
              disabled={saving}
            />
            <View style={styles.sheet}>
              <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.formScroll}>
              <View style={ui.between}>
                <Text style={ui.heading}>{editing ? 'Edit contractor' : 'Add contractor'}</Text>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel contractor form"
                  onPress={closeForm}
                  disabled={saving}
                  style={styles.iconButton}
                >
                  <Feather name="x" size={20} color={ink} />
                </Pressable>
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Company name</Text>
                <TextInput
                  value={form.name}
                  onChangeText={value => updateField('name', value)}
                  accessibilityLabel="Company name"
                  placeholder="North Plumbing"
                  placeholderTextColor={muted}
                  style={[ui.field, styles.textInput, !!fieldErrors.name && styles.inputInvalid]}
                />
                {!!fieldErrors.name && <Text style={styles.fieldError}>{fieldErrors.name}</Text>}
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Trade</Text>
                <TextInput
                  value={form.trade}
                  onChangeText={value => updateField('trade', value)}
                  accessibilityLabel="Trade"
                  placeholder="Plumbing"
                  placeholderTextColor={muted}
                  style={[ui.field, styles.textInput, !!fieldErrors.trade && styles.inputInvalid]}
                />
                {!!fieldErrors.trade && <Text style={styles.fieldError}>{fieldErrors.trade}</Text>}
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Phone</Text>
                <TextInput
                  value={form.phone}
                  onChangeText={value => updateField('phone', value)}
                  accessibilityLabel="Phone"
                  placeholder="+1 416 555 0100"
                  placeholderTextColor={muted}
                  keyboardType="phone-pad"
                  style={[ui.field, styles.textInput, !!fieldErrors.phone && styles.inputInvalid]}
                />
                {!!fieldErrors.phone && <Text style={styles.fieldError}>{fieldErrors.phone}</Text>}
              </View>

              <View style={styles.fieldGroup}>
                <Text style={styles.label}>Email</Text>
                <TextInput
                  value={form.email}
                  onChangeText={value => updateField('email', value)}
                  accessibilityLabel="Email"
                  placeholder="trade@example.invalid"
                  placeholderTextColor={muted}
                  keyboardType="email-address"
                  autoCapitalize="none"
                  autoCorrect={false}
                  style={[ui.field, styles.textInput, !!fieldErrors.email && styles.inputInvalid]}
                />
                {!!fieldErrors.email && <Text style={styles.fieldError}>{fieldErrors.email}</Text>}
              </View>

              {!!fieldErrors.contact && <Text style={styles.fieldError}>{fieldErrors.contact}</Text>}
              {!!formError && (
                <View style={styles.errorBox}>
                  <Feather name="alert-circle" size={16} color="#9e2f24" />
                  <Text style={[ui.caption, { color: '#7d241c', flex: 1 }]}>{formError}</Text>
                </View>
              )}

              <View style={styles.actionRow}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="Cancel"
                  onPress={closeForm}
                  disabled={saving}
                  style={styles.secondaryButton}
                >
                  <Text style={styles.secondaryButtonText}>Cancel</Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={editing ? 'Save changes' : 'Save contractor'}
                  onPress={saveForm}
                  disabled={saving}
                  style={[styles.primaryButton, styles.formSaveButton, saving && styles.buttonDisabled]}
                >
                  <Text style={styles.primaryButtonText}>
                    {saving ? 'Saving…' : editing ? 'Save changes' : 'Save contractor'}
                  </Text>
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </View>
        </KeyboardAvoidingView>
      </Modal>

      <Modal
        visible={Boolean(confirmDelete)}
        transparent
        animationType="fade"
        onRequestClose={cancelDelete}
      >
        <View style={styles.backdrop}>
          <Pressable
            style={styles.backdropDismiss}
            accessibilityRole="button"
            accessibilityLabel="Dismiss remove confirmation"
            onPress={cancelDelete}
            disabled={deleting}
          />
          <View style={styles.sheet}>
            {confirmDelete && (
              <>
                <Text style={ui.heading}>Remove contractor?</Text>
                <Text style={ui.body}>
                  Remove {confirmDelete.name} from your active directory? Past correspondence, quotes, and
                  assignments will remain intact.
                </Text>
                {!!deleteError && (
                  <View style={styles.errorBox}>
                    <Feather name="alert-circle" size={16} color="#9e2f24" />
                    <Text style={[ui.caption, { color: '#7d241c', flex: 1 }]}>{deleteError}</Text>
                  </View>
                )}
                <View style={styles.actionRow}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Cancel remove contractor"
                    onPress={cancelDelete}
                    disabled={deleting}
                    style={styles.secondaryButton}
                  >
                    <Text style={styles.secondaryButtonText}>Cancel</Text>
                  </Pressable>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel="Confirm remove contractor"
                    onPress={performDelete}
                    disabled={deleting}
                    style={[styles.dangerButton, deleting && styles.buttonDisabled]}
                  >
                    <Text style={styles.primaryButtonText}>{deleting ? 'Removing…' : 'Remove'}</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  pickerHeader: { paddingHorizontal: 20, paddingTop: 20, paddingBottom: 10, gap: 10 },
  headerAction: { minHeight: 44, paddingRight: 10 },
  skipButton: {
    minHeight: 44,
    paddingHorizontal: 16,
    borderRadius: 22,
    borderWidth: 1,
    borderColor: line,
    backgroundColor: 'white',
    justifyContent: 'center',
  },
  skipText: { color: teal, fontWeight: '700', fontSize: 15 },
  searchWrap: { paddingHorizontal: 18, paddingBottom: 10, gap: 8 },
  searchInput: { flex: 1, minHeight: 48, color: ink, fontSize: 16 },
  clearButton: { minHeight: 44, minWidth: 32, alignItems: 'center', justifyContent: 'center' },
  offlineBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#e4ece9',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  noticeBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#eaf4ef',
    borderColor: '#b7d7c8',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  errorBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    backgroundColor: '#fbeceb',
    borderColor: '#e7b9b3',
    borderWidth: 1,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  listContent: { gap: 10, paddingHorizontal: 18, paddingBottom: 96 },
  cardBody: { flex: 1, gap: 4 },
  cardPressed: { backgroundColor: '#eaf4ef' },
  fab: {
    position: 'absolute',
    right: 20,
    bottom: 20,
    width: 56,
    height: 56,
    borderRadius: 28,
    backgroundColor: teal,
    alignItems: 'center',
    justifyContent: 'center',
    ...(Platform.OS === 'web' ? { boxShadow: '0 3px 6px rgba(20,47,48,0.2)' } : {
      shadowColor: '#142f30',
      shadowOffset: { width: 0, height: 3 },
      shadowOpacity: 0.2,
      shadowRadius: 6,
      elevation: 4,
    }),
  },
  fabPressed: { backgroundColor: '#005143' },
  keyboardWrap: { flex: 1 },
  backdrop: {
    flex: 1,
    backgroundColor: 'rgba(20, 47, 48, 0.45)',
    justifyContent: 'flex-end',
    alignItems: 'center',
  },
  backdropDismiss: {
    ...StyleSheet.absoluteFillObject,
  },
  sheet: {
    width: '100%',
    maxWidth: 600,
    maxHeight: '90%',
    backgroundColor: 'white',
    borderTopLeftRadius: 20,
    borderTopRightRadius: 20,
    padding: 20,
    gap: 14,
  },
  formScroll: { gap: 12, paddingBottom: 8 },
  iconButton: { minWidth: 44, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  detailGroup: {
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: line,
    paddingVertical: 12,
    gap: 2,
  },
  actionRow: { flexDirection: 'row', gap: 10 },
  formSaveButton: { flex: 1.5 },
  primaryButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: teal,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  secondaryButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: '#e4ece9',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  dangerButton: {
    flex: 1,
    minHeight: 48,
    borderRadius: 14,
    backgroundColor: '#9e2f24',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 10,
  },
  primaryButtonText: { color: 'white', fontWeight: '700', fontSize: 15, flexShrink: 1, textAlign: 'center' },
  secondaryButtonText: { color: teal, fontWeight: '700', fontSize: 15, flexShrink: 1, textAlign: 'center' },
  buttonDisabled: { opacity: 0.45 },
  manageRow: {
    flexDirection: 'row',
    justifyContent: 'space-around',
    borderTopWidth: 1,
    borderColor: line,
    paddingTop: 10,
  },
  linkButton: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 44,
    paddingHorizontal: 16,
  },
  fieldGroup: { gap: 5 },
  label: { fontSize: 13, fontWeight: '600', color: ink },
  textInput: { minHeight: 48, color: ink, fontSize: 16 },
  inputInvalid: { borderColor: '#9e2f24' },
  fieldError: { fontSize: 13, color: '#9e2f24' },
});
