import React, { lazy, Suspense, useState, useEffect } from "react";
import { ViewType, AuditReport } from "./types";
import { auditHistoryReports as initialReports } from "./data";
import GatewayView from "./components/GatewayView";
import LoginView from "./components/LoginView";
import ForgotPasswordView from "./components/ForgotPasswordView";
import ResetPasswordView from "./components/ResetPasswordView";
import ForbiddenView from "./components/ForbiddenView";
import NotFoundView from "./components/NotFoundView";
import AdminLayout from "./components/AdminLayout";
import OwnerLayout from "./components/OwnerLayout";
import ProtectedRoute from "./components/ProtectedRoute";
import { AuthProvider, useAuth } from "./components/AuthContext";
import { CompanyProvider, useCompany } from "./components/CompanyContext";
import { ReportingPeriodProvider } from "./components/ReportingPeriodContext";

// Existing sub views
import UpdateBanner from "./components/UpdateBanner";
import { deleteUploadedReport } from "./lib/uploads.functions";
import { hydrateFromCloud } from "./lib/cloudSync";
import { CLOUD_HYDRATED_EVENT } from "./lib/cloudSyncEvents";
import { clearWeeklyServicingData, deleteDailyServicingRowsByRefs } from "./utils/indexedDB";
import { removeMonth } from "./utils/monthlyStore";
import { invalidateClassificationCache } from "./utils/classificationCache";
import { refreshWeeklyStatsHistory } from "./utils/weeklyHistory";
import { removeIopReport } from "./lib/iopReport.functions";
import { IOP_REPORT_EVENT } from "./utils/iopReportClient";

// Each screen is downloaded when it is first opened, so the login and the
// first screen appear without waiting for every other screen's code.
const DashboardView = lazy(() => import("./components/DashboardView"));
const OwnerDetailsView = lazy(() => import("./components/OwnerDetailsView"));
const UploadReportsView = lazy(() => import("./components/UploadReportsView"));
const KPIReportsView = lazy(() => import("./components/KPIReportsView"));
const ReportHistoryView = lazy(() => import("./components/ReportHistoryView"));
const SettingsView = lazy(() => import("./components/SettingsView"));
const PeopleManagementView = lazy(() => import("./components/PeopleManagementView"));
const AdminFieldMapView = lazy(() => import("./components/AdminFieldMapView"));
const BaseWakalaView = lazy(() => import("./components/BaseWakalaView"));
const ClassificationAuditLogView = lazy(() => import("./components/ClassificationAuditLogView"));
const WakalaIssuesPanel = lazy(() => import("./components/WakalaIssuesPanel"));
const TargetsView = lazy(() => import("./components/TargetsView"));
const FloatManagerView = lazy(() => import("./components/FloatManagerView"));
const CashiersView = lazy(() => import("./components/CashiersView"));
const CashierPortalView = lazy(() => import("./components/CashierPortalView"));

function ViewLoading() {
  return (
    <div className="flex min-h-[40vh] items-center justify-center">
      <div className="h-8 w-8 animate-spin rounded-full border-4 border-brand-primary border-t-transparent" />
    </div>
  );
}

function AppContent() {
  // Theme state
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    if (typeof window !== "undefined") {
      const savedTheme = localStorage.getItem("theme");
      if (savedTheme === "dark") return "dark";
    }
    return "light";
  });

  // Apply theme class to document
  useEffect(() => {
    const root = window.document.documentElement;
    if (theme === "dark") {
      root.classList.add("dark");
    } else {
      root.classList.remove("dark");
    }
    localStorage.setItem("theme", theme);
  }, [theme]);

  const { user, portalType, setPortalType, logout, isLoading } = useAuth();

  // Hash Routing
  const [hash, setHash] = useState(() => (typeof window !== "undefined" ? window.location.hash || "#/" : "#/"));

  useEffect(() => {
    if (typeof window !== "undefined") {
      const schemaVersion = localStorage.getItem("hasidadi_schema_version");
      if (schemaVersion !== "v2") {
        localStorage.removeItem("ownersList");
        localStorage.removeItem("tillsList");
        localStorage.setItem("hasidadi_schema_version", "v2");
      }
    }
  }, []);

  useEffect(() => {
    const handleHashChange = () => {
      setHash(window.location.hash || "#/");
    };
    window.addEventListener("hashchange", handleHashChange);
    return () => window.removeEventListener("hashchange", handleHashChange);
  }, []);

  // Shared state variables
  const [selectedOwnerName, setSelectedOwnerName] = useState<string>("");
  const [reportsList, setReportsList] = useState<AuditReport[]>(() => {
    const saved = localStorage.getItem("auditHistoryReports");
    if (saved) {
      try {
        return JSON.parse(saved);
      } catch (e) {
        console.error(e);
      }
    }
    return initialReports;
  });

  // Signing in opens from this device's copy; re-read once the fresh one lands.
  useEffect(() => {
    const reload = () => {
      try {
        const saved = JSON.parse(localStorage.getItem("auditHistoryReports") || "null");
        if (Array.isArray(saved)) setReportsList(saved);
      } catch (e) {
        console.error(e);
      }
    };
    window.addEventListener(CLOUD_HYDRATED_EVENT, reload);
    return () => window.removeEventListener(CLOUD_HYDRATED_EVENT, reload);
  }, []);

  const handleAddAuditReport = (newReport: AuditReport) => {
    setReportsList((prev) => {
      const updated = [newReport, ...prev];
      localStorage.setItem("auditHistoryReports", JSON.stringify(updated));
      return updated;
    });
  };

  /**
   * Deletes an uploaded report: purges its rows in the database first, then
   * clears the matching offline mirrors and local archive entries.
   */
  const handleDeleteAuditReport = async (report: AuditReport) => {
    // A month-end IOP report is one stored month, separate from every other upload.
    if (report.iopMonth) {
      await removeIopReport({ data: { month: report.iopMonth } });
      window.dispatchEvent(new Event(IOP_REPORT_EVENT));
      setReportsList((prev) => {
        const updated = prev.filter((r) => r.id !== report.id);
        localStorage.setItem("auditHistoryReports", JSON.stringify(updated));
        return updated;
      });
      return;
    }
    const result = await deleteUploadedReport({
      data: {
        uploadId: report.uploadId ?? null,
        fileName: report.fileName ?? null,
        reportingWeek: report.reportingWeek ?? null,
        reportingMonth: report.reportingMonth ?? null,
        reportType: report.type ?? null,
      },
    });

    // Offline mirrors + local archive registries
    try {
      if (result?.transactionRefs?.length) {
        await deleteDailyServicingRowsByRefs(result.transactionRefs);
      }
      if (report.reportingWeek) {
        await clearWeeklyServicingData(report.reportingWeek).catch(() => undefined);
        const weekly = JSON.parse(localStorage.getItem("weeklyKpiHistory") || "[]");
        localStorage.setItem(
          "weeklyKpiHistory",
          JSON.stringify(weekly.filter((h: any) => h?.reportingWeek !== report.reportingWeek)),
        );
        const stats = JSON.parse(localStorage.getItem("weeklyWakalaStatsHistory") || "[]");
        localStorage.setItem(
          "weeklyWakalaStatsHistory",
          JSON.stringify(stats.filter((h: any) => h?.reportingWeek !== report.reportingWeek)),
        );
        await refreshWeeklyStatsHistory({ force: true }).catch(() => undefined);
        window.dispatchEvent(new Event("weekly-kpi-updated"));
      } else if (report.reportingMonth) {
        // Removes the month from Postgres and from the offline mirror.
        await removeMonth(report.reportingMonth).catch(() => undefined);
        const monthly = JSON.parse(localStorage.getItem("kpiWorkbookHistory") || "[]");
        localStorage.setItem(
          "kpiWorkbookHistory",
          JSON.stringify(monthly.filter((h: any) => h?.reportingMonth !== report.reportingMonth)),
        );
        const dashboard = JSON.parse(localStorage.getItem("dashboardKPIs") || "[]");
        if (Array.isArray(dashboard) && dashboard.length) {
          localStorage.setItem("dashboardKPIs", JSON.stringify([]));
        }
        window.dispatchEvent(new Event("servicing-rows-updated"));
        window.dispatchEvent(new Event("weekly-kpi-updated"));
      }
      invalidateClassificationCache();
    } catch (e) {
      console.error("Local cleanup after upload deletion failed:", e);
    }

    setReportsList((prev) => {
      const updated = prev.filter((r) => r.id !== report.id);
      localStorage.setItem("auditHistoryReports", JSON.stringify(updated));
      return updated;
    });

    // The server also stripped this period out of the shared derived caches;
    // pull that authoritative state back so nothing reappears on refresh.
    try {
      await hydrateFromCloud();
      const refreshed = JSON.parse(localStorage.getItem("auditHistoryReports") || "[]");
      if (Array.isArray(refreshed)) setReportsList(refreshed);
      window.dispatchEvent(new Event("weekly-kpi-updated"));
    } catch (e) {
      console.warn("Re-sync after upload deletion failed:", e);
    }
  };

  const { companyName } = useCompany();

  // If loading, show a loading status matching layout
  if (isLoading) {
    return (
      <div className="min-h-screen bg-brand-bg flex flex-col items-center justify-center p-6 text-center font-sans">
        <div className="h-10 w-10 animate-spin rounded-full border-4 border-brand-primary border-t-transparent" />
        <p className="mt-4 font-mono text-xs font-semibold tracking-widest text-brand-primary uppercase">
          Initializing {companyName} Secure Gateway...
        </p>
      </div>
    );
  }

  // --- UNAUTHENTICATED ROUTING ---
  if (!user) {
    if (hash === "#/forgot-password") {
      return (
        <ForgotPasswordView
          onBackToLogin={() => {
            window.location.hash = "#/login";
          }}
          onNavigateToReset={() => {
            window.location.hash = "#/reset-password";
          }}
        />
      );
    }
    if (hash === "#/reset-password") {
      return (
        <ResetPasswordView
          onBackToLogin={() => {
            window.location.hash = "#/login";
          }}
        />
      );
    }
    if (hash === "#/login") {
      if (!portalType) {
        window.location.hash = "#/";
        return null;
      }
      return (
        <LoginView
          portalType={portalType}
          onBackToGateway={() => {
            setPortalType(null);
            window.location.hash = "#/";
          }}
        />
      );
    }
    // Default to gateway selection
    return (
      <GatewayView
        onSelectPortal={(type) => {
          setPortalType(type);
          window.location.hash = "#/login";
        }}
      />
    );
  }

  // --- AUTHENTICATED ROUTING ---

  // ROLE: OWNER
  if (user.role === "Owner") {
    // If attempting to access admin, float manager or cashier views
    if (hash.startsWith("#/admin/") || hash.startsWith("#/float-manager/") || hash.startsWith("#/cashier/")) {
      return (
        <ForbiddenView
          onBackToSafeRoute={() => {
            window.location.hash = "#/owner/dashboard";
          }}
        />
      );
    }

    // Owner allowed views — the profile page is the owner's only view now.
    if (hash === "#/owner/dashboard" || hash === "#/owner/profile" || hash === "#/" || hash === "#/login") {
      return (
        <ProtectedRoute allowedRoles={["Owner"]}>
          <OwnerLayout ownerName={user.name}>
            <OwnerDetailsView
              onNavigate={() => {
                /* owners navigate via the dashboard */
              }}
              selectedOwnerName={user.ownerId || user.name}
              isStandaloneAgent={true}
              onLogout={logout}
            />
          </OwnerLayout>
        </ProtectedRoute>
      );
    }

    // Default Owner 404
    return (
      <NotFoundView
        onBackToSafeRoute={() => {
          window.location.hash = "#/owner/dashboard";
        }}
      />
    );
  }

  // ROLE: FLOAT MANAGER
  if (user.role === "FloatManager") {
    // If attempting to access admin, owner or cashier views
    if (hash.startsWith("#/admin/") || hash.startsWith("#/owner/") || hash.startsWith("#/cashier/")) {
      return (
        <ForbiddenView
          onBackToSafeRoute={() => {
            window.location.hash = "#/float-manager/dashboard";
          }}
        />
      );
    }

    if (hash === "#/float-manager/dashboard" || hash === "#/" || hash === "#/login") {
      return (
        <ProtectedRoute allowedRoles={["FloatManager"]}>
          <FloatManagerView onLogout={logout} />
        </ProtectedRoute>
      );
    }

    // Default Float Manager 404
    return (
      <NotFoundView
        onBackToSafeRoute={() => {
          window.location.hash = "#/float-manager/dashboard";
        }}
      />
    );
  }

  // ROLE: CASHIER
  if (user.role === "Cashier") {
    if (hash.startsWith("#/admin/") || hash.startsWith("#/owner/") || hash.startsWith("#/float-manager/")) {
      return (
        <ForbiddenView
          onBackToSafeRoute={() => {
            window.location.hash = "#/cashier/dashboard";
          }}
        />
      );
    }
    if (hash === "#/cashier/dashboard" || hash === "#/" || hash === "#/login") {
      return (
        <ProtectedRoute allowedRoles={["Cashier"]}>
          <CashierPortalView onLogout={logout} />
        </ProtectedRoute>
      );
    }
    return (
      <NotFoundView
        onBackToSafeRoute={() => {
          window.location.hash = "#/cashier/dashboard";
        }}
      />
    );
  }

  // ROLE: ADMIN
  if (user.role === "Admin") {
    // If attempting to access owner, float manager or cashier views
    if (hash.startsWith("#/owner/") || hash.startsWith("#/float-manager/") || hash.startsWith("#/cashier/")) {
      return (
        <ForbiddenView
          onBackToSafeRoute={() => {
            window.location.hash = "#/admin/dashboard";
          }}
        />
      );
    }

    // Map Hash Views to ViewType for Sidebar and sub-components compatibility
    let currentView: ViewType = ViewType.DASHBOARD;
    let contentNode: React.ReactNode = null;

    if (hash === "#/admin/dashboard" || hash === "#/" || hash === "#/login") {
      currentView = ViewType.DASHBOARD;
      contentNode = (
        <DashboardView
          onNavigate={(view) => {
            if (view === ViewType.OWNERS || view === ViewType.PEOPLE_MGT) window.location.hash = "#/admin/owners";
            else if (view === ViewType.BASE_WAKALA) window.location.hash = "#/admin/base";
            else if (view === ViewType.OWNER_DETAILS) window.location.hash = "#/admin/owner-details";
            else if (view === ViewType.UPLOAD_REPORTS) window.location.hash = "#/admin/upload";
            else if (view === ViewType.SETTINGS) window.location.hash = "#/admin/settings";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
            else if (view === ViewType.KPI_REPORTS) window.location.hash = "#/admin/kpi-reports";
            else if (view === ViewType.FIELD_MAP) window.location.hash = "#/admin/map";
            else if (view === ViewType.REPORT_HISTORY) window.location.hash = "#/admin/history";
            else if (view === ViewType.CLASSIFICATION_AUDIT) window.location.hash = "#/admin/audit";
            else if (view === ViewType.WAKALA_ISSUES) window.location.hash = "#/admin/issues";
          }}
          onSelectOwner={(name) => {
            setSelectedOwnerName(name);
            window.location.hash = "#/admin/owner-details";
          }}
        />
      );
    } else if (hash === "#/admin/owners" || hash === "#/admin/people") {
      currentView = ViewType.PEOPLE_MGT;
      contentNode = (
        <PeopleManagementView
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.SETTINGS) window.location.hash = "#/admin/settings";
            else if (view === ViewType.KPI_REPORTS) window.location.hash = "#/admin/kpi-reports";
            else if (view === ViewType.OWNER_DETAILS) window.location.hash = "#/admin/owner-details";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
          }}
          onSelectOwner={(name) => {
            setSelectedOwnerName(name);
            window.location.hash = "#/admin/owner-details";
          }}
          defaultSubmodule="owners"
          onAddAuditReport={handleAddAuditReport}
        />
      );
    } else if (hash === "#/admin/owner-details") {
      if (!selectedOwnerName) {
        window.location.hash = "#/admin/owners";
        return null;
      }
      currentView = ViewType.OWNER_DETAILS;
      contentNode = (
        <OwnerDetailsView
          onNavigate={(view) => {
            if (view === ViewType.PEOPLE_MGT || view === ViewType.OWNERS) window.location.hash = "#/admin/owners";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
          }}
          selectedOwnerName={selectedOwnerName}
        />
      );
    } else if (hash === "#/admin/kpi-reports") {
      currentView = ViewType.KPI_REPORTS;
      contentNode = (
        <KPIReportsView
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
            else if (view === ViewType.UPLOAD_REPORTS) window.location.hash = "#/admin/upload";
          }}
        />
      );
    } else if (hash === "#/admin/upload") {
      currentView = ViewType.UPLOAD_REPORTS;
      contentNode = (
        <UploadReportsView
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.BASE_WAKALA) window.location.hash = "#/admin/base";
            else if (view === ViewType.REPORT_HISTORY) window.location.hash = "#/admin/history";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
          }}
          onAddAuditReport={handleAddAuditReport}
        />
      );
    } else if (hash === "#/admin/history") {
      currentView = ViewType.REPORT_HISTORY;
      contentNode = (
        <ReportHistoryView
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
          }}
          reports={reportsList}
          onAddAuditReport={handleAddAuditReport}
          onDeleteReport={handleDeleteAuditReport}
        />
      );
    } else if (hash === "#/admin/settings") {
      currentView = ViewType.SETTINGS;
      contentNode = (
        <SettingsView userEmail={user.email} theme={theme} onThemeChange={setTheme} />
      );
    } else if (hash === "#/admin/personnel") {
      currentView = ViewType.PEOPLE_MGT;
      contentNode = (
        <PeopleManagementView
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.SETTINGS) window.location.hash = "#/admin/settings";
            else if (view === ViewType.KPI_REPORTS) window.location.hash = "#/admin/kpi-reports";
            else if (view === ViewType.OWNER_DETAILS) window.location.hash = "#/admin/owner-details";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
          }}
          onSelectOwner={(name) => {
            setSelectedOwnerName(name);
            window.location.hash = "#/admin/owner-details";
          }}
          defaultSubmodule="personnel"
          onAddAuditReport={handleAddAuditReport}
        />
      );
    } else if (hash === "#/admin/map") {
      currentView = ViewType.FIELD_MAP;
      contentNode = (
        <AdminFieldMapView
          onSelectOwner={(name) => {
            setSelectedOwnerName(name);
            window.location.hash = "#/admin/owner-details";
          }}
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.BASE_WAKALA) window.location.hash = "#/admin/base";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
          }}
        />
      );
    } else if (hash === "#/admin/base") {
      currentView = ViewType.BASE_WAKALA;
      contentNode = <BaseWakalaView />;
    } else if (hash === "#/admin/audit") {
      currentView = ViewType.CLASSIFICATION_AUDIT;
      contentNode = <ClassificationAuditLogView />;
    } else if (hash === "#/admin/issues") {
      currentView = ViewType.WAKALA_ISSUES;
      contentNode = (
        <div className="max-w-[1440px] mx-auto p-4 sm:p-6 lg:p-8">
          <WakalaIssuesPanel mode="admin" senderName={user.name} />
        </div>
      );
    } else if (hash === "#/admin/targets") {
      currentView = ViewType.TARGETS;
      contentNode = <TargetsView />;
    } else if (hash === "#/admin/float") {
      currentView = ViewType.FLOAT_MANAGEMENT;
      contentNode = <FloatManagerView readOnly={true} />;
    } else if (hash === "#/admin/cashiers") {
      currentView = ViewType.CASHIERS;
      contentNode = <CashiersView />;
    } else {
      // Admin invalid route
      return (
        <NotFoundView
          onBackToSafeRoute={() => {
            window.location.hash = "#/admin/dashboard";
          }}
        />
      );
    }

    return (
      <ProtectedRoute allowedRoles={["Admin"]}>
        <AdminLayout
          currentView={currentView}
          onNavigate={(view) => {
            if (view === ViewType.DASHBOARD) window.location.hash = "#/admin/dashboard";
            else if (view === ViewType.OWNERS || view === ViewType.PEOPLE_MGT) window.location.hash = "#/admin/owners";
            else if (view === ViewType.BASE_WAKALA) window.location.hash = "#/admin/base";
            else if (view === ViewType.CLASSIFICATION_AUDIT) window.location.hash = "#/admin/audit";
            else if (view === ViewType.WAKALA_ISSUES) window.location.hash = "#/admin/issues";
            else if (view === ViewType.TARGETS) window.location.hash = "#/admin/targets";
            else if (view === ViewType.FLOAT_MANAGEMENT) window.location.hash = "#/admin/float";
            else if (view === ViewType.CASHIERS) window.location.hash = "#/admin/cashiers";
            else if (view === ViewType.FIELD_MAP) window.location.hash = "#/admin/map";
            else if (view === ViewType.KPI_REPORTS) window.location.hash = "#/admin/kpi-reports";
            else if (view === ViewType.UPLOAD_REPORTS) window.location.hash = "#/admin/upload";
            else if (view === ViewType.REPORT_HISTORY) window.location.hash = "#/admin/history";
            else if (view === ViewType.SETTINGS) window.location.hash = "#/admin/settings";
            else if (view === ViewType.OWNER_DETAILS) window.location.hash = "#/admin/owner-details";
            else if (view === ViewType.PERSONNEL) window.location.hash = "#/admin/personnel";
          }}
          selectedOwnerName={selectedOwnerName}
          userEmail={user.email}
          adminName={user.name}
          adminAvatarPhotoId={user.avatarPhotoId}
          reportsListLength={reportsList.length}
        >
          <Suspense fallback={<ViewLoading />}>{contentNode}</Suspense>
        </AdminLayout>
      </ProtectedRoute>
    );
  }

  return <NotFoundView />;
}

export default function App() {
  return (
    <CompanyProvider>
      <ReportingPeriodProvider>
        <AuthProvider>
          <UpdateBanner />
          <Suspense fallback={<ViewLoading />}>
            <AppContent />
          </Suspense>
        </AuthProvider>
      </ReportingPeriodProvider>
    </CompanyProvider>
  );
}
