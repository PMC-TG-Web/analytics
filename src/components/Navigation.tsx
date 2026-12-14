"use client";
import Link from "next/link";
import { canAccessSubcontractAllocation, isSubcontractAllocationPath } from "@/lib/subcontractAllocationAccess";
import { canAccessPayroll } from "@/lib/payrollAccess";
import { createContext, useContext, useEffect, useId, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { useAuth } from "@/hooks/useAuth";
import { expandAssignedPermissions, USER_PERMISSIONS } from "@/lib/permissions";
import { canAccessNavigationLink, createNavigationPermissionRefresh } from "@/lib/navigationPermissions";
import { isLocalDeveloperRequest } from "@/lib/developerIdentity";

const AUTH_LOGOUT_SIGNAL_KEY = "analytics-auth-logout";
const AUTH_LOGOUT_SIGNAL_CHANNEL = "analytics-auth-logout";
const AUTH_LOGOUT_CONTEXT_KEY = "analytics-auth-logout-context";
const NAV_KEEPALIVE_INTERVAL_MS = 45 * 1000;
const NAV_KEEPALIVE_MIN_GAP_MS = 15 * 1000;

interface NavLink {
  href: string;
  label: string;
  page: string;
  fallbackPage?: string;
  localOnly?: boolean;
}

const navLinks: NavLink[] = [
  { href: "/procore/commitments-live/allocation", label: "Subcontract Allocation", page: "procore-commitments", fallbackPage: "procore" },
  { href: "/", label: "Home", page: "home" },
  { href: "/pm-dashboard", label: "My Work", page: "pm-dashboard" },
  { href: "/dashboard", label: "Dashboard", page: "dashboard" },
  { href: "/projects", label: "Projects", page: "projects" },
  { href: "/procore", label: "Procore", page: "procore" },
  { href: "/kpi", label: "KPI", page: "kpi" },
  { href: "/wip", label: "WIP", page: "wip" },
  { href: "/steel-needs", label: "Steel needs", page: "steel-needs" },
  { href: "/crew-management", label: "Crew Management", page: "crew-management" },
  { href: "/crew-scorecard", label: "Crew Scorecard", page: "analytics", localOnly: true },
  { href: "/estimating-tools", label: "Estimating", page: "estimating-tools" },
  { href: "/constants", label: "Constants", page: "constants" },
  { href: "/employees", label: "Employees", page: "employees" },
  { href: "/certifications", label: "Certifications", page: "certifications" },
  { href: "/equipment", label: "Equipment", page: "equipment" },
  { href: "/holidays", label: "Holidays", page: "holidays" },
  { href: "/banquet-bucks", label: "Banquet Bucks", page: "banquet-bucks" },
  { href: "/facebook-posts", label: "Facebook posts", page: "facebook-posts" },
  { href: "/procore/timecard-entries", label: "Timecards", page: "procore-timecards", fallbackPage: "procore" },
  { href: "/procore/proposal-line-items-live", label: "Line Items", page: "procore-line-items", fallbackPage: "procore" },
  { href: "/procore/commitments-live", label: "Commitments", page: "procore-commitments", fallbackPage: "procore" },
  { href: "/procore/scope-mapping-review", label: "Scope Map", page: "procore-scope-map", fallbackPage: "procore" },
  { href: "/analytics", label: "Analytics", page: "analytics" },
  { href: "/market-outlook", label: "Market Outlook", page: "market-outlook", fallbackPage: "analytics" },
  { href: "/analytics/monthly-hours", label: "Financial WIP", page: "analytics-monthly-hours", fallbackPage: "analytics" },
  { href: "/analytics/cost-code-sales", label: "Cost Code P&L", page: "analytics-cost-code-sales", fallbackPage: "analytics" },
  { href: "/accounting/project-profitability", label: "QBO P&L", page: "accounting-project-profitability", fallbackPage: "admin" },
  { href: "/accounting/job-closeout", label: "Job closeout", page: "job-closeout" },
  { href: "/accounting/pay-stubs", label: "Pay stubs", page: "pay-stubs" },
  { href: "/accounting/open-ar", label: "Open A/R", page: "accounting-open-ar", fallbackPage: "admin" },
  { href: "/accounting/billing-analytics", label: "Billing analytics", page: "billing-analytics" },
  { href: "/accounting/direct-cost-bills", label: "QBO Direct Costs", page: "accounting-direct-cost-bills", fallbackPage: "admin" },
  { href: "/reporting", label: "Reporting", page: "reporting" },
  { href: "/reporting/hours", label: "All Hours", page: "reporting-hours", fallbackPage: "reporting" },
  { href: "/onboarding/submissions", label: "Onboarding", page: "onboarding" },
  { href: "/employees/handbook", label: "Handbook", page: "handbook" },
  { href: "/kpi-cards-management", label: "Manage", page: "kpi-cards-management" },
  { href: "/help", label: "Help", page: "help" },
];

const scheduleLinks: NavLink[] = [];

export const GlobalNavigationContext = createContext(false);

function isActivePath(pathname: string, href: string): boolean {
  if (href === "/") return pathname === "/";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export default function Navigation({
  currentPage,
  forceRender = false,
}: {
  currentPage?: string;
  forceRender?: boolean;
}) {
  const { user, loading } = useAuth();
  const pathname = usePathname();
  const isGlobalNavigationManaged = useContext(GlobalNavigationContext);
  const compactAuctionNavigation = pathname === "/banquet-bucks/auction" || pathname === "/banquet-bucks/auction/";
  const navRef = useRef<HTMLElement>(null);
  const menuButtonRef = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const [permissionRead, setPermissionRead] = useState<{ email: string; failed: boolean } | null>(null);
  const [localPreview, setLocalPreview] = useState(false);

  useEffect(() => {
    setLocalPreview(isLocalDeveloperRequest({ nextUrl: { hostname: window.location.hostname } }));
  }, []);

  useEffect(() => {
    if (!compactAuctionNavigation || !mobileMenuOpen) return;
    const closeOnOutsidePress = (event: PointerEvent) => {
      if (event.target instanceof Node && !navRef.current?.contains(event.target)) setMobileMenuOpen(false);
    };
    document.addEventListener("pointerdown", closeOnOutsidePress);
    return () => document.removeEventListener("pointerdown", closeOnOutsidePress);
  }, [compactAuctionNavigation, mobileMenuOpen]);

  const [permissionSnapshot, setPermissionSnapshot] = useState<{
    email: string;
    permissions: string[];
  } | null>(null);

  // Always read current assignments on mount and apply subsequent background reads.
  // Session storage and module memory must not suppress permission refreshes.
  useEffect(() => {
    if (!user?.email || (isGlobalNavigationManaged && !forceRender)) return;
    const email = user.email.trim().toLowerCase();
    let lastRefreshAt = 0;
    const refresh = createNavigationPermissionRefresh({
      email,
      fetchPermissions: (signal) => fetch('/api/permissions/me', {
        method: 'GET',
        credentials: 'include',
        cache: 'no-store',
        signal,
      }),
      onPermissions: (permissions) => {
        USER_PERMISSIONS[email] = permissions;
        setPermissionSnapshot({ email, permissions: expandAssignedPermissions(permissions) });
        setPermissionRead({ email, failed: false });
      },
      onError: () => {
        setPermissionRead({ email, failed: true });
      },
    });
    const refreshIfVisible = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastRefreshAt < NAV_KEEPALIVE_MIN_GAP_MS) return;
      lastRefreshAt = Date.now();
      void refresh.refresh();
    };
    refreshIfVisible();
    const timer = setInterval(refreshIfVisible, NAV_KEEPALIVE_INTERVAL_MS);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", refreshIfVisible);
    return () => {
      refresh.dispose();
      clearInterval(timer);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", refreshIfVisible);
    };
  }, [user?.email, isGlobalNavigationManaged, forceRender]);

  useEffect(() => {
    const redirectToSignedOutPage = () => {
      try { sessionStorage.removeItem('analytics-auth-user'); } catch { /* Storage may be unavailable. */ }
      window.location.replace('/auth/logout-complete');
    };

    let channel: BroadcastChannel | null = null;
    try {
      if (typeof window !== "undefined" && "BroadcastChannel" in window) {
        channel = new BroadcastChannel(AUTH_LOGOUT_SIGNAL_CHANNEL);
        channel.onmessage = (event) => {
          if (event.data === AUTH_LOGOUT_SIGNAL_KEY) redirectToSignedOutPage();
        };
      }
    } catch { /* Browser privacy settings may disable cross-tab storage. */ }

    const onStorage = (event: StorageEvent) => {
      if (event.key === AUTH_LOGOUT_SIGNAL_KEY && event.newValue) {
        redirectToSignedOutPage();
      }
    };

    window.addEventListener("storage", onStorage);

    return () => {
      channel?.close();
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  if (isGlobalNavigationManaged && !forceRender) {
    return null;
  }
  
  // Show loading state only while authentication is loading
  if (loading) {
    return null;
  }

  const currentPermissions = permissionSnapshot?.email === user?.email?.trim().toLowerCase()
    ? permissionSnapshot?.permissions
    : null;
  const permissionsLoaded = permissionRead?.email === user?.email?.trim().toLowerCase();
  const permissionsFailed = permissionsLoaded && permissionRead?.failed === true;

  const canAccessLink = (link: NavLink) => (!isSubcontractAllocationPath(link.href) || canAccessSubcontractAllocation(user?.email))
    && (link.href !== '/accounting/pay-stubs' || canAccessPayroll(user?.email)) && canAccessNavigationLink(link, {
    email: user?.email,
    permissions: currentPermissions,
    loaded: permissionsLoaded,
    failed: permissionsFailed,
  });

  const visibleNavLinks = navLinks.filter(link => (!link.localOnly || localPreview) && canAccessLink(link));
  const visibleScheduleLinks = scheduleLinks.filter(canAccessLink);

  const renderNavLink = (link: NavLink) => {
    const isActive =
      currentPage === link.page ||
      isActivePath(pathname || "", link.href);

    return (
      <Link
        key={link.href}
        href={link.href}
        onClick={compactAuctionNavigation ? () => setMobileMenuOpen(false) : undefined}
        className={`
          px-2.5 py-1.5 rounded text-[11px] font-black no-underline transition-colors active:scale-95
          ${compactAuctionNavigation ? "max-lg:flex max-lg:min-h-11 max-lg:items-center max-lg:px-3 max-lg:text-sm" : ""}
          ${
            isActive
              ? "bg-teal-700 text-white border border-teal-800"
              : "bg-gray-200 text-gray-700 border border-gray-300 hover:bg-gray-300 active:bg-gray-400"
          }
        `}
      >
        {link.label}
      </Link>
    );
  };

  const navigationStatus = user?.email && !currentPermissions && (
    <span role="status" className={`px-2 text-xs text-gray-600 ${compactAuctionNavigation ? "max-w-40 lg:max-w-none" : ""}`}>
      {permissionsFailed ? "Navigation unavailable. Reload to retry." : "Loading navigation…"}
    </span>
  );

  const navigationContent = (
    <>
      {!compactAuctionNavigation && navigationStatus}
      {visibleNavLinks.map(renderNavLink)}

      {visibleScheduleLinks.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 rounded border border-gray-300 bg-gray-50 px-2 py-1">
          <span className="px-1 text-[10px] font-black uppercase tracking-widest text-gray-500">Schedules</span>
          {visibleScheduleLinks.map(renderNavLink)}
        </div>
      )}
      
      <button
        type="button"
        onClick={async () => {
          if (window.confirm('Are you sure you want to sign out?')) {
            const currentPath = `${window.location.pathname}${window.location.search}`;
            const isEmbedded = (() => {
              try {
                return window.self !== window.top;
              } catch {
                return true;
              }
            })();

            try {
              localStorage.setItem(
                AUTH_LOGOUT_CONTEXT_KEY,
                JSON.stringify({
                  source: isEmbedded ? "embedded" : "app",
                  returnTo: currentPath || "/",
                  at: Date.now(),
                })
              );
            } catch {
              // Ignore storage failures and continue with logout.
            }

            const logoutReturnTo = `${window.location.origin}/auth/logout-complete`;
            const logoutUrl = `/api/auth/logout?returnTo=${encodeURIComponent(logoutReturnTo)}`;

            try {
              const localLogout = await fetch('/api/auth/logout/local', {
                method: 'POST',
                credentials: 'include',
                signal: AbortSignal.timeout(15_000),
              });
              if (!localLogout.ok) throw new Error('Sign-out was not confirmed.');
              const result = await localLogout.json();
              if (result?.success !== true) throw new Error('Sign-out was not confirmed.');
              try { sessionStorage.removeItem('analytics-auth-user'); } catch { /* Continue signing out. */ }
              if (result?.developerSession === true) {
                // Developer accounts have no Auth0 session to sign out of.
                try { localStorage.setItem(AUTH_LOGOUT_SIGNAL_KEY, String(Date.now())); } catch { /* Continue. */ }
                window.location.replace('/dev-login');
                return;
              }
              if (result?.procoreSession === true) {
                window.location.replace('/auth/logout-complete');
                return;
              }
            } catch {
              window.alert('We could not confirm sign-out. Please try Sign Out again.');
              return;
            }

            try {
              if (isEmbedded) {
                window.open(logoutUrl, "analytics_logout_tab");
                window.location.replace("/auth/logout-complete");
                return;
              }
            } catch {
              window.open(logoutUrl, "analytics_logout_tab");
              window.location.replace("/auth/logout-complete");
              return;
            }

            window.location.assign(logoutUrl);
          }
        }}
        className={`ml-2 px-2.5 py-1.5 rounded text-[11px] font-black text-white bg-red-700 border border-red-800 hover:bg-red-800 transition-colors cursor-pointer ${
          compactAuctionNavigation ? "max-lg:ml-0 max-lg:min-h-11 max-lg:px-3 max-lg:text-sm" : ""
        }`}
      >
        Sign Out
      </button>
    </>
  );

  return (
    <nav ref={navRef} aria-label="Main navigation" className={`flex flex-wrap items-center justify-end gap-2 ${compactAuctionNavigation ? "relative" : ""}`}
      onBlur={event => {
        if (compactAuctionNavigation && mobileMenuOpen && event.relatedTarget instanceof Node
          && !event.currentTarget.contains(event.relatedTarget)) setMobileMenuOpen(false);
      }}
      onKeyDown={event => {
        if (compactAuctionNavigation && mobileMenuOpen && event.key === "Escape") {
          event.preventDefault();
          setMobileMenuOpen(false);
          menuButtonRef.current?.focus();
        }
      }}>
      {compactAuctionNavigation ? <>
        {navigationStatus}
        <button ref={menuButtonRef} type="button" aria-label="Navigation menu" aria-controls={menuId} aria-expanded={mobileMenuOpen}
          onClick={() => setMobileMenuOpen(open => !open)}
          className="flex min-h-11 min-w-11 items-center gap-2 rounded border border-gray-400 bg-white px-3 text-sm font-bold text-gray-800 hover:bg-gray-100 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-teal-700 lg:hidden">
          <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d={mobileMenuOpen ? "M5 5l14 14M19 5L5 19" : "M4 6h16M4 12h16M4 18h16"} />
          </svg>
          {mobileMenuOpen ? "Close" : "Menu"}
        </button>
        <div id={menuId} className={`${mobileMenuOpen ? "flex" : "hidden"} absolute right-0 top-full z-50 mt-2 max-h-[70vh] w-72 max-w-[calc(100vw-3rem)] flex-col items-stretch gap-1 overflow-y-auto rounded-md border border-gray-300 bg-gray-100 p-2 shadow-lg lg:static lg:mt-0 lg:flex lg:max-h-none lg:w-auto lg:max-w-none lg:flex-row lg:flex-wrap lg:items-center lg:justify-end lg:gap-2 lg:overflow-visible lg:rounded-none lg:border-0 lg:bg-transparent lg:p-0 lg:shadow-none`}>
          {navigationContent}
        </div>
      </> : navigationContent}
    </nav>
  );
}
