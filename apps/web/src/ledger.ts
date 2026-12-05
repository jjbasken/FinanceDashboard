import type {
  CategoryActivityItem,
  Account,
  AuditEntry,
  AuditFilters,
  AuditSummary,
  AuditSummaryFilters,
  LogEntry,
  LogFilters,
  Page,
  AccountFolder,
  BudgetMonth,
  CategoryGroup,
  HoldingsSummary,
  HouseholdMember,
  InvestmentTxn,
  Payee,
  PricePoint,
  ScheduledBill,
  Security,
  Transaction,
  ValuePoint,
} from "@fd/shared";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./api";

export const ledgerKeys = {
  accounts: ["accounts"] as const,
  folders: ["account-folders"] as const,
  categories: ["categories"] as const,
  payees: ["payees"] as const,
  members: ["household", "users"] as const,
  register: (accountId: number) => ["register", accountId] as const,
  budget: (month: string) => ["budget", month] as const,
  scheduledBills: ["scheduled-bills"] as const,
};

export const useAccounts = () =>
  useQuery({ queryKey: ledgerKeys.accounts, queryFn: () => api.get<Account[]>("/accounts") });

/** The built-in "No account" for purchases recorded for the budget only. Left out of useAccounts. */
export const useBudgetOnlyAccount = () =>
  useQuery({ queryKey: [...ledgerKeys.accounts, "budget-only"], queryFn: () => api.get<Account>("/accounts/budget-only") });

export const useFolders = () =>
  useQuery({ queryKey: ledgerKeys.folders, queryFn: () => api.get<AccountFolder[]>("/account-folders") });

export const useCategories = () =>
  useQuery({ queryKey: ledgerKeys.categories, queryFn: () => api.get<CategoryGroup[]>("/categories") });

export const usePayees = () => useQuery({ queryKey: ledgerKeys.payees, queryFn: () => api.get<Payee[]>("/payees") });

export const useMembers = () =>
  useQuery({ queryKey: ledgerKeys.members, queryFn: () => api.get<HouseholdMember[]>("/household/users") });

export const useScheduledBills = () =>
  useQuery({ queryKey: ledgerKeys.scheduledBills, queryFn: () => api.get<ScheduledBill[]>("/scheduled-bills") });

/** Query-string form of report filters, leaving out blanks. */
function queryString(filters: Record<string, string | number | undefined>) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(filters)) if (v !== undefined && v !== "") params.set(k, String(v));
  return params.toString();
}

/** One report (the owner's Activity or Logs), a page at a time, newest first. */
function useReport<T>(path: string, filters: AuditFilters | LogFilters) {
  return useInfiniteQuery({
    queryKey: ["admin", path, filters],
    queryFn: ({ pageParam }) =>
      api.get<Page<T>>(`/admin/${path}?${queryString({ ...(filters as Record<string, string | number>), before: pageParam })}`),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (last) => last.next ?? undefined,
  });
}

export const useAuditLog = (filters: AuditFilters) => useReport<AuditEntry>("audit", filters);
export const useAppLogs = (filters: LogFilters) => useReport<LogEntry>("logs", filters);

/** The owner's Summary: changes counted by member, and the major ones, for a date range. */
export const useAuditSummary = (filters: AuditSummaryFilters) =>
  useQuery({
    queryKey: ["admin", "audit-summary", filters],
    queryFn: () => api.get<AuditSummary>(`/admin/audit/summary?${queryString(filters)}`),
  });

export const useRegister = (accountId: number) =>
  useQuery({
    queryKey: ledgerKeys.register(accountId),
    queryFn: () => api.get<Transaction[]>(`/accounts/${accountId}/transactions`),
  });

/**
 * A mutation that refreshes everything a ledger change can touch. Transfers change two
 * registers and new payees appear as a side effect, so refresh broadly; it's cheap.
 */
export function useLedgerMutation<TInput, TResult = unknown>(fn: (input: TInput) => Promise<TResult>) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: fn,
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ledgerKeys.accounts }),
        qc.invalidateQueries({ queryKey: ledgerKeys.folders }),
        qc.invalidateQueries({ queryKey: ["register"] }),
        qc.invalidateQueries({ queryKey: ["transaction"] }),
        qc.invalidateQueries({ queryKey: ledgerKeys.payees }),
        qc.invalidateQueries({ queryKey: ledgerKeys.categories }),
        qc.invalidateQueries({ queryKey: ledgerKeys.scheduledBills }),
        qc.invalidateQueries({ queryKey: ["budget"] }),
        qc.invalidateQueries({ queryKey: ["investments"] }),
        qc.invalidateQueries({ queryKey: ["reports"] }),
      ]),
  });
}

export const useBudget = (month: string) =>
  useQuery({
    queryKey: ledgerKeys.budget(month),
    queryFn: () => api.get<BudgetMonth>(`/budget/${month}`),
    placeholderData: (prev) => prev,
  });

export const useReview = (month: string) => useQuery({ queryKey: ["budget", month, "uncategorized"], queryFn: () => api.get<CategoryActivityItem[]>(`/budget/${month}/uncategorized`) });

export const useSecurities = () =>
  useQuery({ queryKey: ["investments", "securities"], queryFn: () => api.get<Security[]>("/investments/securities") });

export const usePriceHistory = (securityId: number | undefined) =>
  useQuery({
    queryKey: ["investments", "prices", securityId],
    queryFn: () => api.get<PricePoint[]>(`/investments/securities/${securityId}/prices`),
    enabled: securityId !== undefined,
  });

export const useHoldings = () =>
  useQuery({ queryKey: ["investments", "holdings"], queryFn: () => api.get<HoldingsSummary>("/investments/holdings") });

export const useInvestmentTxns = () =>
  useQuery({
    queryKey: ["investments", "transactions"],
    queryFn: () => api.get<InvestmentTxn[]>("/investments/transactions"),
  });

export const useValueHistory = (range: string) =>
  useQuery({
    queryKey: ["investments", "history", range],
    queryFn: () => api.get<ValuePoint[]>(`/investments/history?range=${range}`),
    placeholderData: (prev) => prev,
  });

/** Today's date in the browser's time zone, as YYYY-MM-DD. */
export function today() {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Format a YYYY-MM-DD date for display without time-zone surprises. */
export function formatDate(date: string) {
  const [y, m, d] = date.split("-");
  return `${m}/${d}/${y}`;
}

/** An ISO timestamp in the browser's time zone, like "Dec 4, 2026, 2:15 PM". */
export const formatTimestamp = (at: string) =>
  new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The current month as YYYY-MM. */
export const thisMonth = () => today().slice(0, 7);
