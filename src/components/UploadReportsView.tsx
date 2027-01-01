import React, { useState, useRef, useMemo, useEffect } from 'react';
import * as XLSX from 'xlsx';
import { ViewType, AuditReport, Owner, KPIMetric, BaseWakala, PriorityWakala } from '../types';
import { normalizeMsisdn } from '../utils/msisdn';
import { formatDate, formatDateTime } from '../utils/dateFormat';
import { calculateIopReportSettlement, getActivityRules } from '../utils/activityRules';
import { addIopBasesFromReport, type IopBaseUpdate } from '../utils/iopBases';
import { resolveOwnerMatch, normalizeOwnerName } from '../utils/ownerMatch';
import { buildBaseWakalaLookup, findBaseWakala, priorityOwnerOf } from '../utils/priorityOwners';
import UnresolvedNamesReview from './UnresolvedNamesReview';
import { ownersList as initialOwners } from '../data';
import OwnerSyncDashboard from './OwnerSyncDashboard';
import DailyMgtMappingEngine from './DailyMgtMappingEngine';
import { useReportingPeriod } from './ReportingPeriodContext';
import { formatPeriodDisplay, toIsoPeriod } from '../utils/periodUtils';
import { iopSheetRows, packIopRow, parseIopReportRows, type IopReportRow } from '../utils/iopReport';
import { uploadIopReport } from '../lib/iopReport.functions';
import { IOP_REPORT_EVENT } from '../utils/iopReportClient';
import { 
  UploadCloud, 
  X, 
  CheckCircle, 
  AlertTriangle, 
  Sparkles,
  RefreshCw,
  Clock,
  Database,
  Target,
  FileSpreadsheet,
  AlertCircle,
  Calendar,
  User,
  Check,
  RotateCw,
  Info,
  Layers,
  ArrowLeft,
  ShieldCheck,
  Download,
  History,
  Diff,
  BarChart3,
  MapPin,
  Flag
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { mapTransactions } from '../utils/mappingEngine';
import { invalidateClassificationCache } from '../utils/classificationCache';
import { forgetRecordedWeeklyStatus, invalidateWeeklyStatsHistory } from '../utils/weeklyHistory';
import { getServicingRows, getServicingColumns, clearWeeklyServicingData, getDailyServicingRows } from '../utils/indexedDB';
import { persistWeeklyServicing, listStoredWeeks } from '../utils/weeklyStore';
import IopLabel from './IopLabel';
import { persistMonthlyServicing } from '../utils/monthlyStore';
import { useReportingMetadata } from '../hooks/useReportingMetadata';

// Executive KPI Analysis Engine Modular Subcomponents
import KPIExecutiveSummary from './kpi-engine/KPIExecutiveSummary';
import KPIServicingDashboard from './kpi-engine/KPIServicingDashboard';
import KPIBusinessInsights from './kpi-engine/KPIBusinessInsights';
import KPIInteractiveCharts from './kpi-engine/KPIInteractiveCharts';
import KPIHistoryArchive from './kpi-engine/KPIHistoryArchive';
import KPIComparisonStudio from './kpi-engine/KPIComparisonStudio';

interface ReportTypeConfig {
  id: 'till_sync' | 'mgt' | 'kpi' | 'weekly_kpi' | 'base_wakala_list' | 'priority_wakala' | 'iop_report';
  title: string;
  description: string;
  icon: React.ComponentType<{ className?: string }>;
}

const REPORT_TYPES: ReportTypeConfig[] = [
  {
    id: 'till_sync',
    title: 'Till Name Sync (Authoritative)',
    description: 'Upload the authoritative Till Name workbook to synchronize owners and tills, register new entities, and establish exact dashboard mappings.',
    icon: Database,
  },
  {
    id: 'mgt',
    title: 'Daily MGT Master Import',
    description: 'Extract unique Agent IDs and owners from the Daily operational sheet, reconcile differences with the operational database, and sync records.',
    icon: FileSpreadsheet,
  },
  {
    id: 'kpi',
    title: 'Monthly KPI Ingestion',
    description: 'Upload the monthly per-wakala servicing workbook (MSISDN, CI/CO, servicing value/txns, status, owner, ...) to preview and update performance dashboard metrics. Same file format as the Weekly Checkpoint upload.',
    icon: Target,
  },
  {
    id: 'weekly_kpi',
    title: 'Weekly KPI Checkpoint',
    description: 'Upload the weekly per-wakala servicing workbook (same format as Monthly KPI Ingestion) to track progress toward Monthly Targets. Stored separately to preserve monthly data integrity.',
    icon: BarChart3,
  },
  {
    id: 'base_wakala_list',
    title: 'Base Wakala List',
    description: 'Upload the company master Base Wakala roster (MSISDN, site, district, assigned owner) to build the base-network lookup used for Base vs IOP classification.',
    icon: MapPin,
  },
  {
    id: 'priority_wakala',
    title: 'Priority Wakala List',
    description: 'Upload the monthly list of priority wakala (least-served in the prior month) used to weight KPI 2\'s Normal/Priority target split.',
    icon: Flag,
  },
  {
    id: 'iop_report',
    title: 'IOP Report (Month-end)',
    description: 'Upload the month-end IOP report (TRANSACTION TILL, RETAIL AGENT MSISDN, SERV_STATUS, REVISED AMOUNT, ...). REWARD rows go to the till owner, CLAWBACK rows to the wakala owner; REWARD becomes the final KPI 1 IOP served for the month.',
    icon: Layers,
  },
];

const UPLOAD_MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
];

/** Recent months, newest first: 1 ahead through 5 back from today. */
function buildUploadMonthOptions(): string[] {
  const now = new Date();
  const options: string[] = [];
  for (let offset = 1; offset >= -5; offset--) {
    const d = new Date(now.getFullYear(), now.getMonth() + offset, 1);
    options.push(`${UPLOAD_MONTH_NAMES[d.getMonth()]} ${d.getFullYear()}`);
  }
  return options;
}

function currentUploadMonthLabel(): string {
  const now = new Date();
  return `${UPLOAD_MONTH_NAMES[now.getMonth()]} ${now.getFullYear()}`;
}

/** Day-chunked (1-7, 8-14, ...) week labels for the given "Month YYYY" string. */
function buildUploadWeekOptions(monthLabel: string): string[] {
  const [monthName, yearStr] = monthLabel.split(' ');
  const monthIndex = UPLOAD_MONTH_NAMES.indexOf(monthName);
  const year = Number(yearStr);
  if (monthIndex < 0 || !year) return [];
  const totalDays = new Date(year, monthIndex + 1, 0).getDate();
  const weeks: string[] = [];
  let weekNum = 1;
  for (let start = 1; start <= totalDays; start += 7) {
    const end = Math.min(start + 6, totalDays);
    weeks.push(`Week ${weekNum} (${monthName} ${start} - ${monthName} ${end}, ${year})`);
    weekNum++;
  }
  return weeks;
}

/** The week option containing today, when monthLabel is the current month; otherwise the first week. */
function defaultUploadWeek(monthLabel: string, weeks: string[]): string {
  if (weeks.length === 0) return '';
  if (monthLabel === currentUploadMonthLabel()) {
    const today = new Date().getDate();
    const idx = Math.min(weeks.length - 1, Math.floor((today - 1) / 7));
    return weeks[idx];
  }
  return weeks[0];
}

interface UploadReportsViewProps {
  onNavigate: (view: ViewType) => void;
  onAddAuditReport: (report: AuditReport) => void;
}

export default function UploadReportsView({ onNavigate, onAddAuditReport }: UploadReportsViewProps) {

  // Report selection state
  const [reportType, setReportType] = useState<'kpi' | 'weekly_kpi' | 'mgt' | 'till_sync' | 'base_wakala_list' | 'priority_wakala' | 'iop_report' | null>(null);
  const uploadMonthOptions = useMemo(buildUploadMonthOptions, []);
  const [uploadMonth, setUploadMonthState] = useState(currentUploadMonthLabel);
  const [uploadWeek, setUploadWeek] = useState(() => defaultUploadWeek(currentUploadMonthLabel(), buildUploadWeekOptions(currentUploadMonthLabel())));
  const uploadWeekOptions = useMemo(() => buildUploadWeekOptions(uploadMonth), [uploadMonth]);
  const setUploadMonth = (month: string) => {
    setUploadMonthState(month);
    setUploadWeek(defaultUploadWeek(month, buildUploadWeekOptions(month)));
  };

  // Priority Wakala List persistence & state
  const [priorityWakalas, setPriorityWakalas] = useState<PriorityWakala[]>(() => {
    const stored = localStorage.getItem('priorityWakalaList');
    if (stored) { try { return JSON.parse(stored); } catch (e) {} }
    return [];
  });
  const [priorityWakalaLastUpdated, setPriorityWakalaLastUpdated] = useState<string | null>(() => {
    return localStorage.getItem('priorityWakalaList_lastUpdated') || null;
  });
  const [stagedPriorityWakalas, setStagedPriorityWakalas] = useState<PriorityWakala[] | null>(null);
  // A priority list belongs to a reporting month, which can differ from the
  // calendar month, so it defaults to (and follows) the reporting month until
  // a month is picked here.
  const { currentPeriod } = useReportingPeriod();
  const [priorityPeriodPicked, setPriorityPeriodPicked] = useState<string | null>(null);
  const priorityWakalaPeriod = priorityPeriodPicked || toIsoPeriod(currentPeriod);
  const setPriorityWakalaPeriod = (period: string) => setPriorityPeriodPicked(period || null);

  // Base Wakala Index persistence & state
  const [baseWakalas, setBaseWakalas] = useState<BaseWakala[]>(() => {
    try {
      const stored = localStorage.getItem('baseWakalaIndex');
      return stored ? JSON.parse(stored) : [];
    } catch {
      return [];
    }
  });

  const [stagedBaseWakalas, setStagedBaseWakalas] = useState<{
    record: BaseWakala;
    isUpdate: boolean;
    ownerStatus: 'Matched' | 'Unmatched' | 'Unassigned';
    matchedOwnerName?: string;
  }[] | null>(null);
  const [replaceBaseWakalaIndex, setReplaceBaseWakalaIndex] = useState(false);
  const baseWakalasNotInFile = useMemo(() => {
    if (!stagedBaseWakalas) return 0;
    const inFile = new Set(stagedBaseWakalas.map(s => normalizeMsisdn(s.record.msisdn)));
    return baseWakalas.filter(b => !inFile.has(normalizeMsisdn(b.msisdn))).length;
  }, [stagedBaseWakalas, baseWakalas]);

  const [baseWakalaSuccess, setBaseWakalaSuccess] = useState<{ count: number; timestamp: string } | null>(null);

  const [showUnresolvedReview, setShowUnresolvedReview] = useState(false);

  // Base Wakala File Parsing Engine
  const parseBaseWakalaFile = (data: any) => {
    try {
      const workbook = XLSX.read(data, { type: 'array' });
      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      const rows: any[] = XLSX.utils.sheet_to_json(worksheet);

      if (!rows || rows.length === 0) {
        alert("No data rows found in the uploaded file.");
        return;
      }

      // Column keys mapping
      const msisdnKeys = ['msisdn', 'phone', 'mobile', 'till msisdn', 'tillmsisdn', 'agent id', 'agentid', 'phone number', 'branch_msisdn', 'wakala msisdn'];
      const codeKeys = ['code', 'agent code', 'agentcode', 'wakala code', 'terminal code', 'alias code', 'alias_code'];
      const fullNameKeys = ['full_name', 'fullname', 'full name', 'name', 'agent name', 'wakala name'];
      const siteIdKeys = ['siteid', 'site id', 'site', 'location id', 'site code'];
      const siteWardKeys = ['siteward', 'site ward', 'ward', 'location ward'];
      const districtKeys = ['district', 'location district', 'region/district'];
      const creationDateKeys = ['creation_date', 'creation date', 'created at', 'date created', 'date'];
      const altNoKeys = ['altern no', 'alternate no', 'alternate phone', 'alt msisdn', 'alternate number', 'altern_no', 'alt phone', 'alternno', 'alter no', 'alternative no', 'alternative number'];
      const ownerKeys = ['owner', 'owner name', 'ownername', 'master agent name', 'master agent', 'owner_name', 'sa owner', 'sa_owner', 'agent owner', 'owner code', 'ownerid', 'owner id'];

      const masterOwners = getMasterOwners();
      const existingMsisdnSet = new Set(baseWakalas.map(b => normalizeMsisdn(b.msisdn)));

      const parsed: {
        record: BaseWakala;
        isUpdate: boolean;
        ownerStatus: 'Matched' | 'Unmatched' | 'Unassigned';
        matchedOwnerName?: string;
      }[] = [];

      const seenInFile = new Set<string>();

      for (const row of rows) {
        let rawMsisdn = '';
        let rawCode = '';
        let rawFullName = '';
        let rawSiteId = '';
        let rawSiteWard = '';
        let rawDistrict = '';
        let rawCreationDate = '';
        let rawAltNo = '';
        let rawOwner = '';

        for (const k of Object.keys(row)) {
          const cleanK = k.trim().toLowerCase().replace(/[^a-z0-9]/g, '');
          const val = String(row[k] || '').trim();

          if (!rawMsisdn) {
            for (const keyPattern of msisdnKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawMsisdn = val;
                break;
              }
            }
          }
          if (!rawCode) {
            for (const keyPattern of codeKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawCode = val;
                break;
              }
            }
          }
          if (!rawFullName) {
            for (const keyPattern of fullNameKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawFullName = val;
                break;
              }
            }
          }
          if (!rawSiteId) {
            for (const keyPattern of siteIdKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawSiteId = val;
                break;
              }
            }
          }
          if (!rawSiteWard) {
            for (const keyPattern of siteWardKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawSiteWard = val;
                break;
              }
            }
          }
          if (!rawDistrict) {
            for (const keyPattern of districtKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawDistrict = val;
                break;
              }
            }
          }
          if (!rawCreationDate) {
            for (const keyPattern of creationDateKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawCreationDate = val;
                break;
              }
            }
          }
          if (!rawAltNo) {
            for (const keyPattern of altNoKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawAltNo = val;
                break;
              }
            }
          }
          if (!rawOwner) {
            for (const keyPattern of ownerKeys) {
              if (cleanK === keyPattern.replace(/[^a-z0-9]/g, '')) {
                rawOwner = val;
                break;
              }
            }
          }
        }

        // Fallback for msisdn if not captured
        if (!rawMsisdn) {
          for (const k of Object.keys(row)) {
            if (/msisdn|phone|mobile/i.test(k)) {
              rawMsisdn = String(row[k] || '').trim();
              break;
            }
          }
        }

        const normMsisdn = normalizeMsisdn(rawMsisdn);
        if (!normMsisdn || seenInFile.has(normMsisdn)) continue;
        seenInFile.add(normMsisdn);

        const normAltNo = normalizeMsisdn(rawAltNo);

        const ownerName = normalizeOwnerName(rawOwner);
        const ownerMatch = resolveOwnerMatch(rawOwner, masterOwners, 'Base Wakala List Upload');
        const ownerStatus = ownerMatch.status;
        const matchedOwnerName = ownerMatch.matchedOwner?.name;

        parsed.push({
          record: {
            msisdn: normMsisdn,
            code: rawCode || undefined,
            fullName: rawFullName || undefined,
            siteId: rawSiteId || undefined,
            siteWard: rawSiteWard || undefined,
            district: rawDistrict || undefined,
            alternateNumber: normAltNo || undefined,
            altMsisdn: normAltNo || undefined,
            ownerName: ownerName,
            creationDate: rawCreationDate || undefined
          },
          isUpdate: existingMsisdnSet.has(normMsisdn),
          ownerStatus,
          matchedOwnerName
        });
      }

      if (parsed.length === 0) {
        alert("No valid Base Wakala MSISDN numbers could be extracted. Please check column headers (e.g., 'MSISDN', 'Full_Name', 'OWNER', 'district').");
        return;
      }

      setStagedBaseWakalas(parsed);
    } catch (err) {
      console.error("Error parsing Base Wakala List file:", err);
      alert("Could not parse file. Please provide a valid CSV or Excel file.");
    }
  };

  const handleConfirmBaseWakalaCommit = () => {
    if (!stagedBaseWakalas) return;

    const wakalaMap = new Map<string, BaseWakala>();
    if (!replaceBaseWakalaIndex) {
      for (const item of baseWakalas) {
        wakalaMap.set(normalizeMsisdn(item.msisdn), item);
      }
    }

    for (const item of stagedBaseWakalas) {
      wakalaMap.set(normalizeMsisdn(item.record.msisdn), item.record);
    }

    const updatedArray = Array.from(wakalaMap.values());
    const nowStr = formatDateTime(new Date());

    localStorage.setItem('baseWakalaIndex', JSON.stringify(updatedArray));
    localStorage.setItem('baseWakalaIndex_lastUpdated', nowStr);
    invalidateClassificationCache();

    setBaseWakalas(updatedArray);
    setBaseWakalaSuccess({
      count: stagedBaseWakalas.length,
      timestamp: nowStr,
    });
    setStagedBaseWakalas(null);
    setReplaceBaseWakalaIndex(false);
    setSelectedFile(null);

    if (onAddAuditReport) {
      onAddAuditReport({
        id: `base_wakala_${Date.now()}`,
        fileName: 'Base_Wakala_List.xlsx',
        type: 'Base Wakala List',
        uploadedBy: lastUploadedBy,
        date: nowStr,
        size: `${stagedBaseWakalas.length} records`,
        status: 'Success',
      });
    }
  };

  /**
   * Month-end IOP report upload, shown step by step on the page (no pop-ups:
   * installed phone apps can block them, which made the upload look dead).
   */
  type IopUpload =
    | { step: 'saving'; fileName: string; month: string; rowCount: number }
    | { step: 'chooseMonth'; fileName: string; rows: IopReportRow[]; fileMonth: string; pickedMonth: string }
    | {
        step: 'done'; fileName: string; month: string; reward: number; rewardRows: number; clawback: number; clawbackRows: number;
        bases: IopBaseUpdate | null;
      }
    | { step: 'error'; fileName: string; message: string; retry?: { rows: IopReportRow[]; month: string } };
  const [iopUpload, setIopUpload] = useState<IopUpload | null>(null);

  const saveIopReport = async (fileName: string, rows: IopReportRow[], month: string) => {
    setIopUpload({ step: 'saving', fileName, month, rowCount: rows.length });
    try {
      await uploadIopReport({ data: { month, fileName, rows: rows.map(packIopRow) } });
      window.dispatchEvent(new Event(IOP_REPORT_EVENT));
      onAddAuditReport?.({
        id: `iop_report_${Date.now()}`,
        fileName,
        type: 'IOP Report',
        uploadedBy: lastUploadedBy,
        date: formatDateTime(new Date()),
        size: `${rows.length} rows`,
        status: 'Success',
        iopMonth: month,
      });
      // Each MF keeps the wakala outside the base their tills earned REWARD on.
      let bases: IopBaseUpdate | null = null;
      try {
        bases = addIopBasesFromReport(rows, month, formatDate(new Date()));
      } catch (err) {
        console.error('IOP wakala bases not updated:', err);
      }
      const total = (st: IopReportRow['status']) => rows.filter(r => r.status === st);
      setIopUpload({
        bases,
        step: 'done', fileName, month,
        reward: total('REWARD').reduce((sum, r) => sum + r.revisedAmount, 0), rewardRows: total('REWARD').length,
        clawback: total('CLAWBACK').reduce((sum, r) => sum + r.revisedAmount, 0), clawbackRows: total('CLAWBACK').length,
      });
    } catch (err) {
      console.error('IOP report upload failed:', err);
      const message = err instanceof Error ? err.message : String(err);
      setIopUpload({
        step: 'error', fileName, retry: { rows, month },
        message: /failed to fetch|network|load failed/i.test(message)
          ? 'The connection dropped before the server answered. Check the internet connection and try again.'
          : message,
      });
    }
  };

  const parseIopReportFile = async (data: any, fileName: string) => {
    try {
      const workbook = XLSX.read(data, { type: 'array' });
      const sheet = workbook.Sheets[workbook.SheetNames[0]];
      // The header row is found wherever it is: the telco's file has a title row above it.
      const sheetRows = iopSheetRows(XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '', raw: true }) as unknown[][]);
      const rows = parseIopReportRows(sheetRows);
      if (!rows.length) {
        setIopUpload({ step: 'error', fileName, message: 'No REWARD or CLAWBACK rows were found in this file.' });
        return;
      }
      const month = toIsoPeriod(uploadMonth);
      // MAX_DATE (an Excel date number or text) names the month the bank closed.
      const maxDates = sheetRows
        .map(r => Object.entries(r).find(([k]) => k.replace(/[^a-z]/gi, '').toLowerCase() === 'maxdate')?.[1])
        .filter(v => v !== undefined && v !== '');
      const fileMonths = Array.from(new Set(maxDates.map(v => {
        if (typeof v === 'number') {
          const d = XLSX.SSF.parse_date_code(v);
          return d ? `${d.y}-${String(d.m).padStart(2, '0')}` : '';
        }
        return String(v).slice(0, 7);
      }).filter(m => /^\d{4}-\d{2}$/.test(m))));
      if (fileMonths.length === 1 && fileMonths[0] !== month) {
        setIopUpload({ step: 'chooseMonth', fileName, rows, fileMonth: fileMonths[0], pickedMonth: month });
        return;
      }
      await saveIopReport(fileName, rows, month);
    } catch (err) {
      console.error('IOP report read failed:', err);
      setIopUpload({ step: 'error', fileName, message: `The file could not be read: ${err instanceof Error ? err.message : String(err)}` });
    } finally {
      setSelectedFile(null);
    }
  };

  const parsePriorityWakalaFile = (data: any) => {
    try {
      const workbook = XLSX.read(data, { type: 'array' });
      
      const targetSheetCandidates = [
        'unserviced_wakala',
        'unserviced wakala',
        'priority_wakala',
        'priority wakala',
        'priority wakala list',
        'priority_wakala_list'
      ];

      let selectedSheetName = workbook.SheetNames[0];
      for (const name of workbook.SheetNames) {
        const normName = name.trim().toLowerCase();
        if (targetSheetCandidates.includes(normName)) {
          selectedSheetName = name;
          break;
        }
      }

      const worksheet = workbook.Sheets[selectedSheetName];
      const rows: any[] = XLSX.utils.sheet_to_json(worksheet);

      if (!rows || rows.length === 0) {
        alert(`No data rows found in sheet '${selectedSheetName}' of the uploaded file.`);
        return;
      }

      // Build Base Wakala Lookups (code map & msisdn map)
      const currentBaseWakalas: BaseWakala[] = baseWakalas && baseWakalas.length > 0 ? baseWakalas : (() => {
        try {
          const saved = localStorage.getItem('baseWakalaIndex');
          return saved ? JSON.parse(saved) : [];
        } catch (e) {
          return [];
        }
      })();

      const baseLookup = buildBaseWakalaLookup(currentBaseWakalas);

      // Exact header match candidate arrays
      const codeHeaderCandidates = ['wakala code', 'wakala_code', 'code', 'agent code', 'agent_code', 'terminal code', 'terminal_code'];
      const msisdnHeaderCandidates = ['msisdn', 'wakala msisdn', 'wakala_msisdn', 'phone', 'mobile', 'site msisdn', 'site_msisdn', 'till msisdn', 'till_msisdn', 'phone number', 'phone_number', 'alternate number', 'alt msisdn'];

      let codeColKey: string | null = null;
      let msisdnColKey: string | null = null;

      if (rows.length > 0) {
        const sampleKeys = Object.keys(rows[0]);
        for (const k of sampleKeys) {
          const cleanK = k.trim().toLowerCase();
          if (!codeColKey && codeHeaderCandidates.includes(cleanK)) {
            codeColKey = k;
          }
          if (!msisdnColKey && msisdnHeaderCandidates.includes(cleanK)) {
            msisdnColKey = k;
          }
        }
      }

      const currentDate = formatDate(new Date());
      // Resolve owners the same way Base Wakala List Upload does, so a priority
      // wakala only inherits an owner that the rest of the app can also resolve
      // (getOwnerPortfolio / calculateKPI2 match by ownerId or exact ownerName —
      // a raw, unresolved name from the Base Wakala Index would silently match
      // nothing and the wakala would never surface on any owner's profile or
      // the Targets page).
      const masterOwners = getMasterOwners();
      const parsed: PriorityWakala[] = [];
      const seenKeys = new Set<string>();
      let rejectedCount = 0;
      let unresolvedOwnerCount = 0;

      for (const row of rows) {
        const rawCode = codeColKey ? String(row[codeColKey] ?? '').trim() : '';
        const rawMsisdn = msisdnColKey ? String(row[msisdnColKey] ?? '').trim() : '';

        const matchedBase = findBaseWakala(baseLookup, rawCode, rawMsisdn);

        if (matchedBase) {
          const normMsisdn = normalizeMsisdn(matchedBase.msisdn || rawMsisdn);
          const key = normMsisdn || matchedBase.wakalaCode || rawCode;
          if (key && !seenKeys.has(key)) {
            seenKeys.add(key);
            const owner = priorityOwnerOf(matchedBase, masterOwners, 'Priority Wakala List Upload');
            if (!owner.resolved) unresolvedOwnerCount++;
            parsed.push({
              msisdn: normMsisdn,
              wakalaCode: matchedBase.wakalaCode || matchedBase.code || rawCode || undefined,
              ownerId: owner.ownerId,
              ownerName: owner.ownerName,
              period: priorityWakalaPeriod,
              importedAt: currentDate
            });
          }
        } else {
          rejectedCount++;
        }
      }

      if (parsed.length === 0) {
        if (workbook.SheetNames.length > 1) {
          alert(`No Priority Wakala rows could be matched in sheet '${selectedSheetName}'. This file has multiple sheets (${workbook.SheetNames.join(', ')}) — if your per-Wakala list is on a different sheet, rename it to 'Unserviced_Wakala' or ensure it contains a Phone Number/MSISDN column.`);
        } else {
          alert(`No Priority Wakala rows could be matched to the Base Wakala Index in sheet '${selectedSheetName}' (${rejectedCount} rows rejected). Please ensure columns match exact headers like 'Wakala Code' or 'MSISDN', and records exist in the Base Wakala Index.`);
        }
        return;
      }

      alert(`Parsed ${parsed.length} Priority Wakalas successfully.${rejectedCount > 0 ? ` ${rejectedCount} rows were rejected because they could not be matched to an existing Base Wakala record.` : ''}${unresolvedOwnerCount > 0 ? ` ${unresolvedOwnerCount} matched a Wakala but its owner name could not be resolved to a registered Owner — those will save but won't appear under any owner's profile or the Targets page until the owner name is fixed in the Base Wakala Index (see the "Resolved Owner" column below).` : ''}`);
      setStagedPriorityWakalas(parsed);
    } catch (err) {
      console.error("Error parsing Priority Wakala file:", err);
      alert("Could not parse file. Please provide a valid CSV or Excel file.");
    }
  };

  const handleConfirmPriorityWakalaCommit = () => {
    if (!stagedPriorityWakalas) return;

    // Keep every existing record NOT in the period being uploaded, then
    // add the newly staged records for this period — this replaces the
    // period's list rather than merging into one endless registry.
    // The month is taken from the Target Period box at commit time: it can
    // be changed in the preview, after the rows were parsed.
    const otherPeriods = priorityWakalas.filter(p => p.period !== priorityWakalaPeriod);
    const updatedArray = [...otherPeriods, ...stagedPriorityWakalas.map(p => ({ ...p, period: priorityWakalaPeriod }))];

    const nowStr = formatDateTime(new Date());

    localStorage.setItem('priorityWakalaList', JSON.stringify(updatedArray));
    localStorage.setItem('priorityWakalaList_lastUpdated', nowStr);

    setPriorityWakalas(updatedArray);
    setPriorityWakalaLastUpdated(nowStr);
    setStagedPriorityWakalas(null);
    setSelectedFile(null);

    if (onAddAuditReport) {
      onAddAuditReport({
        id: `priority_wakala_${Date.now()}`,
        fileName: 'Priority_Wakala_List.xlsx',
        type: 'Priority Wakala List',
        uploadedBy: lastUploadedBy,
        date: nowStr,
        size: `${stagedPriorityWakalas.length} records (${priorityWakalaPeriod})`,
        status: 'Success',
      });
    }
  };

  const selectedReportConfig = useMemo(() => {
    return REPORT_TYPES.find((r) => r.id === reportType);
  }, [reportType]);

  /**
   * Builds and downloads a starter workbook for the selected report type,
   * with the exact headers each parser accepts (mapTransactions,
   * parseKPIExcelFileShared, parseBaseWakalaFile, parsePriorityWakalaFile,
   * OwnerSyncDashboard's column matcher) plus example rows, so a user knows
   * the required format before uploading.
   */
  const downloadReportTemplate = () => {
    if (!reportType) return;

    const wb = XLSX.utils.book_new();
    const fileNames: Record<string, string> = {
      kpi: 'Monthly_KPI_Template.xlsx',
      weekly_kpi: 'Weekly_KPI_Template.xlsx',
      mgt: 'Daily_MGT_Template.xlsx',
      base_wakala_list: 'Base_Wakala_List_Template.xlsx',
      priority_wakala: 'Priority_Wakala_List_Template.xlsx',
      till_sync: 'Till_Name_Sync_Template.xlsx',
      iop_report: 'IOP_Report_Template.xlsx',
    };

    if (reportType === 'kpi' || reportType === 'weekly_kpi') {
      // Same single-sheet format for both Monthly and Weekly — this is what
      // parseKPIExcelFileShared actually accepts (a lone sheet of raw
      // per-wakala servicing rows; there is no separate KPI Summary sheet in
      // real exports). siteward/district are left out since ingestion drops
      // them too.
      const sheet = XLSX.utils.aoa_to_sheet([
        [
          'Month', 'MSISDN', 'Alias_Code', 'Full_Name', 'siteid', 'Sales_region',
          'CI_val', 'CO_val', 'CICO', 'CI_Txns', 'CO_Txns', 'C2C_val',
          'SA_Servicing_Val', 'SA_Servicing_Txns', 'SA_Parent_Servicing_Val', 'IOP',
          'SA_Parent_Servicing_Txns', 'CP_Servicing_Val', 'CP_Servicing_Txns',
          'AGG_Servicing_Val', 'AGG_Servicing_Txns', 'EPOD_val', 'EPOD_Txns',
          'creation_date', 'servicing_status', 'wakala_status', 'prod_seller', 'OWNER',
        ],
        [
          '2026-09', '255700111222', '571987', 'Juma Athumani', 'MTR004', 'Newala',
          57095000, 26132000, 83227000, 391, 97, 1428000,
          113470000, 44, 71370000, 42100000,
          18, 78000000, 12,
          88800000, 41, 129600, 93,
          '2026-01-15', 1, 1, 0, 'ABDUL',
        ],
        [
          '2026-09', '255700333444', '583360', 'Fatma Hassan', 'MTR034', 'Masasi',
          17849500, 53357600, 71207100, 260, 214, 60000,
          222436000, 189, 171936000, 50500000,
          165, 75025000, 18,
          86900000, 55, 12000, 6,
          '2026-01-11', 1, 1, 0, 'MOHAMED',
        ],
      ]);
      XLSX.utils.book_append_sheet(wb, sheet, 'Servicing Data');
    } else if (reportType === 'mgt') {
      const sheet = XLSX.utils.aoa_to_sheet([
        ['Transaction_ID', 'Branch_msisdn', 'Dest_MSISDN', 'Amount', 'Status', 'Transfer_Date'],
        ['TXN-0001001', '255700111222', '255700333444', 25000, 'Completed', '2026-09-01'],
        ['TXN-0001002', '255700555666', '255700777888', 18000, 'Completed', '2026-09-01'],
      ]);
      XLSX.utils.book_append_sheet(wb, sheet, 'Daily MGT');
    } else if (reportType === 'base_wakala_list') {
      const sheet = XLSX.utils.aoa_to_sheet([
        ['MSISDN', 'Code', 'Full_Name', 'SiteID', 'SiteWard', 'District', 'Altern_No', 'Owner', 'Creation_Date'],
        ['255700111222', 'WK-001', 'Juma Athumani Shop', 'ST-2201', 'Kariakoo', 'Ilala', '255700999888', 'Juma Athumani', '2026-01-15'],
      ]);
      XLSX.utils.book_append_sheet(wb, sheet, 'Base Wakala List');
    } else if (reportType === 'priority_wakala') {
      const sheet = XLSX.utils.aoa_to_sheet([
        ['Wakala Code', 'MSISDN'],
        ['WK-001', '255700111222'],
      ]);
      XLSX.utils.book_append_sheet(wb, sheet, 'Priority Wakala List');
    } else if (reportType === 'till_sync') {
      const sheet = XLSX.utils.aoa_to_sheet([
        ['Transaction Till', 'MGT Till Name', 'Owner', 'Title', 'Location', 'Status'],
        ['255711223344', 'Kariakoo Retail', 'Abubakar Khalid', 'MFS', 'Dar es Salaam', 'Active'],
      ]);
      XLSX.utils.book_append_sheet(wb, sheet, 'Till Name Sync');
    } else if (reportType === 'iop_report') {
      const sheet = XLSX.utils.aoa_to_sheet([
        ['TRANSACTION TILL', 'RETAIL AGENT MSISDN', 'SERV_STATUS', 'MAX_DATE', 'MGT_TILL_Name', 'CICO VALUE', 'CICO RATIO', 'REVISED AMOUNT'],
        ['255716251310', '255652163346', 'REWARD', '2026-09-30', 'BALWYN INVESTMENT MGT', 6651700, 2.52, 2640000],
        ['255711934395', '255716253667', 'CLAWBACK', '2026-09-30', 'MGT_LUKSA FINANCIAL SE', 221016400, 40.18, 5500000],
      ]);
      XLSX.utils.book_append_sheet(wb, sheet, 'IOP Report');
    } else {
      return;
    }

    XLSX.writeFile(wb, fileNames[reportType] || 'Report_Template.xlsx');
  };

  // Drag-and-drop & File state
  const [dragActive, setDragActive] = useState(false);
  const [selectedFile, setSelectedFile] = useState<{ name: string; size: number } | null>(null);
  const [isUploading, setIsUploading] = useState(false);
  const [uploadProgress, setUploadProgress] = useState(0);
  
  // Applet workflow states: 'selection' -> 'reconciliation' -> 'importing' -> 'completed'
  const [importState, setImportState] = useState<'selection' | 'reconciliation' | 'importing' | 'completed'>('selection');

  // KPI-specific state
  const [kpiValidation, setKpiValidation] = useState<{
    isValidExcel: boolean | null;
    sheet1Exists: boolean | null;
    sheet2Exists: boolean | null;
    sheet1ColumnsValid: boolean | null;
    sheet2HeaderValid: boolean | null;
    errors: string[];
  }>({
    isValidExcel: null,
    sheet1Exists: null,
    sheet2Exists: null,
    sheet1ColumnsValid: null,
    sheet2HeaderValid: null,
    errors: []
  });

  const [parsedKpis, setParsedKpis] = useState<any[]>([]); // KPI Summary rows from Sheet 1
  const [parsedServicing, setParsedServicing] = useState<any[]>([]); // Servicing rows from Sheet 2
  const [servicingColumns, setServicingColumns] = useState<string[]>([]); // All auto-detected columns

  // KPI Workbook Preview & Table Interaction States
  const [activeKpiTab, setActiveKpiTab] = useState<string>('executive');
  const [viewMode, setViewMode] = useState<'active_analysis' | 'history_archive' | 'comparison_center'>('active_analysis');
  const [compareMonthA, setCompareMonthA] = useState<string>('');
  const [isKpiLoading, setIsKpiLoading] = useState(false);
  const [workbookStats, setWorkbookStats] = useState<{
    fileName: string;
    numSheets: number;
    sheetNames: string[];
    sheet1Rows: number;
    sheet1Cols: number;
    sheet2Rows: number;
    sheet2Cols: number;
    processingTimeMs: number;
  } | null>(null);

  // Confirmation dialog
  const [showConfirmDialog, setShowConfirmDialog] = useState(false);
  // null while checking; true when the selected week already holds data that saving will replace.
  const [weekAlreadyStored, setWeekAlreadyStored] = useState<boolean | null>(null);
  const isWeeklyConfirm = showConfirmDialog && reportType === 'weekly_kpi';

  useEffect(() => {
    if (!isWeeklyConfirm) return;
    let cancelled = false;
    setWeekAlreadyStored(null);
    listStoredWeeks().then((weeks) => {
      if (!cancelled) setWeekAlreadyStored(weeks.includes(uploadWeek));
    });
    return () => { cancelled = true; };
  }, [isWeeklyConfirm, uploadWeek]);

  // Staging list and filter states
  const [parsedMgtTransactions, setParsedMgtTransactions] = useState<any[]>([]);
  
  // Stepper state
  const [activeStep, setActiveStep] = useState(0);
  const [importProgress, setImportProgress] = useState(0);

  // Stats for the final completed screen
  const [syncStats, setSyncStats] = useState({
    processed: 0,
    created: 0,
    updated: 0,
    skipped: 0
  });

  const fileInputRef = useRef<HTMLInputElement>(null);

  // Metadata details via shared hook
  const { reportingMonth, lastUpload, activeUserName } = useReportingMetadata();
  const currentReportingMonth = reportingMonth;
  const lastUploadDate = lastUpload;
  const lastUploadedBy = activeUserName;

  const handleLoadActiveReport = async (report: any) => {
    setIsKpiLoading(true);
    try {
      const rows = await getServicingRows(report.reportingMonth);
      const cols = await getServicingColumns(report.reportingMonth);
      setParsedKpis(report.kpis);
      setParsedServicing(rows);
      setServicingColumns(cols.length > 0 ? cols : [
        "Transaction ID",
        "Wakala Name",
        "Zone",
        "Servicing Date",
        "Volume (TZS)",
        "Commission TZS",
        "Agent ID",
        "Status",
        "Network",
        "Liquidity Ratio"
      ]);
      setViewMode('active_analysis');
      setActiveKpiTab('executive');
    } catch (err: any) {
      console.error("Error loading historical report:", err);
      alert(`Error loading historical report data: ${err.message || err}`);
    } finally {
      setIsKpiLoading(false);
    }
  };

  // Shared master owners list fetched from localStorage or fallback
  const getMasterOwners = (): Owner[] => {
    const saved = localStorage.getItem('ownersList');
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch (e) {
        console.error(e);
      }
    }
    return initialOwners;
  };

  // Shared tills list fetched from localStorage or fallback
  const getTillsList = () => {
    const saved = localStorage.getItem('tillsList');
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch (e) {
        console.error(e);
      }
    }
    return [];
  };

  // Preset MGT Demonstration Dataset

  const parseKPIExcelFileShared = (data: any, periodType: 'monthly' | 'weekly') => {
    const startTime = performance.now();
    const errorsList: string[] = [];
    let isValidExcel = false;
    let sheet1Exists = false;
    let sheet2Exists = false;
    let sheet1ColumnsValid = false;
    let sheet2HeaderValid = false;

    let workbook: XLSX.WorkBook | null = null;
    try {
      workbook = XLSX.read(data, { type: 'array' });
      isValidExcel = true;
    } catch (e) {
      errorsList.push("Uploaded file is not a valid Excel workbook.");
    }

    if (!workbook) {
      setKpiValidation({
        isValidExcel,
        sheet1Exists: false,
        sheet2Exists: false,
        sheet1ColumnsValid: false,
        sheet2HeaderValid: false,
        errors: errorsList
      });
      setImportState('reconciliation');
      return;
    }

    const sheetNames = workbook.SheetNames;

    // Find Sheet 1 (Executive KPI Summary) and Sheet 2 (Servicing Data).
    // The KPI Summary sheet is optional: the real-world weekly/monthly export
    // is often a single sheet of raw per-wakala rows with no separate targets
    // sheet at all, and that's fine — only the Servicing Data rows are ever
    // written to the database (see persistWeeklyServicing/persistMonthlyServicing
    // below); the Executive KPI Summary tab is a cosmetic, localStorage-only
    // preview. So a lone sheet is treated as the Servicing Data sheet rather
    // than rejected for lacking KPI columns.
    let sheet1Name: string | undefined;
    let sheet2Name: string | undefined;

    if (sheetNames.length === 1) {
      sheet2Name = sheetNames[0];
      sheet2Exists = true;
    } else {
      const kpiSheetIdx = sheetNames.findIndex(name =>
        name.toLowerCase().replace(/\s+/g, '').includes('kpisummary') ||
        name.toLowerCase().includes('kpi')
      );
      if (kpiSheetIdx !== -1) {
        sheet1Name = sheetNames[kpiSheetIdx];
        sheet1Exists = true;
      } else {
        sheet1Name = sheetNames[0];
        sheet1Exists = true;
      }

      const servicingSheetIdx = sheetNames.findIndex((name, idx) =>
        idx !== kpiSheetIdx && (
          name.toLowerCase().replace(/\s+/g, '').includes('servicingdata') ||
          name.toLowerCase().includes('servicing') ||
          name.toLowerCase().includes('data')
        )
      );
      if (servicingSheetIdx !== -1) {
        sheet2Name = sheetNames[servicingSheetIdx];
        sheet2Exists = true;
      } else {
        const availableIndices = Array.from({ length: sheetNames.length }, (_, i) => i).filter(i => i !== kpiSheetIdx);
        if (availableIndices.length >= 1) {
          sheet2Name = sheetNames[availableIndices[0]];
          sheet2Exists = true;
        }
      }
    }

    if (!sheet2Exists) {
      errorsList.push("Servicing Data worksheet not found.");
    }

    let sheet1Data: any[][] = [];
    let sheet1HeaderIdx = -1;
    let sheet1Headers: string[] = [];

    if (sheet1Exists && sheet1Name) {
      const sheet1 = workbook.Sheets[sheet1Name];
      sheet1Data = XLSX.utils.sheet_to_json(sheet1, { header: 1 });
      
      const findSheet1HeaderRow = () => {
        for (let r = 0; r < Math.min(sheet1Data.length, 15); r++) {
          const row = sheet1Data[r];
          if (!row || !Array.isArray(row)) continue;
          const rowStrings = row.map(cell => String(cell || '').trim().toLowerCase());
          
          const hasKpi = rowStrings.some(s => s === 'kpi' || s === 'kpi name' || s.startsWith('kpi'));
          const hasTarget = rowStrings.some(s => s === 'monthly target' || s === 'target');
          const hasAchieved = rowStrings.some(s => s === 'mtd achieved' || s === 'achieved');
          const hasPerformance = rowStrings.some(s => s.includes('performance'));
          const hasStatus = rowStrings.some(s => s === 'status');

          if (hasKpi && hasTarget && hasAchieved && hasPerformance && hasStatus) {
            sheet1HeaderIdx = r;
            sheet1Headers = row.map(cell => String(cell || '').trim());
            return true;
          }
        }
        return false;
      };

      // Not pushed to errorsList: the KPI Summary sheet is optional (see the
      // sheet-detection comment above), so a missing/mismatched columns
      // layout here only affects the checklist status, not ingestion.
      const hasSheet1Headers = findSheet1HeaderRow();
      if (hasSheet1Headers && sheet1HeaderIdx !== -1) {
        sheet1ColumnsValid = true;
      }
    }

    let sheet2Data: any[][] = [];
    let sheet2HeaderIdx = -1;
    let sheet2Headers: string[] = [];

    if (sheet2Exists && sheet2Name) {
      const sheet2 = workbook.Sheets[sheet2Name];
      // defval keeps short/sparse rows aligned with the header positions, so
      // trailing blank cells no longer shift values into the wrong columns.
      sheet2Data = XLSX.utils.sheet_to_json(sheet2, { header: 1, defval: '', blankrows: false });

      // A title/banner row above the real header used to be taken as the
      // header, which silently mislabelled every column. Score candidate rows
      // and pick the one that actually looks like a header.
      const scoreHeaderRow = (row: any[]): number => {
        if (!row || !Array.isArray(row)) return -1;
        const cells = row.map(c => String(c ?? '').trim()).filter(v => v !== '');
        if (cells.length < 2) return -1;
        const textCells = cells.filter(v => isNaN(Number(v.replace(/,/g, ''))));
        if (textCells.length < Math.max(2, Math.ceil(cells.length * 0.6))) return -1;
        let score = cells.length;
        const norm = cells.map(v => v.toLowerCase().replace(/[\s_-]+/g, ''));
        if (norm.some(v => v.includes('msisdn') || v.includes('phone'))) score += 100;
        if (norm.some(v => v.includes('status'))) score += 20;
        if (norm.some(v => v.includes('servicing') || v.includes('txn') || v.includes('val'))) score += 20;
        return score;
      };

      const findSheet2HeaderRow = () => {
        let bestIdx = -1;
        let bestScore = 0;
        for (let r = 0; r < Math.min(sheet2Data.length, 15); r++) {
          const score = scoreHeaderRow(sheet2Data[r]);
          if (score > bestScore) {
            bestScore = score;
            bestIdx = r;
          }
        }
        if (bestIdx === -1) {
          // Fallback: first non-empty row (previous behaviour).
          for (let r = 0; r < Math.min(sheet2Data.length, 10); r++) {
            const row = sheet2Data[r];
            if (row && Array.isArray(row) && row.some(cell => String(cell ?? '').trim() !== '')) {
              bestIdx = r;
              break;
            }
          }
        }
        if (bestIdx === -1) return false;
        sheet2HeaderIdx = bestIdx;
        sheet2Headers = (sheet2Data[bestIdx] as any[]).map(cell => String(cell ?? '').trim());
        return true;
      };

      const hasSheet2Headers = findSheet2HeaderRow();
      if (hasSheet2Headers && sheet2HeaderIdx !== -1 && sheet2Headers.length > 0) {
        sheet2HeaderValid = true;
      } else {
        errorsList.push("Sheet 2 (Servicing Data) does not contain a valid header row.");
      }
    }

    // Parse Sheet 1 KPI Data
    const finalKpiRows: any[] = [];
    if (sheet1Exists && sheet1ColumnsValid) {
      const s1HeadersLower = sheet1Headers.map(h => h.toLowerCase());
      const kpiColIdx = s1HeadersLower.findIndex(s => s === 'kpi' || s === 'kpi name' || s.startsWith('kpi'));
      const targetColIdx = s1HeadersLower.findIndex(s => s === 'monthly target' || s === 'target');
      const achievedColIdx = s1HeadersLower.findIndex(s => s === 'mtd achieved' || s === 'achieved');
      const performanceColIdx = s1HeadersLower.findIndex(s => s.includes('performance'));
      const statusColIdx = s1HeadersLower.findIndex(s => s === 'status');

      for (let r = sheet1HeaderIdx + 1; r < sheet1Data.length; r++) {
        const row = sheet1Data[r];
        if (!row || !Array.isArray(row) || row.length === 0) continue;
        
        const kpiName = String(row[kpiColIdx] || '').trim();
        if (!kpiName) continue;

        const monthlyTarget = String(row[targetColIdx] !== undefined ? row[targetColIdx] : '').trim();
        const mtdAchieved = String(row[achievedColIdx] !== undefined ? row[achievedColIdx] : '').trim();
        const performanceVal = String(row[performanceColIdx] !== undefined ? row[performanceColIdx] : '').trim();
        const statusVal = String(row[statusColIdx] || '').trim();

        let perfPct = 0;
        if (performanceVal) {
          const cleanPerf = performanceVal.replace('%', '').trim();
          const parsedNum = parseFloat(cleanPerf);
          if (!isNaN(parsedNum)) {
            if (parsedNum < 1.0 && performanceVal.indexOf('%') === -1) {
              perfPct = Math.round(parsedNum * 100);
            } else {
              perfPct = Math.round(parsedNum);
            }
          }
        }

        const cleanNum = (str: string) => {
          const num = parseFloat(str.replace(/[^0-9.-]/g, ''));
          return isNaN(num) ? 0 : num;
        };

        finalKpiRows.push({
          id: `kpi-parsed-${r}-${Date.now()}`,
          name: kpiName,
          target: monthlyTarget,
          targetVal: cleanNum(monthlyTarget),
          achieved: mtdAchieved,
          achievedVal: cleanNum(mtdAchieved),
          performance: perfPct,
          status: statusVal.toUpperCase()
        });
      }
    }
    setParsedKpis(finalKpiRows);

    // Parse Sheet 2 Servicing Data
    const finalServicingRows: any[] = [];
    let uniqueSheet2Headers: string[] = [];
    // These location columns aren't tracked by the ownership/KPI model —
    // dropped from ingestion rather than left to pass through unused.
    const EXCLUDED_SERVICING_COLUMNS = new Set(['siteward', 'district']);
    const isExcludedServicingColumn = (header: string) =>
      EXCLUDED_SERVICING_COLUMNS.has(header.trim().toLowerCase().replace(/[\s_-]+/g, ''));
    // Original sheet column index for each retained header in uniqueSheet2Headers,
    // since excluded columns leave gaps in that mapping.
    let includedColumnIndices: number[] = [];
    if (sheet2Exists && sheet2HeaderValid) {
      // Repeated header labels used to overwrite each other, losing a column's
      // values entirely — suffix duplicates instead.
      const seenHeaders = new Map<string, number>();
      uniqueSheet2Headers = [];
      includedColumnIndices = [];
      sheet2Headers.forEach((header, idx) => {
        if (isExcludedServicingColumn(header)) return;
        const base = header.trim() !== '' ? header.trim() : `Column_${idx + 1}`;
        const seen = seenHeaders.get(base) || 0;
        seenHeaders.set(base, seen + 1);
        uniqueSheet2Headers.push(seen === 0 ? base : `${base}_${seen + 1}`);
        includedColumnIndices.push(idx);
      });
      setServicingColumns(uniqueSheet2Headers);

      for (let r = sheet2HeaderIdx + 1; r < sheet2Data.length; r++) {
        const row = sheet2Data[r];
        if (!row || !Array.isArray(row) || row.length === 0) continue;
        if (row.every(cell => cell === undefined || cell === null || String(cell).trim() === '')) continue;

        const rowObj: Record<string, any> = {};

        uniqueSheet2Headers.forEach((header, i) => {
          const idx = includedColumnIndices[i];
          const value = row[idx];
          rowObj[header] = value !== undefined && value !== null ? String(value).trim() : '';
        });

        // TASK A1: Derive deterministic _id from row content fields rather than Date.now()
        const rowMsisdn = (
          rowObj.MSISDN || rowObj.msisdn || rowObj.MSISDN_NO || rowObj['MSISDN NO'] ||
          rowObj.Phone || rowObj.phone || rowObj['Phone Number'] || rowObj['Branch_msisdn'] || ''
        ).trim();

        const rowSiteId = (
          rowObj.siteid || rowObj.site_id || rowObj.SiteID || rowObj.SITEID ||
          rowObj['Site ID'] || rowObj['SITE ID'] || rowObj['Site_ID'] || ''
        ).trim();

        const rowCode = (
          rowObj.Agent_Code || rowObj.agent_code || rowObj['Agent Code'] || rowObj.code || rowObj.Code || ''
        ).trim();

        const rowOwner = (
          rowObj.Owner_Name || rowObj.owner_name || rowObj['Wakala Name'] || rowObj.owner || rowObj.Owner || ''
        ).trim();

        const rowTxId = (
          rowObj['Transaction ID'] || rowObj['transactionId'] || rowObj['TxID'] || rowObj.id || ''
        ).trim();

        let stableId = '';
        if (rowTxId && rowMsisdn) {
          stableId = `servicing-${rowTxId}-${rowMsisdn}`;
        } else if (rowTxId) {
          stableId = `servicing-tx-${rowTxId}`;
        } else if (rowMsisdn && rowSiteId) {
          stableId = `servicing-${rowMsisdn}-${rowSiteId}`;
        } else if (rowMsisdn && rowCode) {
          stableId = `servicing-${rowMsisdn}-${rowCode}`;
        } else if (rowMsisdn && rowOwner) {
          stableId = `servicing-${rowMsisdn}-${rowOwner}`;
        } else if (rowMsisdn) {
          stableId = `servicing-${rowMsisdn}-${r}`;
        } else if (rowSiteId && rowCode) {
          stableId = `servicing-${rowSiteId}-${rowCode}`;
        } else if (rowSiteId) {
          stableId = `servicing-${rowSiteId}-${r}`;
        } else {
          stableId = `servicing-row-${r}`;
        }

        rowObj._id = stableId;
        finalServicingRows.push(rowObj);
      }
    } else {
      setServicingColumns([]);
    }
    setParsedServicing(finalServicingRows);

    // If Sheet 2 exists but contains 0 data rows, push warning
    if (sheet2Exists && sheet2HeaderValid && finalServicingRows.length === 0) {
      errorsList.push("No servicing records found.");
    }

    setKpiValidation({
      isValidExcel,
      sheet1Exists,
      sheet2Exists,
      sheet1ColumnsValid,
      sheet2HeaderValid,
      errors: errorsList
    });

    const endTime = performance.now();
    const processingTimeMs = Math.round(endTime - startTime);

    setWorkbookStats({
      fileName: selectedFile?.name || (periodType === 'weekly' ? "Weekly_KPI_Workbook.xlsx" : "KPI_Workbook_Upload.xlsx"),
      numSheets: sheetNames.length,
      sheetNames,
      sheet1Rows: sheet1Data.length,
      sheet1Cols: sheet1Headers.length,
      sheet2Rows: sheet2Data.length,
      sheet2Cols: uniqueSheet2Headers.length,
      processingTimeMs
    });

    setImportState('reconciliation');
  };

  const parseKPIExcelFile = (data: any) => {
    parseKPIExcelFileShared(data, 'monthly');
  };

  const parseWeeklyKPIExcelFile = (data: any) => {
    parseKPIExcelFileShared(data, 'weekly');
  };

  // Native CSV parser
  const parseCSVFile = async (text: string) => {
    const lines = text.split(/\r?\n/);
    if (lines.length === 0) return;

    const headers = lines[0].split(',').map(h => h.trim().replace(/^["']|["']$/g, '').toLowerCase());
    const parsedRows: any[] = [];

    for (let i = 1; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;

      // Simple CSV quote-aware splitter
      const values: string[] = [];
      let current = '';
      let inQuotes = false;
      for (let j = 0; j < line.length; j++) {
        const char = line[j];
        if (char === '"') {
          inQuotes = !inQuotes;
        } else if (char === ',' && !inQuotes) {
          values.push(current.trim());
          current = '';
        } else {
          current += char;
        }
      }
      values.push(current.trim());

      const row: any = {};
      headers.forEach((header, index) => {
        row[header] = values[index]?.replace(/^["']|["']$/g, '') || '';
      });
      parsedRows.push(row);
    }

    if (parsedRows.length === 0) {
      alert("The uploaded CSV is empty or has invalid formatting.");
      setIsUploading(false);
      setSelectedFile(null);
      return;
    }

    // Only Daily MGT files are parsed as CSV here.
    const tillsList = getTillsList();
    const currentOwners = getMasterOwners();
    const currentPersonnel = (() => {
      const saved = localStorage.getItem('personnelList');
      return saved ? JSON.parse(saved) : [];
    })();
    let existingTransactions: any[] = [];
    try {
      existingTransactions = await getDailyServicingRows();
    } catch (e) {
      console.error("Failed loading existing transactions for MGT mapping:", e);
    }

    const txns = mapTransactions(parsedRows, tillsList, currentOwners, currentPersonnel, existingTransactions);

    setParsedMgtTransactions(txns);
    setImportState('reconciliation');
  };

  const handleDrag = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.type === "dragenter" || e.type === "dragover") {
      setDragActive(true);
    } else if (e.type === "dragleave") {
      setDragActive(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragActive(false);
    
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      processSelectedFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      processSelectedFile(e.target.files[0]);
    }
    // Cleared so picking the same file again (after a failed or cancelled upload) still works.
    e.target.value = '';
  };

  const processSelectedFile = (file: File) => {
    if (!reportType) {
      alert("Please select a report type first.");
      return;
    }
    
    setSelectedFile({ name: file.name, size: file.size });
    setIsUploading(true);
    setUploadProgress(0);

    if (reportType === 'mgt') {
      const isExcel = /\.(xlsx|xls|xlx)$/i.test(file.name);
      if (isExcel) {
        const reader = new FileReader();
        reader.onload = (e) => {
          const data = e.target?.result;
          let progress = 0;
          const interval = setInterval(() => {
            progress += 20;
            setUploadProgress(progress);
            if (progress >= 100) {
              clearInterval(interval);
              setIsUploading(false);
              try {
                const workbook = XLSX.read(data, { type: 'array' });
                const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
                const csvText = XLSX.utils.sheet_to_csv(firstSheet);
                parseCSVFile(csvText);
              } catch (err) {
                console.error("Failed to parse Excel file for MGT:", err);
                alert("Failed to parse spreadsheet file. Please ensure it is a valid CSV or Excel file.");
              }
            }
          }, 100);
        };
        reader.readAsArrayBuffer(file);
      } else {
        const reader = new FileReader();
        reader.onload = (e) => {
          const text = e.target?.result as string;
          let progress = 0;
          const interval = setInterval(() => {
            progress += 20;
            setUploadProgress(progress);
            if (progress >= 100) {
              clearInterval(interval);
              setIsUploading(false);
              parseCSVFile(text);
            }
          }, 100);
        };
        reader.readAsText(file);
      }
    } else if (reportType === 'kpi' || reportType === 'weekly_kpi') {
      const reader = new FileReader();
      reader.onload = (e) => {
        const data = e.target?.result;
        
        let progress = 0;
        const interval = setInterval(() => {
          progress += 20;
          setUploadProgress(progress);
          if (progress >= 100) {
            clearInterval(interval);
            setIsUploading(false);
            if (reportType === 'weekly_kpi') {
              parseWeeklyKPIExcelFile(data);
            } else {
              parseKPIExcelFile(data);
            }
          }
        }, 100);
      };
      reader.readAsArrayBuffer(file);
    } else if (reportType === 'base_wakala_list') {
      const reader = new FileReader();
      reader.onload = (e) => {
        const data = e.target?.result;
        let progress = 0;
        const interval = setInterval(() => {
          progress += 25;
          setUploadProgress(progress);
          if (progress >= 100) {
            clearInterval(interval);
            setIsUploading(false);
            parseBaseWakalaFile(data);
          }
        }, 80);
      };
      reader.readAsArrayBuffer(file);
    } else if (reportType === 'priority_wakala') {
      const reader = new FileReader();
      reader.onload = (e) => {
        const data = e.target?.result;
        let progress = 0;
        const interval = setInterval(() => {
          progress += 25;
          setUploadProgress(progress);
          if (progress >= 100) {
            clearInterval(interval);
            setIsUploading(false);
            parsePriorityWakalaFile(data);
          }
        }, 80);
      };
      reader.readAsArrayBuffer(file);
    } else if (reportType === 'iop_report') {
      setIopUpload(null);
      const reader = new FileReader();
      reader.onload = (e) => {
        setUploadProgress(100);
        setIsUploading(false);
        void parseIopReportFile(e.target?.result, file.name);
      };
      reader.readAsArrayBuffer(file);
    }
  };

  const triggerBrowse = () => {
    fileInputRef.current?.click();
  };

  // Toggle selection for a staging ID

  // Header Bulk Actions

  // Apply Changes and Save (Trigger db writes & Audit logs)

  const handleConfirmKpiSync = () => {
    setShowConfirmDialog(false);
    setImportState('importing');
    setActiveStep(0);
    setImportProgress(5);

    const isWeekly = reportType === 'weekly_kpi';

    const progressSteps = isWeekly ? [
      { title: "Verifying Ingested Weekly Excel Signatures", desc: "Verifying checksums and schema headers for Weekly KPI Summary & Servicing Data." },
      { title: "Parsing Sheet 1 Weekly KPI Performance", desc: "Extracting KPI metric parameters and performance goals exactly as declared." },
      { title: "Ingesting Sheet 2 Weekly Servicing Transaction Rows", desc: "Auto-detecting and mapping servicing records dynamically." },
      { title: "Writing Weekly KPI Records to IndexedDB Store", desc: "Updating weekly servicing ledger and history archive." },
      { title: "Updating Weekly Performance Trajectory", desc: "Re-linking weekly checkpoints to monthly targets." }
    ] : [
      { title: "Verifying Ingested Excel Signatures", desc: "Verifying checksums and schema headers for KPI Summary & Servicing Data." },
      { title: "Parsing Sheet 1 Monthly KPI Targets", desc: "Extracting KPI metric parameters and performance goals exactly as declared." },
      { title: "Ingesting Sheet 2 Servicing Transaction Rows", desc: "Auto-detecting and mapping servicing records dynamically." },
      { title: "Writing KPI Records to Core Dodoma Ledger", desc: "Updating master executive dashboard state and historical files." },
      { title: "Updating Global Enterprise Dashboard Metrics", desc: "Updating live performance targets, gauges, and historical KPIs." }
    ];

    let currentStep = 0;
    const interval = setInterval(() => {
      currentStep += 1;
      setActiveStep(currentStep);
      setImportProgress(Math.min(Math.round((currentStep / progressSteps.length) * 100), 100));
      
      if (currentStep >= progressSteps.length) {
        clearInterval(interval);

        // Map parsed KPIs to KPIMetric schema format
        const savedKpis: KPIMetric[] = parsedKpis.map((k, idx) => {
          let mappedStatus: 'ON TRACK' | 'ACHIEVED' | 'NEEDS ATTENTION' | 'CRITICAL' = 'ON TRACK';
          const statusStr = k.status.toUpperCase();
          if (statusStr.includes('ACHIEVED') || statusStr.includes('EXCEEDED') || statusStr.includes('MET') || statusStr === 'SUCCESS') {
            mappedStatus = 'ACHIEVED';
          } else if (statusStr.includes('ATTENTION') || statusStr.includes('WARN') || statusStr.includes('RISK') || statusStr.includes('BEHIND')) {
            mappedStatus = 'NEEDS ATTENTION';
          } else if (statusStr.includes('CRITICAL') || statusStr.includes('BELOW') || statusStr.includes('FAIL')) {
            mappedStatus = 'CRITICAL';
          } else {
            mappedStatus = 'ON TRACK';
          }

          return {
            id: `kpi-${isWeekly ? 'weekly' : 'monthly'}-${idx + 1}-${Date.now()}`,
            name: k.name,
            target: k.target,
            targetVal: k.targetVal,
            achieved: k.achieved,
            achievedVal: k.achievedVal,
            performance: k.performance,
            status: mappedStatus
          };
        });

        if (isWeekly) {
          // Postgres is the only store for weekly data. Replaces the week so
          // re-uploads stay idempotent.
          clearWeeklyServicingData(uploadWeek)
            .catch(() => undefined)
            .then(() => persistWeeklyServicing(uploadWeek, uploadMonth, parsedServicing))
            .then((res) => {
              invalidateClassificationCache();
              invalidateWeeklyStatsHistory();
              forgetRecordedWeeklyStatus(uploadWeek);
              window.dispatchEvent(new Event('servicing-rows-updated'));
              window.dispatchEvent(new Event('weekly-kpi-updated'));
              console.log(
                `Persisted ${res.saved} weekly servicing records for ${uploadWeek} (${res.cloud ? 'cloud + offline mirror' : 'offline mirror only'})`
              );
            })
            .catch(err => {
              console.error("Critical weekly write failure:", err);
              alert(`Weekly report write failure: ${err.message || err}`);
            });

          // Save history in localStorage (weeklyKpiHistory)
          try {
            const savedHistory = JSON.parse(localStorage.getItem('weeklyKpiHistory') || '[]');
            const duplicateIdx = savedHistory.findIndex((h: any) => h.reportingWeek === uploadWeek);
            const archivePayload: any = {
              reportingWeek: uploadWeek,
              reportingMonth: uploadMonth, // associated target month
              uploadDate: formatDateTime(new Date()),
              uploadedBy: lastUploadedBy,
              fileName: selectedFile?.name || "Weekly_KPI_Workbook.xlsx",
              status: "Success",
              processingTimeMs: workbookStats?.processingTimeMs || 120,
              recordsImported: parsedServicing.length,
              kpis: savedKpis // contains parsed weekly kpi achieved values
            };

            if (duplicateIdx !== -1) {
              savedHistory[duplicateIdx] = archivePayload;
            } else {
              savedHistory.unshift(archivePayload);
            }

            localStorage.setItem('weeklyKpiHistory', JSON.stringify(savedHistory));
          } catch (e: any) {
            console.error("Error archiving to weeklyKpiHistory:", e);
            alert(`Error updating weekly historical archive registry: ${e.message || e}`);
          }

          const newReport: AuditReport = {
            id: `REP-${Math.floor(90000 + Math.random() * 9000)}`,
            fileName: selectedFile?.name || "Weekly_KPI_Workbook.xlsx",
            type: "Weekly KPI",
            uploadedBy: lastUploadedBy,
            date: formatDateTime(new Date()),
            size: selectedFile?.size !== undefined ? `${(selectedFile.size / 1024).toFixed(1)} KB` : "Unknown",
            status: 'Success',
            reportingWeek: uploadWeek,
            reportingMonth: uploadMonth
          };
          onAddAuditReport(newReport);
        } else {
          // A servicing report without a KPI-targets sheet must not wipe the
          // existing KPI list (it would blank KPI Reports).
          if (savedKpis.length > 0) localStorage.setItem('dashboardKPIs', JSON.stringify(savedKpis));

          const activeMonth = uploadMonth;

          // Replace this month's per-wakala rows in Postgres — same shape as
          // the Weekly path.
          persistMonthlyServicing(activeMonth, parsedServicing)
            .then((res) => {
              invalidateClassificationCache();
              window.dispatchEvent(new Event('servicing-rows-updated'));
              window.dispatchEvent(new Event('weekly-kpi-updated'));
              console.log(
                `Persisted ${res.saved} servicing records for ${activeMonth} (cloud: ${res.cloud})`,
              );
              if (!res.cloud) {
                console.warn(`[monthly] ${activeMonth} kept offline only — cloud write failed`);
              }
            })
            .catch(err => {
              console.error("Critical monthly persistence failure:", err);
              alert(`FATAL DATABASE PERSISTENCE FAILURE: Failed to write servicing data rows for ${activeMonth}. No rows have been truncated, but database persistence failed. Error details: ${err.message || err}`);
            });

          // Archive this report in historical workbooks list (lightweight, referencing IndexedDB)
          try {
            const savedHistory = JSON.parse(localStorage.getItem('kpiWorkbookHistory') || '[]');
            const duplicateIdx = savedHistory.findIndex((h: any) => h.reportingMonth === activeMonth);
            const archivePayload: any = {
              reportingMonth: activeMonth,
              uploadDate: formatDateTime(new Date()),
              uploadedBy: lastUploadedBy,
              fileName: selectedFile?.name || "KPI_Workbook_Upload.xlsx",
              status: "Success",
              processingTimeMs: workbookStats?.processingTimeMs || 120,
              recordsImported: parsedServicing.length,
              kpis: parsedKpis
            };

            if (duplicateIdx !== -1) {
              savedHistory[duplicateIdx] = archivePayload;
            } else {
              savedHistory.unshift(archivePayload);
            }

            localStorage.setItem('kpiWorkbookHistory', JSON.stringify(savedHistory));
          } catch (e: any) {
            console.error("Error archiving to kpiWorkbookHistory:", e);
            alert(`Error updating historical archive registry: ${e.message || e}`);
          }

          const newReport: AuditReport = {
            id: `REP-${Math.floor(90000 + Math.random() * 9000)}`,
            fileName: selectedFile?.name || "KPI_Workbook_Upload.xlsx",
            type: "KPI Report",
            uploadedBy: lastUploadedBy,
            date: formatDateTime(new Date()),
            size: selectedFile?.size !== undefined ? `${(selectedFile.size / 1024).toFixed(1)} KB` : "Unknown",
            status: 'Success',
            reportingMonth: activeMonth
          };
          onAddAuditReport(newReport);
        }

        setSyncStats({
          processed: parsedServicing.length + parsedKpis.length,
          created: parsedKpis.length,
          updated: parsedServicing.length,
          skipped: 0
        });

        setImportState('completed');
        // 'servicing-rows-updated'/'weekly-kpi-updated' now dispatch only once
        // the Postgres write actually resolves (inside the persist .then()
        // above), instead of firing here before the async write is guaranteed
        // durable.
      }
    }, 1100);
  };

  const handleCancelSync = () => {
    setSelectedFile(null);
    setImportState('selection');
    setReportType(null);
  };

  // Filter staging rows based on tab/filter and search query

  // Calculate counts for badges

  // Filter Sheet 2 Servicing Data based on search query and column-level filter

  // Sort filtered rows

  // Paginate sorted rows

  return (
    <motion.div 
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      className="space-y-8 max-w-[1440px] mx-auto p-4 sm:p-6 lg:p-8 font-sans dark:text-brand-text"
    >
      {/* PAGE HEADER */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-6 pb-6 border-b border-brand-gray-border/80">
        <div>
          <div className="flex items-center gap-2 mb-2">
            <span className="bg-brand-primary-container text-brand-primary dark:text-white text-[10px] font-extrabold uppercase tracking-widest px-2.5 py-1 rounded-full">
              Sovereign Master Records Sync
            </span>
          </div>
          <h2 className="text-3xl font-black tracking-tight text-brand-text">Daily MGT Owner Synchronization</h2>
          <div className="flex items-center gap-4 mt-1.5">
            <p className="text-sm text-brand-text-variant max-w-2xl">
              Incorporate Daily MGT master files to auto-align registered Wakala Business Owners. Run validation, resolve changes, and authorize synchronization before database writing.
            </p>
          </div>
        </div>
        
        {/* Metadata Widgets */}
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 bg-brand-card p-4 rounded-2xl border border-brand-gray-border shadow-sm min-w-full lg:min-w-[480px]">
          <div className="flex items-center gap-2.5">
            <div className="h-9 w-9 rounded-xl bg-brand-primary-container/40 text-brand-primary flex items-center justify-center">
              <Calendar className="h-5 w-5" />
            </div>
            <div>
              <p className="text-[10px] font-bold text-brand-text-variant uppercase tracking-wider">Reporting Month</p>
              <p className="text-xs font-black text-brand-text">{currentReportingMonth}</p>
            </div>
          </div>
          
          <div className="flex items-center gap-2.5 border-t sm:border-t-0 sm:border-l border-brand-gray-border pt-2 sm:pt-0 sm:pl-3.5">
            <div className="h-9 w-9 rounded-xl bg-amber-50 text-brand-secondary flex items-center justify-center ring-4 ring-brand-accent/20">
              <Clock className="h-5 w-5" />
            </div>
            <div>
              <p className="text-[10px] font-bold text-brand-text-variant uppercase tracking-wider">Last Sync</p>
              <p className="text-xs font-black text-brand-text">{lastUploadDate}</p>
            </div>
          </div>

          <div className="flex items-center gap-2.5 border-t sm:border-t-0 sm:border-l border-brand-gray-border pt-2 sm:pt-0 sm:pl-3.5">
            <div className="h-9 w-9 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center">
              <User className="h-5 w-5" />
            </div>
            <div>
              <p className="text-[10px] font-bold text-brand-text-variant uppercase tracking-wider">Active User</p>
              <p className="text-xs font-black text-brand-text">{activeUserName}</p>
            </div>
          </div>
        </div>
      </div>

      <AnimatePresence mode="wait">
        {/* 1. SELECTION & UPLOAD STATE */}
        {importState === 'selection' && (
          <motion.div 
            key="upload-selection-view"
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            className="space-y-8"
          >
            {/* CHOOSE REPORT TYPE */}
            <div className="space-y-4 rounded-2xl border border-brand-gray-border bg-brand-card p-6 shadow-ambient">
              <div>
                <h3 className="text-lg font-extrabold text-brand-text">1. Choose Report Type</h3>
                <p className="text-xs text-brand-text-variant mt-0.5">Select a report or data sheet type from the dropdown below to proceed.</p>
              </div>

              <div className="max-w-xl space-y-4">
                <div>
                  <label htmlFor="report-type-select" className="block text-xs font-bold text-brand-text-variant uppercase tracking-wider mb-2">
                    Select Report Type
                  </label>
                  <select
                    id="report-type-select"
                    value={reportType || ''}
                    onChange={(e) => {
                      setReportType((e.target.value as any) || null);
                      setBaseWakalaSuccess(null);
                    }}
                    className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 px-4 py-3 text-sm font-bold shadow-xs focus:border-brand-primary focus:outline-none focus:ring-2 focus:ring-brand-primary/20 cursor-pointer transition-all"
                  >
                    <option value="" disabled className="bg-white text-slate-900 font-medium">-- Select a Report Type --</option>
                    {REPORT_TYPES.map((type) => (
                      <option key={type.id} value={type.id} className="bg-white text-slate-900 font-medium">
                        {type.title}
                      </option>
                    ))}
                  </select>
                </div>

                {selectedReportConfig && (
                  <motion.div
                    key={selectedReportConfig.id}
                    initial={{ opacity: 0, y: 5 }}
                    animate={{ opacity: 1, y: 0 }}
                    className="flex items-start gap-3.5 p-4 rounded-xl bg-brand-primary/5 border border-brand-primary/15 text-brand-text"
                  >
                    <div className="h-10 w-10 rounded-lg bg-brand-primary text-white flex items-center justify-center shrink-0 shadow-xs mt-0.5">
                      <selectedReportConfig.icon className="h-5 w-5" />
                    </div>
                    <div>
                      <h4 className="text-xs font-black text-brand-text uppercase tracking-wider">
                        {selectedReportConfig.title}
                      </h4>
                      <p className="text-xs text-brand-text-variant mt-1 leading-relaxed">
                        {selectedReportConfig.description}
                      </p>
                      <button
                        type="button"
                        onClick={downloadReportTemplate}
                        className="inline-flex items-center gap-1.5 mt-3 rounded-lg border border-brand-primary/30 bg-white px-3.5 py-2 text-[11px] font-bold text-brand-primary hover:bg-brand-primary/10 transition-colors cursor-pointer"
                      >
                        <Download className="h-3.5 w-3.5" />
                        Download {selectedReportConfig.title} Template
                      </button>
                    </div>
                  </motion.div>
                )}
              </div>
            </div>

            {reportType === 'till_sync' ? (
              <motion.div
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                className="mt-6"
              >
                <OwnerSyncDashboard 
                  onCancel={() => setReportType(null)} 
                  onAddAuditReport={onAddAuditReport} 
                  onSyncComplete={() => setReportType(null)} 
                />
              </motion.div>
            ) : (
              <>
                {/* FILE UPLOAD DRAG ZONE */}
                <div className="space-y-4">
                  <div>
                    <h3 className="text-lg font-extrabold text-brand-text">2. File Upload Area</h3>
                    <p className="text-xs text-brand-text-variant mt-0.5">
                      {reportType === 'kpi' 
                        ? 'Drag-and-drop or select an aggregate enterprise KPI Target workbook (.xlsx) to parse.' 
                        : reportType === 'weekly_kpi'
                          ? 'Drag-and-drop or select a Weekly KPI checkpoint workbook (.xlsx) to parse.'
                          : reportType === 'iop_report'
                            ? 'Drag-and-drop or select the month-end IOP report workbook (.xlsx).'
                            : 'Drag-and-drop or select an operational MGT CSV file to parse.'}
                    </p>
                  </div>

                  {/* Reporting Period Selections */}
                  {(reportType === 'kpi' || reportType === 'weekly_kpi' || reportType === 'iop_report') && (
                    <div className="bg-brand-card border border-brand-gray-border rounded-2xl p-5 grid grid-cols-1 md:grid-cols-2 gap-5 mb-4 shadow-xs">
                      <div>
                        <label className="block text-xs font-bold text-brand-text-variant uppercase tracking-wider mb-2">
                          Reporting Month Target Association
                        </label>
                        <select
                          value={uploadMonth}
                          onChange={(e) => setUploadMonth(e.target.value)}
                          className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 px-4 py-2.5 text-xs font-bold focus:border-brand-primary focus:outline-none"
                        >
                          {uploadMonthOptions.map(month => (
                            <option key={month} value={month} className="bg-white text-slate-900">{month}</option>
                          ))}
                        </select>
                        <p className="text-[10px] text-brand-text-variant mt-1.5 leading-relaxed">
                          {reportType === 'iop_report'
                            ? 'The month this IOP report closes. Uploading again for the same month replaces it.'
                            : 'This associates the KPI upload with the monthly target framework of the selected month.'}
                        </p>
                      </div>

                      {reportType === 'weekly_kpi' && (
                        <div>
                          <label className="block text-xs font-bold text-brand-text-variant uppercase tracking-wider mb-2">
                            Reporting Week Checkpoint
                          </label>
                          <select
                            value={uploadWeek}
                            onChange={(e) => setUploadWeek(e.target.value)}
                            className="w-full rounded-xl border border-slate-300 bg-white text-slate-900 px-4 py-2.5 text-xs font-bold focus:border-brand-primary focus:outline-none"
                          >
                            {uploadWeekOptions.map(week => (
                              <option key={week} value={week} className="bg-white text-slate-900">{week}</option>
                            ))}
                          </select>
                          <p className="text-[10px] text-brand-text-variant mt-1.5 leading-relaxed">
                            Specify the exact weekly reporting checkpoint for incremental performance analysis.
                          </p>
                        </div>
                      )}
                    </div>
                  )}
       
                  <div 
                    onDragEnter={handleDrag}
                    onDragOver={handleDrag}
                    onDragLeave={handleDrag}
                    onDrop={handleDrop}
                    className={`relative rounded-2xl border-2 border-dashed p-10 flex flex-col items-center justify-center text-center transition-all ${
                      !reportType 
                        ? 'border-brand-gray-border bg-slate-50 opacity-60 cursor-not-allowed' 
                        : dragActive 
                          ? 'border-brand-primary bg-brand-primary/5 scale-[0.99]' 
                          : 'border-brand-gray-border bg-brand-card hover:border-brand-primary hover:bg-brand-primary/5 cursor-pointer'
                    }`}
                    onClick={reportType ? triggerBrowse : undefined}
                  >
                    <input 
                      type="file" 
                      ref={fileInputRef} 
                      onChange={handleFileInput} 
                      accept=".csv, .xlsx, .xls, .xlx" 
                      className="hidden" 
                      disabled={!reportType}
                    />
       
                    <div className={`flex h-14 w-14 items-center justify-center rounded-full mb-4 ${
                      reportType ? 'bg-brand-primary-container/50 text-brand-primary' : 'bg-slate-200 text-slate-400'
                    }`}>
                      <UploadCloud className="h-7 w-7" />
                    </div>
       
                    {!reportType ? (
                      <>
                        <h4 className="text-sm font-bold text-slate-400 font-sans">Please Select Report Type First</h4>
                        <p className="text-xs text-slate-400 mt-1 font-sans">Select a report type from the dropdown above to unlock local file parsing.</p>
                      </>
                    ) : (
                      <>
                        <h4 className="text-base font-black text-brand-text font-sans">
                          {reportType === 'mgt'
                            ? 'Drag and drop your Daily MGT report file here'
                            : reportType === 'weekly_kpi'
                              ? 'Drag and drop your Weekly KPI Checkpoint report file here'
                              : reportType === 'base_wakala_list'
                                ? 'Drag and drop your Base Wakala List file here'
                                : reportType === 'priority_wakala'
                                  ? 'Drag and drop your Priority Wakala List file here'
                                  : reportType === 'iop_report'
                                    ? 'Drag and drop your month-end IOP report file here'
                                    : 'Drag and drop your Monthly KPI report file here'}
                        </h4>
                        <p className="text-xs text-brand-text-variant mt-1.5 font-sans">
                          Supported formats: .CSV, .XLSX, .XLS, .XLX (Maximum file size: 50 MB)
                        </p>
                        <div className="flex gap-2.5 mt-4">
                          <button 
                            type="button"
                            className="rounded-xl bg-brand-primary hover:bg-brand-primary-light text-white px-5 py-2.5 text-xs font-bold shadow-ambient transition-all"
                          >
                            Browse System Files
                          </button>
                        </div>
                      </>
                    )}
                  </div>

                  {reportType === 'iop_report' && iopUpload && (
                    <div
                      role="status"
                      className={`rounded-2xl border p-4 text-xs space-y-2 ${
                        iopUpload.step === 'error' ? 'border-rose-300 bg-rose-50 text-rose-900'
                          : iopUpload.step === 'done' ? 'border-emerald-300 bg-emerald-50 text-emerald-900'
                          : 'border-amber-300 bg-amber-50 text-amber-900'
                      }`}
                    >
                      <p className="font-bold break-all">{iopUpload.fileName}</p>
                      {iopUpload.step === 'saving' && (
                        <p className="flex items-center gap-2">
                          <span className="inline-block h-3.5 w-3.5 animate-spin rounded-full border-2 border-amber-600 border-t-transparent" />
                          Saving {iopUpload.rowCount.toLocaleString()} rows for {formatPeriodDisplay(iopUpload.month)}… keep this page open.
                        </p>
                      )}
                      {iopUpload.step === 'chooseMonth' && (
                        <>
                          <p>
                            This file's MAX_DATE is <b>{formatPeriodDisplay(iopUpload.fileMonth)}</b>, but the month picked above is{' '}
                            <b>{formatPeriodDisplay(iopUpload.pickedMonth)}</b>. Which month is this report for?
                          </p>
                          <div className="flex flex-wrap gap-2">
                            <button type="button" onClick={() => void saveIopReport(iopUpload.fileName, iopUpload.rows, iopUpload.fileMonth)} className="rounded-lg bg-brand-primary px-3 py-2 font-bold text-white cursor-pointer">
                              Save for {formatPeriodDisplay(iopUpload.fileMonth)}
                            </button>
                            <button type="button" onClick={() => void saveIopReport(iopUpload.fileName, iopUpload.rows, iopUpload.pickedMonth)} className="rounded-lg border border-amber-400 bg-white px-3 py-2 font-bold text-amber-900 cursor-pointer">
                              Save for {formatPeriodDisplay(iopUpload.pickedMonth)}
                            </button>
                            <button type="button" onClick={() => setIopUpload(null)} className="rounded-lg px-3 py-2 font-bold text-amber-800 cursor-pointer">Cancel</button>
                          </div>
                        </>
                      )}
                      {iopUpload.step === 'done' && (
                        <>
                          <p>Saved for <b>{formatPeriodDisplay(iopUpload.month)}</b>.</p>
                          <p>REWARD: {iopUpload.rewardRows.toLocaleString()} rows · TZS {Math.round(iopUpload.reward).toLocaleString()}</p>
                          <p>CLAWBACK: {iopUpload.clawbackRows.toLocaleString()} rows · TZS {Math.round(iopUpload.clawback).toLocaleString()}</p>
                          <p>
                            {(() => {
                              const iop = calculateIopReportSettlement(iopUpload.reward, iopUpload.clawback);
                              return `IOP ${iop >= 0 ? 'gain' : 'penalty'}: TZS ${Math.abs(iop).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ((Reward − Clawback) × ${getActivityRules().iopReportRate}%)`;
                            })()}
                          </p>
                          {iopUpload.bases ? (
                            <p>
                              MF IOP wakala bases: {iopUpload.bases.added.toLocaleString()} wakala added to {iopUpload.bases.owners} MF
                              {iopUpload.bases.kept ? `, ${iopUpload.bases.kept.toLocaleString()} already in a base (kept there)` : ''}.
                            </p>
                          ) : (
                            <p>The MF IOP wakala bases were not updated; use "Add reward wakala to MF IOP bases" on the dashboard.</p>
                          )}
                        </>
                      )}
                      {iopUpload.step === 'error' && (
                        <>
                          <p>The IOP report was not saved. {iopUpload.message}</p>
                          {iopUpload.retry && (
                            <button type="button" onClick={() => void saveIopReport(iopUpload.fileName, iopUpload.retry!.rows, iopUpload.retry!.month)} className="rounded-lg bg-rose-600 px-3 py-2 font-bold text-white cursor-pointer">
                              Try again
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  )}

                  {/* Uploading progress indicator */}
                  {isUploading && selectedFile && (
                    <div className="bg-brand-card p-5 rounded-2xl border border-brand-gray-border shadow-sm">
                      <div className="flex items-center gap-3 mb-3">
                        <div className="h-10 w-10 rounded-xl bg-brand-primary-container/40 text-brand-primary flex items-center justify-center shrink-0">
                          <RotateCw className="h-5 w-5 animate-spin" />
                        </div>
                        <div>
                          <p className="text-xs font-black text-brand-text truncate max-w-sm">{selectedFile.name}</p>
                          <p className="text-[10px] text-brand-text-variant font-mono mt-0.5">Uploading and parsing file text...</p>
                        </div>
                      </div>
                      <div className="space-y-1.5">
                        <div className="h-2 w-full bg-slate-100 rounded-full overflow-hidden">
                          <div 
                            className="h-full bg-brand-primary rounded-full transition-all duration-300"
                            style={{ width: `${uploadProgress}%` }}
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  {/* BASE WAKALA LIST STAGING PREVIEW CARD */}
                  {stagedBaseWakalas && (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="bg-brand-card p-6 rounded-2xl border border-brand-primary/30 shadow-md space-y-4"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-brand-gray-border pb-4">
                        <div className="flex items-center gap-3">
                          <div className="h-10 w-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center shrink-0">
                            <MapPin className="h-5 w-5" />
                          </div>
                          <div>
                            <h3 className="text-base font-black text-brand-text">Base Wakala List Staging Preview</h3>
                            <p className="text-xs text-brand-text-variant">
                              Verify parsed Base Wakala records and owner reconciliation status before committing to master index.
                            </p>
                          </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="text-xs font-bold text-slate-600 bg-slate-100 px-2.5 py-1 rounded-full border border-slate-200">
                            Total: {stagedBaseWakalas.length}
                          </span>
                          <span className="text-xs font-bold text-emerald-700 bg-emerald-50 px-2.5 py-1 rounded-full border border-emerald-200">
                            New: {stagedBaseWakalas.filter(b => !b.isUpdate).length}
                          </span>
                          <span className="text-xs font-bold text-blue-700 bg-blue-50 px-2.5 py-1 rounded-full border border-blue-200">
                            Updates: {stagedBaseWakalas.filter(b => b.isUpdate).length}
                          </span>
                          <span className="text-xs font-bold text-teal-700 bg-teal-50 px-2.5 py-1 rounded-full border border-teal-200">
                            Matched Owners: {stagedBaseWakalas.filter(b => b.ownerStatus === 'Matched').length}
                          </span>
                          {stagedBaseWakalas.filter(b => b.ownerStatus === 'Unmatched').length > 0 && (
                            <button
                              type="button"
                              onClick={() => setShowUnresolvedReview(true)}
                              className="text-xs font-bold text-amber-700 bg-amber-50 hover:bg-amber-100 px-2.5 py-1 rounded-full border border-amber-200 cursor-pointer"
                            >
                              Unmatched Owners: {stagedBaseWakalas.filter(b => b.ownerStatus === 'Unmatched').length} — Resolve
                            </button>
                          )}
                          <span className="text-xs font-bold text-slate-600 bg-slate-100 px-2.5 py-1 rounded-full border border-slate-200">
                            Unassigned (#N/A): {stagedBaseWakalas.filter(b => b.ownerStatus === 'Unassigned').length}
                          </span>
                        </div>
                      </div>

                      {/* Table preview */}
                      <div className="max-h-72 overflow-y-auto rounded-xl border border-slate-200">
                        <table className="w-full text-left text-xs font-sans">
                          <thead className="bg-slate-50 text-slate-700 font-extrabold sticky top-0 border-b border-slate-200">
                            <tr>
                              <th className="px-4 py-2.5">MSISDN</th>
                              <th className="px-4 py-2.5">Code / Name</th>
                              <th className="px-4 py-2.5">Site / District</th>
                              <th className="px-4 py-2.5">Assigned Owner</th>
                              <th className="px-4 py-2.5">Owner Status</th>
                              <th className="px-4 py-2.5">Ingestion Status</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 bg-white">
                            {stagedBaseWakalas.map((item, idx) => (
                              <tr key={idx} className="hover:bg-slate-50">
                                <td className="px-4 py-2 font-mono font-bold text-brand-text">{item.record.msisdn}</td>
                                <td className="px-4 py-2">
                                  <div className="font-bold text-slate-800">{item.record.fullName || '—'}</div>
                                  {item.record.code && <div className="text-[10px] text-slate-400 font-mono">Code: {item.record.code}</div>}
                                </td>
                                <td className="px-4 py-2 text-slate-600">
                                  <div>{item.record.district || item.record.siteWard || '—'}</div>
                                  {item.record.siteId && <div className="text-[10px] text-slate-400 font-mono">Site: {item.record.siteId}</div>}
                                </td>
                                <td className="px-4 py-2 font-semibold">
                                  {item.record.ownerName ? (
                                    <span className="text-slate-800">{item.record.ownerName}</span>
                                  ) : (
                                    <span className="text-slate-400 italic font-mono text-[11px]">Unassigned (#N/A)</span>
                                  )}
                                </td>
                                <td className="px-4 py-2">
                                  {item.ownerStatus === 'Matched' ? (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                                      <Check className="h-3 w-3" /> Matched
                                    </span>
                                  ) : item.ownerStatus === 'Unmatched' ? (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200">
                                      <AlertTriangle className="h-3 w-3" /> Unmatched
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-slate-600 bg-slate-100 px-2 py-0.5 rounded-full border border-slate-200">
                                      Unassigned
                                    </span>
                                  )}
                                </td>
                                <td className="px-4 py-2">
                                  {item.isUpdate ? (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-blue-700 bg-blue-50 px-2 py-0.5 rounded-full border border-blue-200">
                                      Existing Update
                                    </span>
                                  ) : (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-emerald-700 bg-emerald-50 px-2 py-0.5 rounded-full border border-emerald-200">
                                      New Registration
                                    </span>
                                  )}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      {baseWakalasNotInFile > 0 && (
                        <label className="flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={replaceBaseWakalaIndex}
                            onChange={(e) => setReplaceBaseWakalaIndex(e.target.checked)}
                            className="mt-0.5 h-4 w-4 accent-amber-600"
                          />
                          <span className="leading-relaxed">
                            <strong>Replace the whole Base Wakala Index with this file.</strong> {baseWakalasNotInFile} wakala currently in the index are not in this file and will be removed. Leave unticked to only add and update wakala from this file.
                          </span>
                        </label>
                      )}

                      <div className="flex justify-end gap-3 pt-2">
                        <button
                          type="button"
                          onClick={() => { setStagedBaseWakalas(null); setReplaceBaseWakalaIndex(false); setSelectedFile(null); }}
                          className="rounded-xl border border-slate-300 bg-white hover:bg-slate-50 px-4 py-2.5 text-xs font-bold text-slate-700 transition-all cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleConfirmBaseWakalaCommit}
                          className="inline-flex items-center gap-2 rounded-xl bg-brand-primary hover:bg-brand-primary-light text-white px-5 py-2.5 text-xs font-bold shadow-md transition-all cursor-pointer"
                        >
                          <CheckCircle className="h-4 w-4" />
                          Confirm & Commit to Base Wakala Index
                        </button>
                      </div>
                    </motion.div>
                  )}

                  {/* BASE WAKALA INDEX TRANSIENT UPLOAD CONFIRMATION BANNER */}
                  {reportType === 'base_wakala_list' && baseWakalaSuccess && (
                    <motion.div
                      initial={{ opacity: 0, y: -10 }}
                      animate={{ opacity: 1, y: 0 }}
                      exit={{ opacity: 0, y: -10 }}
                      className="bg-emerald-50/90 border border-emerald-200 rounded-2xl p-5 shadow-xs flex items-center justify-between gap-4"
                    >
                      <div className="flex items-center gap-3.5">
                        <div className="h-10 w-10 rounded-xl bg-emerald-500 text-white flex items-center justify-center shrink-0 shadow-xs">
                          <CheckCircle className="h-5 w-5" />
                        </div>
                        <div>
                          <h4 className="text-sm font-bold text-emerald-950">
                            Base Wakala Index Report Uploaded
                          </h4>
                          <p className="text-xs text-emerald-700 mt-0.5">
                            Successfully committed {baseWakalaSuccess.count} records to the master index ({baseWakalaSuccess.timestamp}).
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => setBaseWakalaSuccess(null)}
                        className="p-1.5 text-emerald-700 hover:text-emerald-900 hover:bg-emerald-100/60 rounded-lg transition-colors cursor-pointer"
                        title="Dismiss notification"
                      >
                        <X className="h-4 w-4" />
                      </button>
                    </motion.div>
                  )}

                  {/* PRIORITY WAKALA LIST STAGING PREVIEW CARD */}
                  {stagedPriorityWakalas && (
                    <motion.div
                      initial={{ opacity: 0, y: 10 }}
                      animate={{ opacity: 1, y: 0 }}
                      className="bg-brand-card p-6 rounded-2xl border border-brand-primary/30 shadow-md space-y-4"
                    >
                      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-brand-gray-border pb-4">
                        <div className="flex items-center gap-3">
                          <div className="h-10 w-10 rounded-xl bg-amber-50 text-amber-600 flex items-center justify-center shrink-0">
                            <Flag className="h-5 w-5" />
                          </div>
                          <div>
                            <h3 className="text-base font-black text-brand-text">Priority Wakala List Staging Preview</h3>
                            <p className="text-xs text-brand-text-variant">
                              Verify parsed Priority Wakala records before committing to month-scoped storage.
                            </p>
                          </div>
                        </div>
                        <div className="flex items-center gap-3">
                          <div className="flex items-center gap-2">
                            <label className="text-xs font-bold text-brand-text-variant">Target Period:</label>
                            <input
                              type="month"
                              value={priorityWakalaPeriod}
                              onChange={(e) => setPriorityWakalaPeriod(e.target.value)}
                              className="text-xs font-mono font-bold rounded-xl border border-slate-300 bg-white px-3 py-1.5 focus:outline-none focus:border-brand-primary"
                            />
                          </div>
                          <span className="text-xs font-bold text-amber-700 bg-amber-50 px-3 py-1 rounded-full border border-amber-200">
                            Total Entries: {stagedPriorityWakalas.length}
                          </span>
                        </div>
                      </div>

                      <p className="text-xs text-brand-text-variant leading-relaxed">
                        This commit will <strong className="text-brand-text">REPLACE</strong> the existing Priority Wakala list for <strong className="text-brand-text font-mono">{priorityWakalaPeriod}</strong>
                        {priorityWakalas.filter(p => p.period === priorityWakalaPeriod).length > 0
                          ? ` (currently contains ${priorityWakalas.filter(p => p.period === priorityWakalaPeriod).length} entries)`
                          : ' (no existing records for this month)'}. Other historical periods will remain untouched.
                      </p>

                      {/* Table preview */}
                      <div className="max-h-60 overflow-y-auto rounded-xl border border-slate-200">
                        <table className="w-full text-left text-xs font-sans">
                          <thead className="bg-slate-50 text-slate-700 font-extrabold sticky top-0 border-b border-slate-200">
                            <tr>
                              <th className="px-4 py-2.5">Index</th>
                              <th className="px-4 py-2.5">Wakala Code</th>
                              <th className="px-4 py-2.5">Wakala MSISDN</th>
                              <th className="px-4 py-2.5">Resolved Owner</th>
                              <th className="px-4 py-2.5">Scope Period</th>
                              <th className="px-4 py-2.5">Import Date</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100 bg-white">
                            {stagedPriorityWakalas.map((p, idx) => (
                              <tr key={idx} className="hover:bg-slate-50">
                                <td className="px-4 py-2 font-mono text-slate-400">{idx + 1}</td>
                                <td className="px-4 py-2 font-mono text-slate-700 font-bold">{p.wakalaCode || '—'}</td>
                                <td className="px-4 py-2 font-mono font-bold text-brand-text">{p.msisdn}</td>
                                <td className="px-4 py-2 font-medium text-slate-800">
                                  {p.ownerId ? (
                                    <span>{p.ownerName} <span className="text-slate-400 font-mono text-[10px]">({p.ownerId})</span></span>
                                  ) : p.ownerName ? (
                                    <span className="inline-flex items-center gap-1 text-[10px] font-extrabold text-amber-700 bg-amber-50 px-2 py-0.5 rounded-full border border-amber-200" title="This owner name could not be matched to a registered Owner — this row will save but won't appear on any owner's profile or the Targets page.">
                                      {p.ownerName} — Unmatched
                                    </span>
                                  ) : '—'}
                                </td>
                                <td className="px-4 py-2 font-mono text-slate-600">{priorityWakalaPeriod}</td>
                                <td className="px-4 py-2 text-slate-500 font-mono text-[11px]">{p.importedAt}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>

                      <div className="flex justify-end gap-3 pt-2">
                        <button
                          type="button"
                          onClick={() => { setStagedPriorityWakalas(null); setSelectedFile(null); }}
                          className="rounded-xl border border-slate-300 bg-white hover:bg-slate-50 px-4 py-2.5 text-xs font-bold text-slate-700 transition-all cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          onClick={handleConfirmPriorityWakalaCommit}
                          className="inline-flex items-center gap-2 rounded-xl bg-brand-primary hover:bg-brand-primary-light text-white px-5 py-2.5 text-xs font-bold shadow-md transition-all cursor-pointer"
                        >
                          <CheckCircle className="h-4 w-4" />
                          Confirm & Replace {priorityWakalaPeriod} List
                        </button>
                      </div>
                    </motion.div>
                  )}

                  {/* REGISTERED PRIORITY WAKALA LIST MANAGEMENT SECTION */}
                  {(reportType === 'priority_wakala' || priorityWakalas.length > 0) && (
                    <div className="bg-brand-card p-6 rounded-2xl border border-brand-gray-border shadow-xs">
                      <div className="flex items-center gap-3">
                        <Flag className="h-5 w-5 text-amber-600" />
                        <div>
                          <h3 className="text-sm font-black text-brand-text">Priority Wakala Registry Status</h3>
                          {priorityWakalaLastUpdated ? (
                            <p className="text-xs text-brand-text-variant flex items-center gap-1.5 mt-0.5">
                              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                              <span>Priority Wakala List last updated: <strong className="text-brand-text">{priorityWakalaLastUpdated}</strong> ({priorityWakalas.length} total entries across all periods)</span>
                            </p>
                          ) : (
                            <p className="text-xs text-brand-text-variant mt-0.5">
                              No Priority Wakala records uploaded yet. Select "Priority Wakala List" above to parse and register monthly priority lists.
                            </p>
                          )}
                        </div>
                      </div>
                    </div>
                  )}

                </div>
              </>
            )}
          </motion.div>
        )}

        {/* 2. RECONCILIATION PREVIEW SCREEN (THE GOLD STANDARD OF SPRINT 2) */}
        {importState === 'reconciliation' && (
          <motion.div
            key="reconciliation-preview-view"
            initial={{ opacity: 0, scale: 0.99 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.99 }}
            className="space-y-6"
          >
            {/* Header section with back option */}
            <div className="flex items-center justify-between">
              <button 
                onClick={handleCancelSync}
                className="inline-flex items-center gap-1 text-xs font-extrabold text-brand-text-variant hover:text-brand-primary transition-colors cursor-pointer"
              >
                <ArrowLeft className="h-4 w-4" />
                Change Ingested File
              </button>
              
              <div className="text-xs text-brand-text-variant font-medium">
                Active Source: <strong className="text-brand-text font-mono font-bold">{selectedFile?.name}</strong> ({(selectedFile ? selectedFile.size / 1024 : 0).toFixed(1)} KB)
              </div>
            </div>

            {reportType === 'mgt' ? (
              <DailyMgtMappingEngine 
                transactions={parsedMgtTransactions} 
                onCancel={handleCancelSync} 
                onImportCompleted={(importStats, newReport) => {
                  setSyncStats(importStats);
                  onAddAuditReport(newReport);
                  setImportState('completed');
                }}
              />
            ) : (
              <div className="space-y-6 relative">
                {isKpiLoading && (
                  <div className="absolute inset-0 bg-white/75 backdrop-blur-sm flex flex-col items-center justify-center z-50 rounded-2xl min-h-[400px]">
                    <div className="flex flex-col items-center gap-4">
                      <RefreshCw className="h-10 w-10 text-brand-primary animate-spin" />
                      <p className="text-sm font-extrabold text-brand-text">Loading Historical Servicing Rows from IndexedDB...</p>
                    </div>
                  </div>
                )}
                {/* 1. EXECUTIVE ANALYSIS CONTROLS PANEL */}
                <div className="bg-brand-card rounded-2xl border border-brand-gray-border p-4 shadow-sm flex flex-col md:flex-row items-center justify-between gap-4">
                  <div className="flex items-center gap-3">
                    <span className="p-3 bg-brand-primary-container/10 text-brand-primary rounded-xl">
                      <Layers className="h-5 w-5" />
                    </span>
                    <div>
                      <h4 className="font-extrabold text-brand-text text-base leading-snug">Executive KPI Analysis Engine</h4>
                      <p className="text-xs text-brand-text-variant font-medium">Evaluate ingested metrics and compare performance trends.</p>
                    </div>
                  </div>

                  {/* Mode Selector Buttons */}
                  <div className="flex bg-slate-100 rounded-xl p-1 gap-1 w-full md:w-auto self-stretch md:self-auto">
                    <button
                      onClick={() => setViewMode('active_analysis')}
                      className={`flex-1 md:flex-none px-4 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        viewMode === 'active_analysis'
                          ? 'bg-white text-brand-primary shadow-sm'
                          : 'text-brand-text-variant hover:text-brand-text'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      Active Analysis
                    </button>
                    <button
                      onClick={() => setViewMode('history_archive')}
                      className={`flex-1 md:flex-none px-4 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        viewMode === 'history_archive'
                          ? 'bg-white text-brand-primary shadow-sm'
                          : 'text-brand-text-variant hover:text-brand-text'
                      }`}
                    >
                      <History className="h-3.5 w-3.5" />
                      History Archive
                    </button>
                    <button
                      onClick={() => setViewMode('comparison_center')}
                      className={`flex-1 md:flex-none px-4 py-2 rounded-lg text-xs font-bold transition-all cursor-pointer flex items-center justify-center gap-1.5 ${
                        viewMode === 'comparison_center'
                          ? 'bg-white text-brand-primary shadow-sm'
                          : 'text-brand-text-variant hover:text-brand-text'
                      }`}
                    >
                      <Diff className="h-3.5 w-3.5" />
                      Comparison Studio
                    </button>
                  </div>
                </div>

                {/* 2. MODE ROUTING RENDER BLOCK */}
                {viewMode === 'active_analysis' && (
                  <div className="space-y-6">

                {/* TABS SELECTOR */}
                <div className="flex flex-wrap gap-2 border-b border-brand-gray-border">
                  <button
                    onClick={() => setActiveKpiTab('executive')}
                    className={`pb-3 px-4 font-sans text-xs font-black uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
                      activeKpiTab === 'executive'
                        ? 'border-brand-primary text-brand-primary'
                        : 'border-transparent text-brand-text-variant hover:text-brand-text'
                    }`}
                  >
                    <Target className="h-4 w-4" />
                    Executive KPI Summary ({parsedKpis.length})
                  </button>
                  <button
                    onClick={() => setActiveKpiTab('servicing')}
                    className={`pb-3 px-4 font-sans text-xs font-black uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
                      activeKpiTab === 'servicing'
                        ? 'border-brand-primary text-brand-primary'
                        : 'border-transparent text-brand-text-variant hover:text-brand-text'
                    }`}
                  >
                    <FileSpreadsheet className="h-4 w-4" />
                    Servicing Data ({parsedServicing.length})
                  </button>
                  <button
                    onClick={() => setActiveKpiTab('insights')}
                    className={`pb-3 px-4 font-sans text-xs font-black uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
                      activeKpiTab === 'insights'
                        ? 'border-brand-primary text-brand-primary'
                        : 'border-transparent text-brand-text-variant hover:text-brand-text'
                    }`}
                  >
                    <Sparkles className="h-4 w-4" />
                    Business Insights
                  </button>
                  <button
                    onClick={() => setActiveKpiTab('charts')}
                    className={`pb-3 px-4 font-sans text-xs font-black uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
                      activeKpiTab === 'charts'
                        ? 'border-brand-primary text-brand-primary'
                        : 'border-transparent text-brand-text-variant hover:text-brand-text'
                    }`}
                  >
                    <BarChart3 className="h-4 w-4" />
                    Interactive Charts
                  </button>
                  <button
                    onClick={() => setActiveKpiTab('validation')}
                    className={`pb-3 px-4 font-sans text-xs font-black uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
                      activeKpiTab === 'validation'
                        ? 'border-brand-primary text-brand-primary'
                        : 'border-transparent text-brand-text-variant hover:text-brand-text'
                    }`}
                  >
                    <AlertTriangle className={`h-4 w-4 ${kpiValidation.errors.length > 0 ? 'text-rose-500' : 'text-emerald-500'}`} />
                    Validation Results ({kpiValidation.errors.length})
                  </button>
                  <button
                    onClick={() => setActiveKpiTab('import_summary')}
                    className={`pb-3 px-4 font-sans text-xs font-black uppercase tracking-wider border-b-2 transition-all cursor-pointer flex items-center gap-2 ${
                      activeKpiTab === 'import_summary'
                        ? 'border-brand-primary text-brand-primary'
                        : 'border-transparent text-brand-text-variant hover:text-brand-text'
                    }`}
                  >
                    <Info className="h-4 w-4" />
                    Import Summary
                  </button>
                </div>

                {/* TAB CONTENT: EXECUTIVE KPI SUMMARY */}
                {activeKpiTab === 'executive' && (
                  <KPIExecutiveSummary parsedKpis={parsedKpis} />
                )}

                {/* TAB CONTENT: BUSINESS INSIGHTS */}
                {activeKpiTab === 'insights' && (
                  <KPIBusinessInsights parsedKpis={parsedKpis} />
                )}

                {/* TAB CONTENT: INTERACTIVE CHARTS */}
                {activeKpiTab === 'charts' && (
                  <KPIInteractiveCharts 
                    parsedKpis={parsedKpis} 
                    parsedServicing={parsedServicing} 
                  />
                )}

                {/* TAB CONTENT: SERVICING DATA PREVIEW */}
                {activeKpiTab === 'servicing' && (
                  <KPIServicingDashboard 
                    parsedServicing={parsedServicing} 
                    servicingColumns={servicingColumns} 
                  />
                )}

                {/* TAB CONTENT: VALIDATION RESULTS */}
                {activeKpiTab === 'validation' && (
                  <div className="space-y-6">
                    <div className="bg-brand-card rounded-2xl border border-brand-gray-border p-6 shadow-sm space-y-6">
                      <div className="flex items-center justify-between pb-3 border-b border-brand-gray-border">
                        <h4 className="font-extrabold text-brand-text text-base">Ingestion Validation Ledger Checks</h4>
                        {kpiValidation.errors.length > 0 ? (
                          <span className="bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-extrabold uppercase px-3 py-1 rounded-full flex items-center gap-1">
                            <AlertCircle className="h-3.5 w-3.5" />
                            {kpiValidation.errors.length} Failures Found
                          </span>
                        ) : (
                          <span className="bg-emerald-50 border border-emerald-200 text-emerald-700 text-[10px] font-extrabold uppercase px-3 py-1 rounded-full flex items-center gap-1">
                            <Check className="h-3.5 w-3.5" />
                            All Verification Checks Passed
                          </span>
                        )}
                      </div>

                      {/* CHECKLIST ITEMS */}
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                        {/* 1. Workbook Validity */}
                        <div className="flex items-center justify-between p-3.5 rounded-xl border border-brand-gray-border bg-slate-50/50">
                          <div className="flex items-center gap-3">
                            {kpiValidation.isValidExcel ? (
                              <div className="h-8 w-8 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                                <Check className="h-4.5 w-4.5" />
                              </div>
                            ) : (
                              <div className="h-8 w-8 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                                <X className="h-4.5 w-4.5" />
                              </div>
                            )}
                            <div>
                              <p className="text-xs font-bold text-brand-text">Valid Workbook Signature</p>
                              <p className="text-[10px] text-brand-text-variant">Standard Excel File Verification</p>
                            </div>
                          </div>
                          <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${kpiValidation.isValidExcel ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            {kpiValidation.isValidExcel ? 'Passed' : 'Failed'}
                          </span>
                        </div>

                        {/* 2. Sheet 1 Existence */}
                        <div className="flex items-center justify-between p-3.5 rounded-xl border border-brand-gray-border bg-slate-50/50">
                          <div className="flex items-center gap-3">
                            {kpiValidation.sheet1Exists ? (
                              <div className="h-8 w-8 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                                <Check className="h-4.5 w-4.5" />
                              </div>
                            ) : (
                              <div className="h-8 w-8 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                                <X className="h-4.5 w-4.5" />
                              </div>
                            )}
                            <div>
                              <p className="text-xs font-bold text-brand-text">Executive KPI Summary Worksheet</p>
                              <p className="text-[10px] text-brand-text-variant">Worksheet 1 Existence Check</p>
                            </div>
                          </div>
                          <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${kpiValidation.sheet1Exists ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            {kpiValidation.sheet1Exists ? 'Passed' : 'Failed'}
                          </span>
                        </div>

                        {/* 3. Sheet 2 Existence */}
                        <div className="flex items-center justify-between p-3.5 rounded-xl border border-brand-gray-border bg-slate-50/50">
                          <div className="flex items-center gap-3">
                            {kpiValidation.sheet2Exists ? (
                              <div className="h-8 w-8 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                                <Check className="h-4.5 w-4.5" />
                              </div>
                            ) : (
                              <div className="h-8 w-8 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                                <X className="h-4.5 w-4.5" />
                              </div>
                            )}
                            <div>
                              <p className="text-xs font-bold text-brand-text">Servicing Data Worksheet</p>
                              <p className="text-[10px] text-brand-text-variant">Worksheet 2 Existence Check</p>
                            </div>
                          </div>
                          <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${kpiValidation.sheet2Exists ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            {kpiValidation.sheet2Exists ? 'Passed' : 'Failed'}
                          </span>
                        </div>

                        {/* 4. Sheet 1 Column validation */}
                        <div className="flex items-center justify-between p-3.5 rounded-xl border border-brand-gray-border bg-slate-50/50">
                          <div className="flex items-center gap-3">
                            {kpiValidation.sheet1ColumnsValid ? (
                              <div className="h-8 w-8 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                                <Check className="h-4.5 w-4.5" />
                              </div>
                            ) : (
                              <div className="h-8 w-8 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                                <X className="h-4.5 w-4.5" />
                              </div>
                            )}
                            <div>
                              <p className="text-xs font-bold text-brand-text">KPI Columns Structured</p>
                              <p className="text-[10px] text-brand-text-variant">Target Schema Columns Validation</p>
                            </div>
                          </div>
                          <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${kpiValidation.sheet1ColumnsValid ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            {kpiValidation.sheet1ColumnsValid ? 'Passed' : 'Failed'}
                          </span>
                        </div>

                        {/* 5. Sheet 2 Header validation */}
                        <div className="flex items-center justify-between p-3.5 rounded-xl border border-brand-gray-border bg-slate-50/50 md:col-span-2">
                          <div className="flex items-center gap-3">
                            {kpiValidation.sheet2HeaderValid ? (
                              <div className="h-8 w-8 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                                <Check className="h-4.5 w-4.5" />
                              </div>
                            ) : (
                              <div className="h-8 w-8 rounded-full bg-rose-100 text-rose-600 flex items-center justify-center shrink-0">
                                <X className="h-4.5 w-4.5" />
                              </div>
                            )}
                            <div>
                              <p className="text-xs font-bold text-brand-text">Dynamic Servicing Headers Parsed</p>
                              <p className="text-[10px] text-brand-text-variant">Header row and row items schema verification</p>
                            </div>
                          </div>
                          <span className={`text-[10px] font-black uppercase tracking-wider px-2 py-0.5 rounded-full ${kpiValidation.sheet2HeaderValid ? 'bg-emerald-50 text-emerald-700' : 'bg-rose-50 text-rose-700'}`}>
                            {kpiValidation.sheet2HeaderValid ? 'Passed' : 'Failed'}
                          </span>
                        </div>
                      </div>

                      {/* EXPLICIT ERROR LISTINGS OR GRAND SUCCESS PANEL */}
                      {kpiValidation.errors.length > 0 ? (
                        <div className="bg-red-50/50 border border-red-200 rounded-xl p-5 space-y-3">
                          <div className="text-xs font-extrabold text-rose-800 uppercase tracking-wider flex items-center gap-1.5">
                            <AlertCircle className="h-4.5 w-4.5 text-rose-600" />
                            Validation Failures Details ({kpiValidation.errors.length})
                          </div>
                          <ul className="list-disc pl-5 text-xs text-rose-900/80 space-y-2 font-medium">
                            {kpiValidation.errors.map((err, index) => (
                              <li key={index}>{err}</li>
                            ))}
                          </ul>
                        </div>
                      ) : (
                        <div className="bg-emerald-50/20 border border-emerald-200 rounded-xl p-6 text-center space-y-2">
                          <ShieldCheck className="h-10 w-10 text-emerald-600 mx-auto" />
                          <h5 className="font-bold text-emerald-800 text-sm">Sovereign Compliance Checks Complete</h5>
                          <p className="text-xs text-emerald-700/80 max-w-md mx-auto">
                            The metrics, worksheets, and relational structures have been thoroughly analyzed and are 100% compliant with Dodoma Ledger Specifications.
                          </p>
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {/* TAB CONTENT: IMPORT SUMMARY (WORKBOOK METADATA SUMMARY) */}
                {activeKpiTab === 'import_summary' && (
                  <div className="space-y-6">
                    <div className="bg-brand-card rounded-2xl border border-brand-gray-border p-6 shadow-sm space-y-6">
                      <div className="flex items-center justify-between pb-3 border-b border-brand-gray-border">
                        <h4 className="font-extrabold text-brand-text text-base">Excel Workbook Ingestion Metadata</h4>
                        <span className="bg-slate-100 border border-slate-200 text-slate-700 text-[10px] font-extrabold uppercase px-2.5 py-1 rounded-full font-mono">
                          Parsed in {workbookStats?.processingTimeMs || 120} ms
                        </span>
                      </div>

                      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-5">
                        <div className="p-4 rounded-xl border border-brand-gray-border/80 bg-slate-50/30 space-y-1">
                          <span className="text-[10px] font-bold text-brand-text-variant uppercase tracking-wider">Workbook File Name</span>
                          <p className="text-xs font-black text-brand-text font-mono max-w-full truncate">{workbookStats?.fileName || "KPI_Workbook_Upload.xlsx"}</p>
                        </div>

                        <div className="p-4 rounded-xl border border-brand-gray-border/80 bg-slate-50/30 space-y-1">
                          <span className="text-[10px] font-bold text-brand-text-variant uppercase tracking-wider">Number of Worksheets</span>
                          <p className="text-sm font-black text-brand-text">{workbookStats?.numSheets || 0} sheets</p>
                        </div>

                        <div className="p-4 rounded-xl border border-brand-gray-border/80 bg-slate-50/30 space-y-1">
                          <span className="text-[10px] font-bold text-brand-text-variant uppercase tracking-wider">Detected Sheet Names</span>
                          <p className="text-xs font-black text-brand-primary truncate">{workbookStats?.sheetNames.join(', ') || 'N/A'}</p>
                        </div>

                        {/* Worksheet 1 Details */}
                        <div className="p-4 rounded-xl border border-brand-gray-border/80 bg-slate-50/30 space-y-2">
                          <div className="flex items-center gap-1 text-[10px] font-bold text-brand-text-variant uppercase tracking-wider border-b border-brand-gray-border/40 pb-1">
                            <Target className="h-3.5 w-3.5 text-brand-primary" />
                            Worksheet 1: KPI Summary
                          </div>
                          <div className="space-y-1 text-xs">
                            <div className="flex justify-between">
                              <span className="text-brand-text-variant">Rows in Sheet:</span>
                              <strong className="text-brand-text">{workbookStats?.sheet1Rows || 0}</strong>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-brand-text-variant">Columns Detected:</span>
                              <strong className="text-brand-text">{workbookStats?.sheet1Cols || 0}</strong>
                            </div>
                          </div>
                        </div>

                        {/* Worksheet 2 Details */}
                        <div className="p-4 rounded-xl border border-brand-gray-border/80 bg-slate-50/30 space-y-2">
                          <div className="flex items-center gap-1 text-[10px] font-bold text-brand-text-variant uppercase tracking-wider border-b border-brand-gray-border/40 pb-1">
                            <FileSpreadsheet className="h-3.5 w-3.5 text-brand-secondary" />
                            Worksheet 2: Servicing Data
                          </div>
                          <div className="space-y-1 text-xs">
                            <div className="flex justify-between">
                              <span className="text-brand-text-variant">Rows in Sheet:</span>
                              <strong className="text-brand-text">{workbookStats?.sheet2Rows || 0}</strong>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-brand-text-variant">Columns Detected:</span>
                              <strong className="text-brand-text">{workbookStats?.sheet2Cols || 0}</strong>
                            </div>
                          </div>
                        </div>

                        {/* Extracted Entities */}
                        <div className="p-4 rounded-xl border border-brand-gray-border/80 bg-slate-50/30 space-y-2">
                          <div className="flex items-center gap-1 text-[10px] font-bold text-brand-text-variant uppercase tracking-wider border-b border-brand-gray-border/40 pb-1">
                            <CheckCircle className="h-3.5 w-3.5 text-emerald-600" />
                            Parsed Ingestion Payload
                          </div>
                          <div className="space-y-1 text-xs">
                            <div className="flex justify-between">
                              <span className="text-brand-text-variant">KPI Target Entries:</span>
                              <strong className="text-brand-primary">{parsedKpis.length} goals</strong>
                            </div>
                            <div className="flex justify-between">
                              <span className="text-brand-text-variant">Servicing Records:</span>
                              <strong className="text-brand-secondary">{parsedServicing.length} rows</strong>
                            </div>
                          </div>
                        </div>
                      </div>
                    </div>
                  </div>
                )}

                {/* ACTION TRIGGER BAR FOR VERIFICATION & SYNCHRONIZATION */}
                <div className="flex items-center justify-between bg-brand-gray-hover/10 p-5 rounded-2xl border border-brand-gray-border gap-4 flex-wrap mt-6">
                  <div>
                    {kpiValidation.errors.length > 0 ? (
                      <div className="flex items-center gap-2 text-rose-600 text-xs font-semibold">
                        <AlertTriangle className="h-4.5 w-4.5 shrink-0 animate-bounce" />
                        <span>Database ingestion disabled. Please resolve validation errors to proceed.</span>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 text-emerald-600 text-xs font-semibold">
                        <ShieldCheck className="h-4.5 w-4.5 shrink-0 text-emerald-500" />
                        <span>Workbook verification passed! Ready to update the master executive dashboard.</span>
                      </div>
                    )}
                  </div>
                  
                  <div className="flex items-center justify-end gap-3.5">
                    <button
                      onClick={handleCancelSync}
                      className="rounded-xl border border-brand-gray-border bg-white px-5 py-3 text-xs font-bold text-brand-text hover:bg-brand-gray-hover transition-colors cursor-pointer"
                    >
                      Cancel Import
                    </button>
                    <button
                      onClick={() => setShowConfirmDialog(true)}
                      disabled={kpiValidation.errors.length > 0}
                      className="rounded-xl bg-brand-primary hover:bg-brand-primary-light text-white px-6 py-3 text-xs font-black uppercase tracking-wider shadow-md transition-all cursor-pointer inline-flex items-center gap-2 disabled:opacity-40 disabled:cursor-not-allowed"
                    >
                      <CheckCircle className="h-4.5 w-4.5" />
                      Confirm & Ingest Targets
                    </button>
                  </div>
                </div>
              </div>
            )}

                {/* HISTORY ARCHIVE VIEW */}
                {viewMode === 'history_archive' && (
                  <KPIHistoryArchive 
                    onLoadActiveReport={handleLoadActiveReport}
                    onSelectForCompare={(month) => {
                      setCompareMonthA(month);
                      setViewMode('comparison_center');
                    }}
                  />
                )}

                {/* COMPARISON CENTER VIEW */}
                {viewMode === 'comparison_center' && (
                  <KPIComparisonStudio 
                    initialMonthA={compareMonthA} 
                  />
                )}
              </div>
            )}
          </motion.div>
        )}

        {/* 3. IMPORTING ANIMATED LOADING STEPPER */}
        {importState === 'importing' && (
          <motion.div 
            key="importing-stepper-view"
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.98 }}
            className="max-w-3xl mx-auto bg-brand-card rounded-2xl border border-brand-gray-border p-8 shadow-ambient-hover space-y-8"
          >
            <div className="text-center space-y-2">
              <div className="inline-flex h-12 w-12 items-center justify-center rounded-2xl bg-brand-primary/10 text-brand-primary animate-pulse">
                <RotateCw className="h-6 w-6 animate-spin" />
              </div>
              <h3 className="text-xl font-black text-brand-text">Dodoma Database Ingestion Writing Sync</h3>
              <p className="text-xs text-brand-text-variant max-w-md mx-auto">
                Applying authorized synchronization actions directly to the master tables. Writing immutable state changes in compliance with 3NF.
              </p>
            </div>

            {/* Sync Progress Bar */}
            <div className="space-y-2">
              <div className="flex justify-between text-xs font-mono font-bold text-brand-primary">
                <span>Database Sync Progress</span>
                <span>{importProgress}%</span>
              </div>
              <div className="h-2.5 w-full bg-slate-100 rounded-full overflow-hidden">
                <div 
                  className="h-full bg-brand-primary rounded-full transition-all duration-500 ease-out"
                  style={{ width: `${importProgress}%` }}
                />
              </div>
            </div>

            {/* Progress steps */}
            <div className="space-y-4">
              {(reportType === 'kpi' 
                ? [
                    { title: "Verifying Ingested Excel Signatures", desc: "Verifying checksums and schema headers for KPI Summary & Servicing Data." },
                    { title: "Parsing Sheet 1 Monthly KPI Targets", desc: "Extracting KPI metric parameters and performance goals exactly as declared." },
                    { title: "Ingesting Sheet 2 Servicing Transaction Rows", desc: "Auto-detecting and mapping servicing records dynamically." },
                    { title: "Writing KPI Records to Core Dodoma Ledger", desc: "Updating master executive dashboard state and historical files." },
                    { title: "Updating Global Enterprise Dashboard Metrics", desc: "Updating live performance targets, gauges, and historical KPIs." }
                  ]
                : [
                    { title: "Matching and Resolving Staging Rows", desc: "Evaluating Admin decisions and checking matching constraint indexes." },
                    { title: "Generating System Audit Trail Deltas", desc: "Writing immutable state delta snapshots in compliance with 3NF." },
                    { title: "Writing New Owners to Database", desc: "Registering new master terminal owners into Dodoma ledger." },
                    { title: "Updating Existing Owner Master Profiles", desc: "Committing spelling, phone, and zone updates to owners tables." },
                    { title: "Archiving Daily MGT Upload History", desc: "Ingesting raw report checksum hash to prevent duplication." }
                  ]
              ).map((step, idx) => {
                const isCompleted = idx < activeStep;
                const isCurrent = idx === activeStep;
                
                return (
                  <div 
                    key={idx}
                    className={`flex gap-4 p-3.5 rounded-xl transition-all border ${
                      isCompleted 
                        ? 'bg-emerald-50/10 border-emerald-100/50' 
                        : isCurrent 
                          ? 'bg-brand-primary/5 border-brand-primary/30 scale-[1.01]' 
                          : 'bg-transparent border-transparent opacity-50'
                    }`}
                  >
                    <div className="shrink-0">
                      {isCompleted ? (
                        <div className="h-6 w-6 rounded-full bg-emerald-500 text-white flex items-center justify-center shadow-sm">
                          <Check className="h-3.5 w-3.5" />
                        </div>
                      ) : isCurrent ? (
                        <div className="h-6 w-6 rounded-full bg-brand-primary text-white flex items-center justify-center shadow-sm animate-spin">
                          <RotateCw className="h-3.5 w-3.5" />
                        </div>
                      ) : (
                        <div className="h-6 w-6 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center text-xs font-mono">
                          {idx + 1}
                        </div>
                      )}
                    </div>

                    <div className="flex-1 min-w-0">
                      <p className={`text-xs font-black ${isCurrent ? 'text-brand-primary' : isCompleted ? 'text-emerald-700' : 'text-brand-text'}`}>
                        {step.title}
                      </p>
                      <p className="text-[11px] text-brand-text-variant mt-0.5 truncate">{step.desc}</p>
                    </div>

                    {isCompleted && (
                      <span className="text-[10px] font-extrabold text-emerald-600 font-mono self-center uppercase">
                        Committed
                      </span>
                    )}
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}

        {/* 4. COMPLETED SUCCESS RESULTS STATE */}
        {importState === 'completed' && (
          <motion.div 
            key="success-results-view"
            initial={{ opacity: 0, scale: 0.98 }}
            animate={{ opacity: 1, scale: 1 }}
            className="max-w-3xl mx-auto bg-brand-card rounded-2xl border border-brand-gray-border p-8 shadow-ambient-hover space-y-8"
          >
            {/* Success Header */}
            <div className="text-center space-y-3.5">
              <div className="inline-flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-500 text-white shadow-lg shadow-emerald-500/20">
                <Check className="h-9 w-9" />
              </div>
              <div className="space-y-1">
                <h3 className="text-2xl font-black text-brand-text">Synchronize Completed Successfully</h3>
                <p className="text-xs text-brand-text-variant">
                  Master database write-back transaction committed successfully and system audit history written.
                </p>
              </div>
            </div>

            {/* Bento Statistics Grid */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 border-y border-brand-gray-border/80 py-6">
              <div className="space-y-3.5 pl-2">
                <h4 className="text-xs font-black uppercase text-brand-primary tracking-wider font-mono">Synchronization Breakdown</h4>
                
                <div className="space-y-2.5 text-xs">
                  <div className="flex justify-between border-b border-brand-gray-border/50 pb-2">
                    <span className="text-brand-text-variant">Report Processed:</span>
                    <strong className="text-brand-text font-mono text-[11px]">{selectedFile?.name}</strong>
                  </div>
                  <div className="flex justify-between border-b border-brand-gray-border/50 pb-2">
                    <span className="text-brand-text-variant">Extracted records:</span>
                    <strong className="text-brand-text font-mono">{syncStats.processed} records</strong>
                  </div>
                  {reportType === 'kpi' || reportType === 'weekly_kpi' ? (
                    <>
                      <div className="flex justify-between border-b border-brand-gray-border/50 pb-2">
                        <span className="text-brand-text-variant">Wakala rows saved:</span>
                        <strong className="text-amber-600 font-black">{syncStats.updated} rows</strong>
                      </div>
                      <div className="flex justify-between border-b border-brand-gray-border/50 pb-2">
                        <span className="text-brand-text-variant">KPI targets:</span>
                        <strong className="text-indigo-600 font-black">{syncStats.created || 'None in file'}</strong>
                      </div>
                    </>
                  ) : (
                    <>
                      <div className="flex justify-between border-b border-brand-gray-border/50 pb-2">
                        <span className="text-brand-text-variant">New Owners Created:</span>
                        <strong className="text-indigo-600 font-black">+{syncStats.created} registered</strong>
                      </div>
                      <div className="flex justify-between border-b border-brand-gray-border/50 pb-2">
                        <span className="text-brand-text-variant">Existing Profiles Updated:</span>
                        <strong className="text-amber-600 font-black">+{syncStats.updated} profiles</strong>
                      </div>
                    </>
                  )}
                  <div className="flex justify-between">
                    <span className="text-brand-text-variant">Skipped/Rejected records:</span>
                    <strong className="text-slate-500 font-mono">{syncStats.skipped} skipped</strong>
                  </div>
                </div>
              </div>

              <div className="space-y-3.5 pl-2 border-t sm:border-t-0 sm:border-l border-brand-gray-border/80 pt-4 sm:pt-0 sm:pl-6">
                <h4 className="text-xs font-black uppercase text-brand-primary tracking-wider font-mono">Relational Ledger Auditing Actions</h4>
                
                <div className="space-y-3.5 text-xs">
                  <div className="flex items-center gap-2.5">
                    <div className="h-5 w-5 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                      <Check className="h-3 w-3" />
                    </div>
                    <span className="text-brand-text-variant">Owner master code unique constraint indexes checked</span>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <div className="h-5 w-5 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                      <Check className="h-3 w-3" />
                    </div>
                    <span className="text-brand-text-variant">Side-by-side attributes snapshots logged (JSONB Format)</span>
                  </div>

                  <div className="flex items-center gap-2.5">
                    <div className="h-5 w-5 rounded-full bg-emerald-100 text-emerald-600 flex items-center justify-center shrink-0">
                      <Check className="h-3 w-3" />
                    </div>
                    <span className="text-brand-text-variant">System Audit trails generated and persisted in local archive</span>
                  </div>
                </div>
              </div>
            </div>

            {/* TRANSACTION CLASSIFICATION ENGINE SUMMARY (Daily MGT uploads only) */}
            {reportType === 'mgt' && (() => {
              const summary = (() => {
                try {
                  const saved = localStorage.getItem('lastClassificationSummary');
                  return saved ? JSON.parse(saved) : null;
                } catch {
                  return null;
                }
              })();

              if (!summary) return null;

              return (
                <div className="bg-slate-50 dark:bg-slate-900/50 border border-slate-200 dark:border-slate-800 rounded-2xl p-5 space-y-3.5">
                  <div className="flex items-center justify-between">
                    <div>
                      <h4 className="text-xs font-black uppercase text-brand-primary tracking-wider font-mono flex items-center gap-1.5">
                        <Layers className="h-4 w-4 text-brand-primary" />
                        Transaction Classification Summary
                      </h4>
                      <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5">
                        Pre-aggregation pass: Dest_MSISDN lookup against SA Till Registry & Base Wakala Index
                      </p>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                    {/* SA_INTERNAL */}
                    <div className="bg-white dark:bg-slate-800 border border-rose-200 dark:border-rose-900/40 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                      <div className="flex justify-between items-center">
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-rose-700 dark:text-rose-400 bg-rose-50 dark:bg-rose-950/40 px-2 py-0.5 rounded-md border border-rose-100 dark:border-rose-900/50">
                          SA-Internal (Excluded)
                        </span>
                        <span className="text-xs font-mono font-bold text-slate-600 dark:text-slate-300">{(summary.SA_INTERNAL?.count || 0).toLocaleString()} rows</span>
                      </div>
                      <div>
                        <div className="text-sm font-black text-slate-900 dark:text-white font-mono">
                          TZS {(summary.SA_INTERNAL?.volume || 0).toLocaleString()}
                        </div>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">Parent transfers excluded</p>
                      </div>
                    </div>

                    {/* BASE */}
                    <div className="bg-white dark:bg-slate-800 border border-emerald-200 dark:border-emerald-900/40 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                      <div className="flex justify-between items-center">
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-emerald-700 dark:text-emerald-400 bg-emerald-50 dark:bg-emerald-950/40 px-2 py-0.5 rounded-md border border-emerald-100 dark:border-emerald-900/50">
                          Base Wakala
                        </span>
                        <span className="text-xs font-mono font-bold text-slate-600 dark:text-slate-300">{(summary.BASE?.count || 0).toLocaleString()} rows</span>
                      </div>
                      <div>
                        <div className="text-sm font-black text-slate-900 dark:text-white font-mono">
                          TZS {(summary.BASE?.volume || 0).toLocaleString()}
                        </div>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">Registered owner match</p>
                      </div>
                    </div>

                    {/* IOP */}
                    <div className="bg-white dark:bg-slate-800 border border-sky-200 dark:border-sky-900/40 rounded-xl p-3.5 space-y-1.5 shadow-xs">
                      <div className="flex justify-between items-center">
                        <span className="text-[10px] font-extrabold uppercase tracking-wider text-sky-700 dark:text-sky-400 bg-sky-50 dark:bg-sky-950/40 px-2 py-0.5 rounded-md border border-sky-100 dark:border-sky-900/50">
                          <IopLabel source="daily" /> (Not In Base)
                        </span>
                        <span className="text-xs font-mono font-bold text-slate-600 dark:text-slate-300">{(summary.IOP?.count || 0).toLocaleString()} rows</span>
                      </div>
                      <div>
                        <div className="text-sm font-black text-slate-900 dark:text-white font-mono">
                          TZS {(summary.IOP?.volume || 0).toLocaleString()}
                        </div>
                        <p className="text-[10px] text-slate-500 dark:text-slate-400 font-medium mt-0.5">Servicing till attribution</p>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* Action buttons */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
              <button 
                onClick={() => onNavigate(ViewType.REPORT_HISTORY)}
                className="w-full bg-white hover:bg-brand-gray-hover border border-brand-gray-border text-brand-text font-bold text-xs py-3 rounded-xl cursor-pointer transition-colors text-center"
              >
                View Ingested History
              </button>

              <button 
                onClick={() => {
                  // Navigate to owners view hash
                  window.location.hash = '#/admin/owners';
                }}
                className="w-full bg-white hover:bg-brand-gray-hover border border-brand-gray-border text-brand-text font-bold text-xs py-3 rounded-xl cursor-pointer transition-colors text-center"
              >
                Go to Owners Management
              </button>

              <button 
                onClick={() => {
                  setImportState('selection');
                  setReportType(null);
                  setSelectedFile(null);
                  setUploadProgress(0);
                }}
                className="w-full bg-brand-accent hover:bg-brand-accent-light text-brand-primary font-black text-xs uppercase tracking-wider py-3 rounded-xl shadow-md cursor-pointer transition-all"
              >
                Sync Another MGT Sheet
              </button>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      {/* CONFIRMATION DIALOG FOR KPI INGESTION */}
      <AnimatePresence>
        {showConfirmDialog && (
          <div className="fixed inset-0 z-50 flex items-center justify-center p-4">
            <motion.div 
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              onClick={() => setShowConfirmDialog(false)}
              className="absolute inset-0 bg-gray-900/60 backdrop-blur-xs"
            />
            <motion.div 
              initial={{ scale: 0.95, y: 20, opacity: 0 }}
              animate={{ scale: 1, y: 0, opacity: 1 }}
              exit={{ scale: 0.95, y: 20, opacity: 0 }}
              className="relative w-full max-w-md rounded-2xl border border-brand-gray-border bg-brand-card p-6 shadow-ambient-hover z-10 font-sans"
            >
              <div className="flex items-start gap-4">
                <div className="h-10 w-10 rounded-full bg-blue-50 text-brand-primary flex items-center justify-center shrink-0">
                  <Sparkles className="h-5.5 w-5.5" />
                </div>
                <div className="space-y-1.5 flex-1">
                  <h3 className="text-sm font-black text-brand-text">
                    {isWeeklyConfirm ? 'Confirm Weekly KPI Ingestion?' : 'Confirm Monthly KPI Ingestion?'}
                  </h3>
                  <p className="text-xs text-brand-text-variant leading-relaxed">
                    You are about to authorize the ingestion of <strong className="text-brand-text">{parsedKpis.length} core KPI Targets</strong> and <strong className="text-brand-text">{parsedServicing.length} Servicing rows</strong> into the sovereign Dodoma ledger.
                  </p>
                  {isWeeklyConfirm && (
                    <p className="text-xs text-brand-text-variant leading-relaxed">
                      Saving as <strong className="text-brand-text">{uploadWeek}</strong> of <strong className="text-brand-text">{uploadMonth}</strong>.
                    </p>
                  )}
                  <p className="text-xs text-brand-text-variant leading-relaxed">
                    This action will update the master executive performance gauges and record an auditing delta ledger trace under your active credentials.
                  </p>
                </div>
              </div>

              {isWeeklyConfirm && weekAlreadyStored && (
                <div className="mt-4 flex items-start gap-2.5 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-900">
                  <AlertTriangle className="h-4.5 w-4.5 shrink-0 text-amber-600" />
                  <p className="leading-relaxed">
                    <strong>{uploadWeek} already has data.</strong> Continuing will delete it and replace it with this file. Other weeks are not affected. If this file is for a different week, cancel and change the Reporting Week.
                  </p>
                </div>
              )}

              <div className="mt-6 flex justify-end gap-3 border-t border-brand-gray-border pt-4">
                <button
                  onClick={() => setShowConfirmDialog(false)}
                  className="rounded-xl border border-brand-gray-border bg-white text-brand-text hover:bg-brand-gray-hover px-4 py-2.5 text-xs font-bold cursor-pointer transition-colors"
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmKpiSync}
                  disabled={isWeeklyConfirm && weekAlreadyStored === null}
                  className={`rounded-xl px-5 py-2.5 text-xs font-black uppercase tracking-wider text-white cursor-pointer shadow-md transition-all inline-flex items-center gap-1.5 disabled:opacity-50 disabled:cursor-wait ${
                    isWeeklyConfirm && weekAlreadyStored ? 'bg-amber-600 hover:bg-amber-700' : 'bg-brand-primary hover:bg-brand-primary-light'
                  }`}
                >
                  <Check className="h-4 w-4" />
                  {!isWeeklyConfirm
                    ? 'Ingest Targets Now'
                    : weekAlreadyStored === null
                      ? 'Checking week…'
                      : weekAlreadyStored
                        ? `Replace ${uploadWeek.split(' (')[0]} Now`
                        : 'Ingest Targets Now'}
                </button>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {showUnresolvedReview && stagedBaseWakalas && (
        <UnresolvedNamesReview
          unresolvedNames={
            Array.from(
              (() => {
                const map = new Map<string, number[]>();
                if (stagedBaseWakalas) {
                  stagedBaseWakalas.forEach((item, idx) => {
                    if (item.ownerStatus === 'Unmatched' && item.record.ownerName) {
                      const arr = map.get(item.record.ownerName) || [];
                      arr.push(idx);
                      map.set(item.record.ownerName, arr);
                    }
                  });
                }
                return map;
              })()
            ).map(([rawName, rowIndices]) => ({ rawName, rowIndices }))
          }
          owners={getMasterOwners()}
          onResolve={(rawName, ownerId) => {
            const owner = getMasterOwners().find(o => o.id === ownerId);
            if (!owner) return;
            if (stagedBaseWakalas) {
              setStagedBaseWakalas(prev =>
                prev
                  ? prev.map(item =>
                      item.record.ownerName === rawName
                        ? { ...item, ownerStatus: 'Matched' as const, matchedOwnerName: owner.name }
                        : item
                    )
                  : prev
              );
            }
          }}
          onCreateNewOwner={(rawName) => {
            const newOwnerId = `owner-${Date.now()}`;
            const saved = localStorage.getItem('ownersList');
            const owners = saved ? JSON.parse(saved) : [];
            const newOwner = {
              id: newOwnerId,
              name: rawName,
              masterAgentId: newOwnerId,
              region: 'Unassigned',
              memberSince: new Date().toISOString(),
              avatar: '',
              wakalas: 0,
              portfolioSize: '0',
              portfolioGrowth: '0%',
              performance: 0,
              status: 'Pending' as const,
              nameAliases: [rawName],
            };
            localStorage.setItem('ownersList', JSON.stringify([...owners, newOwner]));
            if (stagedBaseWakalas) {
              setStagedBaseWakalas(prev =>
                prev
                  ? prev.map(item =>
                      item.record.ownerName === rawName
                        ? { ...item, ownerStatus: 'Matched' as const, matchedOwnerName: rawName }
                        : item
                    )
                  : prev
              );
            }
          }}
          onClose={() => setShowUnresolvedReview(false)}
        />
      )}

    </motion.div>
  );
}
