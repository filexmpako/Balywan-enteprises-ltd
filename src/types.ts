export enum ViewType {
  GATEWAY = 'GATEWAY',
  LOGIN = 'LOGIN',
  DASHBOARD = 'DASHBOARD',
  OWNERS = 'OWNERS',
  OWNER_DETAILS = 'OWNER_DETAILS',
  UPLOAD_REPORTS = 'UPLOAD_REPORTS',
  KPI_REPORTS = 'KPI_REPORTS',
  REPORT_HISTORY = 'REPORT_HISTORY',
  SETTINGS = 'SETTINGS',
  PERSONNEL = 'PERSONNEL',
  PEOPLE_MGT = 'PEOPLE_MGT',
  FIELD_MAP = 'FIELD_MAP',
  BASE_WAKALA = 'BASE_WAKALA',
  CLASSIFICATION_AUDIT = 'CLASSIFICATION_AUDIT',
  WAKALA_ISSUES = 'WAKALA_ISSUES',
  TARGETS = 'TARGETS',
  FLOAT_MANAGEMENT = 'FLOAT_MANAGEMENT',
  CASHIERS = 'CASHIERS',
}

export interface KPIMetric {
  id: string;
  name: string;
  target: string;
  targetVal: number;
  achieved: string;
  achievedVal: number;
  performance: number;
  status: 'ON TRACK' | 'ACHIEVED' | 'NEEDS ATTENTION' | 'CRITICAL';
}

export interface WakalaEntry {
  id: string;
  name: string;
  msisdn: string;
  region: string;
  dateAdded: string;
  // Present when sourced from the bulk-uploaded Base Wakala Index
  source?: 'manual' | 'bulk-import' | 'iop-report';
  /** Set when added from an IOP report's REWARD rows: the report's month (YYYY-MM). */
  iopReportMonth?: string;
  /** Set when added from an IOP report: the SA company the wakala belongs to. */
  parentSa?: string;
  code?: string;
  siteId?: string;
  siteWard?: string;
  district?: string;
  alternateNumber?: string;
  ownerMatchStatus?: 'Matched' | 'Unmatched' | 'Unassigned';
  location?: { lat: number; lng: number; capturedAt: string; accuracy?: number; address?: string };
  photoId?: string;
  photoUrl?: string;
}

export interface SATill {
  id?: string;
  tillMsisdn: string;
  ownerId?: string;
  ownerName?: string;
  registeredAt?: string;
}

export interface BaseWakala {
  id?: string;
  msisdn: string;            // normalized, 255-prefixed
  code?: string;              // from CODE column
  wakalaCode?: string;
  fullName?: string;          // from Full_Name column
  wakalaName?: string;
  siteId?: string;            // from siteid column
  siteWard?: string;          // from siteward column
  district?: string;          // from district column
  alternateNumber?: string;   // from ALTERN NO column, normalized if present
  altMsisdn?: string;
  ownerId?: string;
  ownerName: string | null;   // null when source value is "#N/A" or blank — explicit unassigned state
  creationDate?: string;      // from creation_date column
}

export interface PriorityWakala {
  msisdn: string;       // normalized, matches Base Wakala Index format
  period: string;       // "YYYY-MM", the month this wakala is flagged priority for
  importedAt: string;
  wakalaCode?: string;
  ownerId?: string;
  ownerName?: string;
}

export interface ManualOwnerTarget {
  ownerId: string;
  period: string;
  kpi1BaseTarget?: number;
  kpi1IopTarget?: number;
  kpi2NormalPercent?: number;    // % of owner's own normal wakala to serve this period
  kpi2PriorityPercent?: number;  // % of owner's own priority wakala to serve this period
  setBy: string;
  setAt: string;
}

export const FLOAT_RETURN_CHANNELS = ['M-Pesa', 'Yas', 'Airtel Money', 'HaloPesa', 'T-Pesa', 'NMB', 'CRDB', 'NBC', 'Other'] as const;
export type FloatReturnChannel = (typeof FLOAT_RETURN_CHANNELS)[number];

export interface FloatReturnEntry {
  id: string;
  channel: FloatReturnChannel;
  channelOther?: string;
  amount: number;
  receiptPhotoId?: string;
}

export interface FloatRequest {
  id: string;
  ownerId: string;
  requestedAmount: number;
  /** What the Float Manager actually sent, when it differs from the request; the owner returns this. */
  sentAmount?: number;
  requestedAt: string;
  status: 'Pending' | 'Confirmed' | 'Returned' | 'Completed' | 'Rejected';
  confirmedByManagerId?: string;
  confirmedByManagerName?: string;
  returnEntries?: FloatReturnEntry[];
  returnedAt?: string;
  rejectedAt?: string;
  rejectedByManagerId?: string;
  rejectedByManagerName?: string;
  shortfallReason?: string;   // owner-provided reason, required when returned < requested
  loanId?: string;            // set once a Float Manager approves a loan for this shortfall
  confirmedAt?: string;       // authoritative ISO timestamp when status changed to Confirmed
  requestRejectedAt?: string;            // set when a still-Pending request is denied outright
  requestRejectedByManagerId?: string;
  requestRejectedByManagerName?: string;
  requestRejectionReason?: string;
  /** Last time a float manager reminded the owner to return this float. */
  reminder?: { byName: string; at: string };
  /** Set when a float manager cancelled this request as a duplicate of another (status becomes Rejected). */
  cancelledAsDuplicate?: { byName: string; at: string; reason: string };
}

export interface LoanRecord {
  id: string;
  ownerId: string;
  floatRequestId: string;
  amount: number;
  reason: string;
  createdAt: string;
  approvedByManagerId: string;
  approvedByManagerName: string;
  status: 'Outstanding' | 'Repayment Submitted' | 'Paid';
  repaidAmount?: number;
  repaymentDescription?: string;
  repaymentSubmittedAt?: string;
  paidAt?: string;
  markedPaidByManagerId?: string;
  markedPaidByManagerName?: string;
  repaymentRejectedAt?: string;
  repaymentRejectedByManagerId?: string;
  repaymentRejectedByManagerName?: string;
  /** Last time a float manager reminded the owner to pay this loan. */
  reminder?: { byName: string; at: string };
  /** Repayments the float manager has confirmed; the loan is Paid once they cover the amount. */
  payments?: { amount: number; at: string; byName: string }[];
}

export interface Owner {
  id: string;
  name: string;
  masterAgentId: string;
  region: string;
  memberSince: string;
  avatar: string;
  wakalas: number;
  portfolioSize: string;
  portfolioGrowth: string;
  performance: number;
  status: 'Active' | 'Pending' | 'Suspended';
  title?: string;
  lastSyncDate?: string;
  baseWakalas?: WakalaEntry[];
  iopWakalas?: WakalaEntry[];
  workLocation?: { lat: number; lng: number; address?: string; capturedAt?: string; accuracy?: number };
  workPhotoIds?: string[];
  avatarPhotoId?: string;
  // Daily MGT Metrics
  openingFloat?: number;
  servedAmount?: number;
  remainingFloat?: number;
  transactionsToday?: number;
  avgValue?: number;
  highestTx?: number;
  lowestTx?: number;
  penalty?: number;            // CP_Servicing_Val (monthly report) x the configured penalty rate
  iopVolume?: number;          // MTD volume from the monthly report's own IOP column (serviced by an outside network)
  nameAliases?: string[];
}

export interface AuditReport {
  id: string;
  fileName: string;
  type: string;
  uploadedBy: string;
  avatar?: string;
  date: string;
  size: string;
  status: 'Success' | 'Processing' | 'Failed' | 'Success (Partial)';
  /** Purge metadata: lets the admin delete the upload and its database rows. */
  uploadId?: string | null;
  reportingWeek?: string;
  reportingMonth?: string;
  /** "YYYY-MM" of a month-end IOP report (deleted through its own path). */
  iopMonth?: string;
}

export interface Personnel {
  id: string;
  _id?: string;
  assignedTill?: string;
  name: string;
  title: string;
  location: string;
  status: 'Active' | 'Pending' | 'Suspended';
  memberSince?: string;
  avatar?: string;
  lastSyncDate?: string;
}

