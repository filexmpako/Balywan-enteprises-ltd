import React, { useState, useEffect, useMemo } from 'react';
import {
  Activity,
  AlertCircle,
  Banknote,
  Building2,
  CalendarDays,
  CheckCircle2,
  Info,
  Moon,
  Palette,
  Save,
  Settings,
  SlidersHorizontal,
  Sun,
  type LucideIcon,
} from 'lucide-react';
import { motion } from 'motion/react';
import { getActivityRules, saveActivityRules, saveReportingPeriodOverride } from '../utils/activityRules';
import { useReportingPeriod } from './ReportingPeriodContext';
import { deriveAutoReportingPeriod, formatPeriodDisplay, previousIsoMonth } from '../utils/periodUtils';
import { refreshWeeklyStatsHistory } from '../utils/weeklyHistory';
import PageHeaderBanner from './PageHeaderBanner';
import { useAuth } from './AuthContext';
import { useCompany } from './CompanyContext';
import { Button } from './ui/button';

interface SettingsViewProps {
  userEmail: string;
  theme?: 'light' | 'dark';
  onThemeChange?: (theme: 'light' | 'dark') => void;
}

type SectionId = 'general' | 'rules' | 'period' | 'appearance';

const SECTIONS: { id: SectionId; label: string; hint: string; icon: LucideIcon }[] = [
  { id: 'general', label: 'General', hint: 'Organization and your profile', icon: Building2 },
  { id: 'rules', label: 'Activity rules', hint: 'Active, served and penalty', icon: SlidersHorizontal },
  { id: 'period', label: 'Reporting month', hint: 'Default month for everyone', icon: CalendarDays },
  { id: 'appearance', label: 'Appearance', hint: 'Theme on this device', icon: Palette },
];

const inputClass =
  'w-full rounded-lg border border-brand-gray-border bg-brand-card px-3.5 py-2.5 text-sm font-medium text-brand-text outline-none transition placeholder:text-brand-text-variant/60 focus:border-brand-primary focus:ring-2 focus:ring-brand-primary/15';

const SAVED_NOTICE_MS = 3500;

/** Shows a "Saved" notice for a few seconds after each save. */
function useSavedNotice(): [boolean, () => void] {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!shown) return;
    const timer = setTimeout(() => setShown(false), SAVED_NOTICE_MS);
    return () => clearTimeout(timer);
  }, [shown]);
  return [shown, () => setShown(true)];
}

function SettingsCard({
  icon: Icon,
  title,
  description,
  children,
  footer,
}: {
  icon: LucideIcon;
  title: string;
  description: string;
  children: React.ReactNode;
  footer?: React.ReactNode;
}) {
  return (
    <section className="overflow-hidden rounded-xl border border-brand-gray-border bg-brand-card shadow-ambient">
      <header className="flex items-start gap-3.5 border-b border-brand-gray-border px-6 py-5">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-brand-primary/10 text-brand-primary">
          <Icon className="h-5 w-5" />
        </div>
        <div className="min-w-0">
          <h3 className="text-base font-bold text-brand-text">{title}</h3>
          <p className="mt-0.5 text-sm leading-5 text-brand-text-variant">{description}</p>
        </div>
      </header>
      <div className="space-y-6 px-6 py-6">{children}</div>
      {footer && <footer className="border-t border-brand-gray-border bg-brand-bg/60 px-6 py-4">{footer}</footer>}
    </section>
  );
}

function Field({
  label,
  hint,
  htmlFor,
  children,
}: {
  label: string;
  hint?: React.ReactNode;
  htmlFor: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-semibold text-brand-text">
        {label}
      </label>
      {children}
      {hint && <p className="mt-1.5 text-xs leading-5 text-brand-text-variant">{hint}</p>}
    </div>
  );
}

/** Status on the left (error, saved, unsaved or the current value), Save on the right. */
function SaveBar({
  error,
  saved,
  dirty,
  idle,
  saving,
  savingLabel = 'Saving…',
  saveLabel,
  disabled,
  onSave,
  buttonId,
  submit,
}: {
  error?: string;
  saved: boolean;
  dirty: boolean;
  idle: React.ReactNode;
  saving?: boolean;
  savingLabel?: string;
  saveLabel: string;
  disabled?: boolean;
  onSave?: () => void;
  buttonId?: string;
  submit?: boolean;
}) {
  let status: React.ReactNode;
  if (error) {
    status = (
      <p className="flex items-start gap-1.5 text-xs font-semibold text-status-error-text">
        <AlertCircle className="mt-px h-4 w-4 shrink-0" />
        {error}
      </p>
    );
  } else if (saved) {
    status = (
      <p className="flex items-center gap-1.5 text-xs font-semibold text-status-success-text">
        <CheckCircle2 className="h-4 w-4" />
        Saved
      </p>
    );
  } else if (dirty) {
    status = (
      <p className="flex items-center gap-1.5 text-xs font-semibold text-status-warning-text">
        <span className="h-2 w-2 rounded-full bg-status-warning-text" />
        Unsaved changes
      </p>
    );
  } else {
    status = <p className="text-xs text-brand-text-variant">{idle}</p>;
  }
  return (
    <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="min-w-0" aria-live="polite">
        {status}
      </div>
      <Button
        type={submit ? 'submit' : 'button'}
        onClick={onSave}
        disabled={disabled || saving}
        id={buttonId}
        className="h-10 shrink-0 rounded-lg bg-brand-primary px-5 text-sm font-semibold text-white shadow-ambient hover:bg-brand-primary-light"
      >
        <Save className="h-4 w-4" />
        {saving ? savingLabel : saveLabel}
      </Button>
    </div>
  );
}

/** A selectable card used for single-choice options (theme, reporting month mode). */
function OptionCard({
  name,
  checked,
  onSelect,
  title,
  description,
  icon,
  children,
}: {
  name: string;
  checked: boolean;
  onSelect: () => void;
  title: React.ReactNode;
  description: React.ReactNode;
  icon?: React.ReactNode;
  children?: React.ReactNode;
}) {
  return (
    <label
      className={`flex cursor-pointer items-start gap-3.5 rounded-xl border p-4 transition ${
        checked
          ? 'border-brand-primary bg-brand-primary/5 ring-1 ring-brand-primary'
          : 'border-brand-gray-border hover:border-brand-primary/40 hover:bg-brand-gray-hover/50'
      }`}
    >
      <input type="radio" name={name} checked={checked} onChange={onSelect} className="sr-only" />
      <span
        aria-hidden
        className={`mt-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 ${
          checked ? 'border-brand-primary' : 'border-brand-gray-border'
        }`}
      >
        {checked && <span className="h-2.5 w-2.5 rounded-full bg-brand-primary" />}
      </span>
      {icon}
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-semibold text-brand-text">{title}</span>
        <span className="mt-0.5 block text-xs leading-5 text-brand-text-variant">{description}</span>
        {children}
      </span>
    </label>
  );
}

export default function SettingsView({ userEmail, theme = 'light', onThemeChange }: SettingsViewProps) {
  const { user, updateUser } = useAuth();
  const { companyName, updateCompanyName } = useCompany();
  const [activeSection, setActiveSection] = useState<SectionId>('general');

  // --- General: organization name and the administrator's profile ---
  const savedName = user?.name ?? '';
  const savedEmail = user?.email ?? userEmail;
  const [companyNameInput, setCompanyNameInput] = useState(companyName);
  const [adminName, setAdminName] = useState(savedName);
  const [email, setEmail] = useState(savedEmail);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileError, setProfileError] = useState('');
  const [profileSaved, showProfileSaved] = useSavedNotice();

  useEffect(() => {
    setAdminName(savedName);
    setEmail(savedEmail);
  }, [savedName, savedEmail]);
  useEffect(() => {
    setCompanyNameInput(companyName);
  }, [companyName]);

  const profileDirty =
    companyNameInput.trim() !== companyName || adminName.trim() !== savedName || email.trim() !== savedEmail;

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    setProfileError('');
    if (!companyNameInput.trim()) return setProfileError('Organization name cannot be empty.');
    if (!adminName.trim()) return setProfileError('Display name cannot be empty.');
    if (!email.trim() || !email.includes('@')) return setProfileError('Enter a valid contact email.');

    setSavingProfile(true);
    try {
      updateCompanyName(companyNameInput.trim());
      const result = await updateUser(adminName.trim(), email.trim());
      if (!result.success) {
        setProfileError(result.error || 'Could not save your profile. Please try again.');
        return;
      }
      showProfileSaved();
    } catch (err) {
      console.error('Error saving settings:', err);
      setProfileError('Could not save your profile. Please try again.');
    } finally {
      setSavingProfile(false);
    }
  };

  // --- Activity rules: what makes a wakala Active and Served for a week ---
  const [rules, setRules] = useState(() => getActivityRules());
  const [thresholdInput, setThresholdInput] = useState(String(rules.threshold));
  const [amountThresholdInput, setAmountThresholdInput] = useState(String(rules.amountThreshold));
  const [servedTxnThresholdInput, setServedTxnThresholdInput] = useState(String(rules.servedTxnThreshold));
  const [modeInput, setModeInput] = useState<'combined' | 'separate'>(rules.mode);
  const [penaltyInput, setPenaltyInput] = useState(String(rules.penaltyRate));
  const [iopRateInput, setIopRateInput] = useState(String(rules.iopReportRate));
  const [savingRules, setSavingRules] = useState(false);
  const [rulesError, setRulesError] = useState('');
  const [rulesSaved, showRulesSaved] = useSavedNotice();

  const transactionThreshold = Number(thresholdInput);
  const amountThreshold = Number(amountThresholdInput);
  const servedTxnThreshold = Number(servedTxnThresholdInput);
  const penaltyRate = Number(penaltyInput);
  const iopReportRate = Number(iopRateInput);
  const positive = (v: string, n: number) => v.trim() !== '' && Number.isFinite(n) && n > 0;
  const invalid = {
    threshold: !positive(thresholdInput, transactionThreshold),
    amount: !positive(amountThresholdInput, amountThreshold),
    servedTxn: !positive(servedTxnThresholdInput, servedTxnThreshold),
    penalty: penaltyInput.trim() === '' || !Number.isFinite(penaltyRate) || penaltyRate < 0,
    iopRate: iopRateInput.trim() === '' || !Number.isFinite(iopReportRate) || iopReportRate < 0,
  };
  const ruleIsValid = !Object.values(invalid).some(Boolean);
  const rulesDirty =
    transactionThreshold !== rules.threshold ||
    amountThreshold !== rules.amountThreshold ||
    servedTxnThreshold !== rules.servedTxnThreshold ||
    modeInput !== rules.mode ||
    penaltyRate !== rules.penaltyRate ||
    iopReportRate !== rules.iopReportRate;

  const handleSaveRules = async () => {
    if (!ruleIsValid) {
      setRulesError('Thresholds must be greater than zero and the rates cannot be negative.');
      return;
    }
    setRulesError('');
    setSavingRules(true);
    try {
      const next = saveActivityRules({
        threshold: transactionThreshold,
        amountThreshold,
        servedTxnThreshold,
        mode: modeInput,
        window: 'weekly',
        penaltyRate,
        iopReportRate,
      });
      setRules(next);
      // Re-run every stored week so recorded statuses follow the new rule.
      await refreshWeeklyStatsHistory({ force: true });
      window.dispatchEvent(new Event('weekly-kpi-updated'));
      showRulesSaved();
    } catch (err) {
      console.error('Failed to save activity rule:', err);
      setRulesError('Could not save the activity rules. Please try again.');
    } finally {
      setSavingRules(false);
    }
  };

  // --- Reporting month: business-cycle auto rule, or fixed for everyone ---
  const { dataDetectedPeriod, settingsOverride, availablePeriods } = useReportingPeriod();
  const [periodMode, setPeriodMode] = useState<'auto' | 'fixed'>(() => (settingsOverride ? 'fixed' : 'auto'));
  const [fixedPeriod, setFixedPeriod] = useState<string>(() => settingsOverride || dataDetectedPeriod);
  const [periodSaved, showPeriodSaved] = useSavedNotice();
  const periodOptions = useMemo(() => {
    const set = new Set<string>([...availablePeriods, dataDetectedPeriod, fixedPeriod].filter(Boolean));
    let iso = deriveAutoReportingPeriod();
    for (let i = 0; i < 12; i++) {
      set.add(iso);
      iso = previousIsoMonth(iso);
    }
    return Array.from(set)
      .filter((p) => /^\d{4}-\d{2}$/.test(p))
      .sort()
      .reverse();
  }, [availablePeriods, dataDetectedPeriod, fixedPeriod]);
  const chosenOverride = periodMode === 'fixed' ? fixedPeriod : null;
  const periodDirty = chosenOverride !== (settingsOverride || null);
  const handleSaveReportingMonth = () => {
    saveReportingPeriodOverride(chosenOverride);
    showPeriodSaved();
  };

  const fmt = (n: number) => (Number.isFinite(n) ? n.toLocaleString('en-US') : '—');
  const unsaved: Partial<Record<SectionId, boolean>> = { general: profileDirty, rules: rulesDirty, period: periodDirty };

  return (
    <motion.div
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="mx-auto max-w-[1440px] space-y-6 p-4 font-sans sm:p-6 lg:p-8"
    >
      <PageHeaderBanner
        icon={Settings}
        title="Settings"
        subtitle="Organization details, weekly activity rules, the reporting month and appearance."
      />

      <div className="grid gap-6 lg:grid-cols-[240px_minmax(0,1fr)] xl:max-w-6xl">
        {/* Section menu: a row on small screens, a sticky column from lg up */}
        <nav aria-label="Settings sections" className="min-w-0 lg:sticky lg:top-24 lg:self-start">
          <ul className="-mx-1 flex gap-1 overflow-x-auto px-1 pb-1 lg:mx-0 lg:flex-col lg:overflow-visible lg:px-0 lg:pb-0">
            {SECTIONS.map(({ id, label, hint, icon: Icon }) => {
              const active = activeSection === id;
              return (
                <li key={id} className="shrink-0">
                  <button
                    type="button"
                    onClick={() => setActiveSection(id)}
                    aria-current={active ? 'page' : undefined}
                    className={`flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left transition ${
                      active
                        ? 'bg-brand-primary-container/60 text-brand-primary'
                        : 'text-brand-text-variant hover:bg-brand-gray-hover hover:text-brand-text'
                    }`}
                  >
                    <Icon className="h-[18px] w-[18px] shrink-0" />
                    <span className="min-w-0 flex-1">
                      <span className="block whitespace-nowrap text-sm font-semibold">{label}</span>
                      <span className="hidden truncate text-xs font-normal text-brand-text-variant lg:block">
                        {hint}
                      </span>
                    </span>
                    {unsaved[id] && (
                      <span
                        className="h-2 w-2 shrink-0 rounded-full bg-status-warning-text"
                        title="Unsaved changes"
                        aria-label="Unsaved changes"
                      />
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        </nav>

        <div className="min-w-0">
          {/* General */}
          <div className={activeSection === 'general' ? '' : 'hidden'}>
            <form onSubmit={handleSaveProfile} noValidate>
              <SettingsCard
                icon={Building2}
                title="General"
                description="The organization name and administrator details shown across reports and audit exports."
                footer={
                  <SaveBar
                    error={profileError}
                    saved={profileSaved}
                    dirty={profileDirty}
                    idle="All changes saved."
                    saving={savingProfile}
                    saveLabel="Save changes"
                    disabled={!profileDirty}
                    buttonId="save-settings-btn"
                    submit
                  />
                }
              >
                <Field
                  label="Organization name"
                  htmlFor="settings-company-name"
                  hint="Shown in the header, reports and exports. Saved on this device."
                >
                  <input
                    id="settings-company-name"
                    type="text"
                    value={companyNameInput}
                    onChange={(e) => setCompanyNameInput(e.target.value)}
                    placeholder="e.g. Balwyn Enterprises"
                    className={inputClass}
                  />
                </Field>
                <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
                  <Field label="Display name" htmlFor="settings-admin-name">
                    <input
                      id="settings-admin-name"
                      type="text"
                      value={adminName}
                      onChange={(e) => setAdminName(e.target.value)}
                      autoComplete="name"
                      className={inputClass}
                    />
                  </Field>
                  <Field
                    label="Contact email"
                    htmlFor="settings-admin-email"
                    hint="Shown on your profile. It does not change the email you sign in with."
                  >
                    <input
                      id="settings-admin-email"
                      type="email"
                      value={email}
                      onChange={(e) => setEmail(e.target.value)}
                      autoComplete="email"
                      className={inputClass}
                    />
                  </Field>
                </div>
              </SettingsCard>
            </form>
          </div>

          {/* Activity rules */}
          <div className={activeSection === 'rules' ? '' : 'hidden'}>
            <SettingsCard
              icon={SlidersHorizontal}
              title="Activity rules"
              description="How each wakala is marked Active and Served for a reporting week. Used by weekly and monthly reporting, KPIs and penalties."
              footer={
                <SaveBar
                  error={rulesError}
                  saved={rulesSaved}
                  dirty={rulesDirty}
                  idle={`In use: ${fmt(rules.threshold)} transactions to be Active · TZS ${fmt(rules.amountThreshold)} or ${fmt(rules.servedTxnThreshold)} transactions to be Served.`}
                  saving={savingRules}
                  savingLabel="Re-evaluating weeks…"
                  saveLabel="Save rules"
                  disabled={!rulesDirty || !ruleIsValid}
                  onSave={handleSaveRules}
                />
              }
            >
              <div className="flex items-start gap-3 rounded-lg border border-status-info-border bg-status-info-bg p-4">
                <Info className="mt-0.5 h-4 w-4 shrink-0 text-status-info-text" />
                <p className="text-xs leading-5 text-status-info-text">
                  When an uploaded file has a <span className="font-semibold">wakala_status</span> (active) or{' '}
                  <span className="font-semibold">servicing_status</span> (served) column, that value is final. These
                  rules apply only to rows without a status. Saving re-evaluates every stored week.
                </p>
              </div>

              <div className="grid gap-6 md:grid-cols-2">
                <fieldset className="space-y-5 rounded-xl border border-brand-gray-border p-5">
                  <legend className="sr-only">Active rule</legend>
                  <div>
                    <p className="flex items-center gap-2 text-sm font-bold text-brand-text" aria-hidden>
                      <Activity className="h-4 w-4 text-brand-primary" />
                      Active rule
                    </p>
                    <p className="mt-1 text-xs leading-5 text-brand-text-variant">
                      Based on transaction count only. Amount never decides whether a wakala is Active.
                    </p>
                  </div>
                  <Field
                    label="Transactions to be Active"
                    htmlFor="settings-active-threshold"
                    hint={invalid.threshold ? <span className="text-status-error-text">Must be greater than zero.</span> : undefined}
                  >
                    <input
                      id="settings-active-threshold"
                      type="number"
                      min={1}
                      inputMode="numeric"
                      value={thresholdInput}
                      onChange={(e) => setThresholdInput(e.target.value)}
                      aria-invalid={invalid.threshold}
                      className={inputClass}
                    />
                  </Field>
                  <Field label="Counted as" htmlFor="settings-count-mode">
                    <select
                      id="settings-count-mode"
                      value={modeInput}
                      onChange={(e) => setModeInput(e.target.value as 'combined' | 'separate')}
                      className={inputClass}
                    >
                      <option value="combined">Cash-in + cash-out together</option>
                      <option value="separate">Cash-in and cash-out each</option>
                    </select>
                  </Field>
                </fieldset>

                <fieldset className="space-y-5 rounded-xl border border-brand-gray-border p-5">
                  <legend className="sr-only">Served rule</legend>
                  <div>
                    <p className="flex items-center gap-2 text-sm font-bold text-brand-text" aria-hidden>
                      <Banknote className="h-4 w-4 text-brand-primary" />
                      Served rule
                    </p>
                    <p className="mt-1 text-xs leading-5 text-brand-text-variant">
                      Depends on whether the wakala was Active or Inactive that week.
                    </p>
                  </div>
                  <Field
                    label="Served value"
                    htmlFor="settings-served-value"
                    hint={
                      invalid.amount ? (
                        <span className="text-status-error-text">Must be greater than zero.</span>
                      ) : (
                        'Applies to Active and Inactive wakala.'
                      )
                    }
                  >
                    <div className="relative">
                      <span className="pointer-events-none absolute left-3.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-brand-text-variant">
                        TZS
                      </span>
                      <input
                        id="settings-served-value"
                        type="number"
                        min={1}
                        step="1000"
                        inputMode="numeric"
                        value={amountThresholdInput}
                        onChange={(e) => setAmountThresholdInput(e.target.value)}
                        aria-invalid={invalid.amount}
                        className={`${inputClass} pl-12`}
                      />
                    </div>
                  </Field>
                  <Field
                    label="Served transactions (Inactive wakala)"
                    htmlFor="settings-served-txns"
                    hint={invalid.servedTxn ? <span className="text-status-error-text">Must be greater than zero.</span> : undefined}
                  >
                    <input
                      id="settings-served-txns"
                      type="number"
                      min={1}
                      inputMode="numeric"
                      value={servedTxnThresholdInput}
                      onChange={(e) => setServedTxnThresholdInput(e.target.value)}
                      aria-invalid={invalid.servedTxn}
                      className={inputClass}
                    />
                  </Field>
                </fieldset>
              </div>

              <div className="grid max-w-2xl gap-4 sm:grid-cols-2">
                <Field
                  label="Penalty rate"
                  htmlFor="settings-penalty-rate"
                  hint={
                    invalid.penalty ? (
                      <span className="text-status-error-text">Cannot be negative.</span>
                    ) : (
                      'Applied to the monthly report’s CP servicing value.'
                    )
                  }
                >
                  <div className="relative">
                    <input
                      id="settings-penalty-rate"
                      type="number"
                      min={0}
                      step="0.01"
                      inputMode="decimal"
                      value={penaltyInput}
                      onChange={(e) => setPenaltyInput(e.target.value)}
                      aria-invalid={invalid.penalty}
                      className={`${inputClass} pr-10`}
                    />
                    <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-brand-text-variant">
                      %
                    </span>
                  </div>
                </Field>
                <Field
                  label="IOP report rate"
                  htmlFor="settings-iop-report-rate"
                  hint={
                    invalid.iopRate ? (
                      <span className="text-status-error-text">Cannot be negative.</span>
                    ) : (
                      'Gain or penalty on the IOP report: (Reward − Clawback) × this rate.'
                    )
                  }
                >
                  <div className="relative">
                    <input
                      id="settings-iop-report-rate"
                      type="number"
                      min={0}
                      step="0.01"
                      inputMode="decimal"
                      value={iopRateInput}
                      onChange={(e) => setIopRateInput(e.target.value)}
                      aria-invalid={invalid.iopRate}
                      className={`${inputClass} pr-10`}
                    />
                    <span className="pointer-events-none absolute right-3.5 top-1/2 -translate-y-1/2 text-xs font-semibold text-brand-text-variant">
                      %
                    </span>
                  </div>
                </Field>
              </div>

              <div className="rounded-xl bg-brand-bg p-5">
                <p className="text-xs font-bold uppercase tracking-wider text-brand-text-variant">
                  How a week will be classified
                </p>
                <dl className="mt-3 grid gap-3 text-sm sm:grid-cols-3">
                  <div>
                    <dt className="text-xs font-semibold text-brand-text-variant">Active</dt>
                    <dd className="mt-0.5 font-semibold text-brand-text">
                      {modeInput === 'combined' ? 'Cash-in + cash-out' : 'Cash-in and cash-out each'} ≥{' '}
                      {fmt(transactionThreshold)}
                    </dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold text-brand-text-variant">Served · Active wakala</dt>
                    <dd className="mt-0.5 font-semibold text-brand-text">Value ≥ TZS {fmt(amountThreshold)}</dd>
                  </div>
                  <div>
                    <dt className="text-xs font-semibold text-brand-text-variant">Served · Inactive wakala</dt>
                    <dd className="mt-0.5 font-semibold text-brand-text">
                      {fmt(servedTxnThreshold)} transactions <span className="text-brand-primary">or</span> TZS{' '}
                      {fmt(amountThreshold)}
                    </dd>
                  </div>
                </dl>
              </div>
            </SettingsCard>
          </div>

          {/* Reporting month */}
          <div className={activeSection === 'period' ? '' : 'hidden'}>
            <SettingsCard
              icon={CalendarDays}
              title="Reporting month"
              description="The month every dashboard opens on, including the owner portal. Anyone can still switch months while viewing."
              footer={
                <SaveBar
                  saved={periodSaved}
                  dirty={periodDirty}
                  idle={`In use: ${
                    settingsOverride
                      ? `${formatPeriodDisplay(settingsOverride)} (fixed)`
                      : `${formatPeriodDisplay(dataDetectedPeriod)} (auto)`
                  }`}
                  saveLabel="Save month"
                  disabled={!periodDirty}
                  onSave={handleSaveReportingMonth}
                  buttonId="save-reporting-month-btn"
                />
              }
            >
              <div className="grid gap-3">
                <OptionCard
                  name="reporting-month-mode"
                  checked={periodMode === 'auto'}
                  onSelect={() => setPeriodMode('auto')}
                  title={`Automatic · ${formatPeriodDisplay(dataDetectedPeriod)}`}
                  description="Moves to the next month once this month’s Monthly report is uploaded and next month’s Daily MGT data is in."
                />
                <OptionCard
                  name="reporting-month-mode"
                  checked={periodMode === 'fixed'}
                  onSelect={() => setPeriodMode('fixed')}
                  title="Fixed month"
                  description="Keeps everyone on one month until you switch back to Automatic."
                >
                  <select
                    id="settings-reporting-month"
                    aria-label="Fixed reporting month"
                    value={fixedPeriod}
                    onChange={(e) => {
                      setFixedPeriod(e.target.value);
                      setPeriodMode('fixed');
                    }}
                    onClick={(e) => e.stopPropagation()}
                    className={`${inputClass} mt-3 max-w-xs`}
                  >
                    {periodOptions.map((p) => (
                      <option key={p} value={p}>
                        {formatPeriodDisplay(p)}
                      </option>
                    ))}
                  </select>
                </OptionCard>
              </div>
            </SettingsCard>
          </div>

          {/* Appearance */}
          <div className={activeSection === 'appearance' ? '' : 'hidden'}>
            <SettingsCard
              icon={Palette}
              title="Appearance"
              description="The theme used by every portal on this device. Changes apply immediately."
            >
              <div className="grid gap-3 sm:grid-cols-2">
                <OptionCard
                  name="theme"
                  checked={theme === 'light'}
                  onSelect={() => onThemeChange?.('light')}
                  icon={
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-status-warning-bg text-status-warning-text">
                      <Sun className="h-5 w-5" />
                    </span>
                  }
                  title="Light"
                  description={`Classic ${companyName} gold and blue.`}
                />
                <OptionCard
                  name="theme"
                  checked={theme === 'dark'}
                  onSelect={() => onThemeChange?.('dark')}
                  icon={
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-brand-primary/10 text-brand-primary">
                      <Moon className="h-5 w-5" />
                    </span>
                  }
                  title="Dark"
                  description="Low-glare slate, easier on the eyes at night."
                />
              </div>
            </SettingsCard>
          </div>
        </div>
      </div>
    </motion.div>
  );
}
